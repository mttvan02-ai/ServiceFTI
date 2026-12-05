package com.fpt.autodata.generator.impl.service.sm.sd;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/**
 * Hoàn tất phiếu triển khai SM SD (generic — dùng cho Window 365, Office 365,
 * FPT HI GIO CLOUD, Hosting/Email, OncallCX, Tổng đài oncall, Azure, …).
 *
 * <p>Flow discovered live 2026-12-05 (duyvm4) — step chain is service-type dependent:
 * <ul>
 *   <li><b>2-step services</b> (2001 Azure, 2002 Office 365, 2003 Windows 365, 6002 Hosting/Email):
 *       assignee(status=1) → complete(status=2). CompleteDate required.</li>
 *   <li><b>3-step services</b> (6007 FPT HI GIO CLOUD):
 *       assignee(status=2, no completeDate) → config(doneConfig=true, no adminPassword, initializeType=2) →
 *       complete(status=4, no completeDate).</li>
 *   <li><b>4-step services</b> (13007 OncallCX, 13002 Tổng đài oncall):
 *       assignee(status=1) → config(doneConfig=true, adminPassword, initializeType=1) →
 *       send-for-acceptance({deployId, deployCode, updateBy}) → complete(status=4, completeDate required).</li>
 * </ul>
 * Endpoints (all under /sm/v2/sd/api):
 * <ul>
 *   <li>GET  /deploys/{deployCode}                   → lấy chi tiết (id, deployStatus, serviceGroup/Type, deployUser).</li>
 *   <li>POST /deploys/{deployCode}/assignee          → Phân công/cập nhật thông tin triển khai.</li>
 *   <li>POST /deploys/{deployCode}/config            → Cấu hình (3-step/4-step services).</li>
 *   <li>POST /deploys/{deployCode}/send-for-acceptance → Gửi nghiệm thu (4-step services only).</li>
 *   <li>POST /deploys/{deployCode}/complete          → Hoàn thành.</li>
 * </ul>
 * Sau khi complete, BMS nhận phiếu đã hoàn tất, HĐ chuyển sang Active.
 */
@Component
public class CompleteDeploySdGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final DateTimeFormatter ISO_TS = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 30;

    /** serviceParams keys required for POST /complete, per serviceType.
     *  Researched from live GET detail 2026-12-05. Uses LinkedHashMap insertion order
     *  = order sent in request body. Keys with suffix ":tanentId" mean server typo. */
    private static final Map<Integer, List<String>> SERVICE_PARAMS_BY_TYPE;
    static {
        SERVICE_PARAMS_BY_TYPE = new HashMap<>();
        SERVICE_PARAMS_BY_TYPE.put(2003, Arrays.asList("customerID", "paymentType", "domain", "company", "userName"));
        SERVICE_PARAMS_BY_TYPE.put(2002, Arrays.asList("customerID", "accessLink", "domain", "password", "paymentType", "company", "userName"));
        SERVICE_PARAMS_BY_TYPE.put(2001, Arrays.asList("customerID", "accessLink", "domain", "password", "company", "userName"));
        SERVICE_PARAMS_BY_TYPE.put(6007, Arrays.asList("tenantId", "initType", "vcdsCluster", "accountName", "s3Region", "uuid", "company", "userName"));
        SERVICE_PARAMS_BY_TYPE.put(6002, Arrays.asList("dataBaseName", "serverType", "domain", "programLanguage", "company", "userName"));
        SERVICE_PARAMS_BY_TYPE.put(5003, Arrays.asList("domain", "customerID", "company", "userName"));
        SERVICE_PARAMS_BY_TYPE.put(13007, Arrays.asList("emailServer", "configDate", "domain", "channelModem", "oncallCXCluster", "voiceMailStogeTime", "initType", "password", "tanentId", "recodingFileStogeTime", "crmDomainType", "crmDomain", "company", "userName"));
        SERVICE_PARAMS_BY_TYPE.put(13002, Arrays.asList("emailServer", "configDate", "domain", "channelModem", "oncallCluster", "voiceMailStogeTime", "initType", "password", "tanentId", "recodingFileStogeTime", "crmDomainType", "crmDomain", "company", "userName"));
    }

    /** serviceType → flow definition (how many steps + which status codes).
     *  Discovered via Playwright trace 2026-12-05 on FTMS stag UI. */
    private static boolean hasConfigStep(int serviceType) {
        return serviceType == 6007 || serviceType == 13007 || serviceType == 13002;
    }
    private static boolean hasSendForAcceptanceStep(int serviceType) {
        return serviceType == 13007 || serviceType == 13002;
    }
    /** Config step requires admin password (OncallCX / Tổng đài). HI GIO không cần. */
    private static boolean configNeedsAdminPassword(int serviceType) {
        return serviceType == 13007 || serviceType == 13002;
    }
    /** initializeType value cho POST /config (QA mode = manual). */
    private static int configInitializeType(int serviceType) {
        return serviceType == 6007 ? 2 : 1;
    }
    /** Status gửi trong body assignee (sau Phân công step). HI GIO jump thẳng lên 2. */
    private static int assigneeStatus(int serviceType) {
        return serviceType == 6007 ? 2 : 1;
    }
    /** Status gửi trong body complete step. Multi-step services dùng 4; 2-step services dùng 2. */
    private static int completeStatus(int serviceType) {
        return hasConfigStep(serviceType) ? 4 : 2;
    }
    /** completeDate có cần gửi trong body complete không. HI GIO không cần. */
    private static boolean completeNeedsCompleteDate(int serviceType) {
        return serviceType != 6007;
    }

    @Override public String type()        { return "sm.sd.complete-deploy"; }
    @Override public String displayName() { return "Hoàn tất phiếu triển khai SM (generic cho mọi dịch vụ SD)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "GET detail → POST /assignee (Phân công) → POST /complete (Hoàn tất, result=Thành công). "
             + "Dùng cho tất cả dịch vụ SM SD sau khi DEM đã duyệt.";
    }
    @Override public String signature() {
        return "GET /sm/v2/sd/api/deploys/{deployCode}, POST .../assignee, POST .../complete";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("deployCode").label("Mã triển khai (deployCode)").required()
                        .placeholder("CH00086871-KT02")
                        .hint("Hiển thị cột Mã yêu cầu trong tab Triển khai → Dịch vụ SM"),
                ParamSpec.number("result").label("Kết quả (1=Thành công, 2=Thất bại)").defaultValue(1),
                ParamSpec.text("completeDate").label("Ngày hoàn tất (yyyy-MM-dd)")
                        .defaultValue(LocalDate.now().toString())
                        .hint("Ngày bắt đầu sử dụng dịch vụ. Mặc định = hôm nay."),
                ParamSpec.text("note").label("Ghi chú").defaultValue(""),
                ParamSpec.text("userAction").label("Người thực hiện (username)")
                        .hint("Để trống → tự lấy từ GET detail (deployUser) hoặc decode từ smToken"),
                // Auto-fill fields (cho package & serviceInfor khi rỗng)
                ParamSpec.text("customerId").label("CustomerID").defaultValue("QC001")
                        .hint("Window 365, Office 365… — điền vào serviceInfor.dataKeyValue.CustomerID"),
                ParamSpec.text("orderId").label("OrderID").defaultValue("ORD-TEST-001"),
                ParamSpec.text("subscriptionId").label("Subscription ID").defaultValue("SUB-TEST-001"),
                ParamSpec.number("paymentType").label("Hình thức thanh toán (1=Annual, 2=Monthly)").defaultValue(1),
                ParamSpec.number("unitPriceUsd").label("Unit Price (USD)").defaultValue(100),
                ParamSpec.number("totalCostUsd").label("Total Cost (USD)").defaultValue(100),
                ParamSpec.number("exchangeRate").label("Tỷ giá").defaultValue(25000),
                // ServiceInfor other common keys (Office 365/Hosting/HI GIO…)
                ParamSpec.text("userName").label("UserName (serviceInfor)").defaultValue("qcuser"),
                ParamSpec.text("company").label("Company (serviceInfor)").defaultValue("QC"),
                ParamSpec.text("domain").label("Domain (serviceInfor)").defaultValue(""),
                ParamSpec.text("initType").label("InitType (serviceInfor — HI GIO)").defaultValue("1"),
                // HI GIO CLOUD specific
                ParamSpec.text("tenantId").label("Tenant ID (HI GIO)").defaultValue("tenant-qc"),
                ParamSpec.text("vcdsCluster").label("VCDS Cluster (HI GIO)").defaultValue("HCM01"),
                ParamSpec.text("accountName").label("Account Name (HI GIO)").defaultValue(""),
                ParamSpec.text("s3Region").label("S3 Region (HI GIO)").defaultValue("HCM"),
                ParamSpec.text("uuid").label("UUID (HI GIO)").defaultValue(""),
                // Office 365 / Azure
                ParamSpec.text("accessLink").label("Access Link (O365/Azure)").defaultValue("portal.office.com"),
                ParamSpec.password("password").label("Password (O365/Azure/Oncall)").defaultValue("Qc@12345"),
                // Hosting/Email
                ParamSpec.text("dataBaseName").label("Database Name (Hosting)").defaultValue("qc_db"),
                ParamSpec.text("serverType").label("Server Type (Hosting: 1=Windows, 2=Linux)").defaultValue("2"),
                ParamSpec.text("programLanguage").label("Program Language (Hosting)").defaultValue("PHP"),
                // OncallCX / Tổng đài
                ParamSpec.text("emailServer").label("Email Server (Oncall)").defaultValue("smtp.qc.vn"),
                ParamSpec.text("configDate").label("Config Date (Oncall)").defaultValue(LocalDate.now().toString()),
                ParamSpec.text("channelModem").label("Channel Modem (Oncall)").defaultValue("4"),
                ParamSpec.text("oncallCXCluster").label("Oncall CX Cluster (13007)").defaultValue("HCM01"),
                ParamSpec.text("oncallCluster").label("Oncall Cluster (13002 Tổng đài)").defaultValue("HCM01"),
                ParamSpec.text("voiceMailStogeTime").label("Voice Mail Storage Time (giờ)").defaultValue("24"),
                ParamSpec.text("tanentId").label("TanentId (SIC: 13007/13002 server typo, giữ nguyên)").defaultValue("tenant-qc"),
                ParamSpec.text("recodingFileStogeTime").label("Recording File Storage Time (giờ)").defaultValue("720"),
                ParamSpec.text("crmDomainType").label("CRM Domain Type").defaultValue("1"),
                ParamSpec.text("crmDomain").label("CRM Domain").defaultValue("crm.qc.vn")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken    = Params.requireString(p, "smToken");
        String deployCode = Params.requireString(p, "deployCode");
        int    result     = (int) Params.optInt(p, "result", 1);
        String completeDate = Params.optString(p, "completeDate", LocalDate.now().toString());
        String note       = Params.optString(p, "note", "");
        String userActionIn = Params.optString(p, "userAction", "");

        // Auto-fill defaults
        String customerId  = Params.optString(p, "customerId", "QC001");
        String orderId     = Params.optString(p, "orderId", "ORD-" + System.currentTimeMillis());
        String subscriptionId = Params.optString(p, "subscriptionId", "SUB-" + System.currentTimeMillis());
        int    paymentType = (int) Params.optInt(p, "paymentType", 1);
        long   unitPriceUsd = Params.optInt(p, "unitPriceUsd", 100);
        long   totalCostUsd = Params.optInt(p, "totalCostUsd", 100);
        double exchangeRate = Params.optInt(p, "exchangeRate", 25000);
        String svcUserName = Params.optString(p, "userName", "qcuser");
        String svcCompany  = Params.optString(p, "company", "QC");
        String svcDomain   = Params.optString(p, "domain", "qc.local");
        String svcInitType = Params.optString(p, "initType", "1");
        // Service-specific extras
        String svcTenantId = Params.optString(p, "tenantId", "tenant-qc");
        String svcVcdsCluster = Params.optString(p, "vcdsCluster", "HCM01");
        String svcAccountName = Params.optString(p, "accountName", "");
        String svcS3Region = Params.optString(p, "s3Region", "HCM");
        String svcUuid = Params.optString(p, "uuid", "");
        String svcAccessLink = Params.optString(p, "accessLink", "portal.office.com");
        String svcPassword = Params.optString(p, "password", "Qc@12345");
        String svcDbName = Params.optString(p, "dataBaseName", "qc_db");
        String svcServerType = Params.optString(p, "serverType", "2");
        String svcProgLang = Params.optString(p, "programLanguage", "PHP");
        String svcEmailServer = Params.optString(p, "emailServer", "smtp.qc.vn");
        String svcConfigDate = Params.optString(p, "configDate", LocalDate.now().toString());
        String svcChannelModem = Params.optString(p, "channelModem", "4");
        String svcOncallCXCluster = Params.optString(p, "oncallCXCluster", "HCM01");
        String svcOncallCluster = Params.optString(p, "oncallCluster", "HCM01");
        String svcVoiceMailTime = Params.optString(p, "voiceMailStogeTime", "24");
        String svcTanentId = Params.optString(p, "tanentId", "tenant-qc");
        String svcRecordTime = Params.optString(p, "recodingFileStogeTime", "720");
        String svcCrmDomainType = Params.optString(p, "crmDomainType", "1");
        String svcCrmDomain = Params.optString(p, "crmDomain", "crm.qc.vn");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        // ── Step 1: GET detail ────────────────────────────────────────────────
        String detailUrl = SM_SD_BASE + "/deploys/" + deployCode;
        trace(log, "GET " + detailUrl);
        JsonNode detailResp = getJson(client, detailUrl, smToken, log);
        if (detailResp == null || !detailResp.path("success").asBoolean(false))
            throw new GeneratorException("Không lấy được chi tiết triển khai " + deployCode);
        JsonNode data = detailResp.path("data");

        long   deployId     = data.path("id").asLong(0);
        int    deployStatus = data.path("deployStatus").asInt(-1);
        int    currentResult = data.path("result").asInt(0);
        String deployUser   = data.path("deployUser").asText("");
        long   departmentId = data.path("departmentId").asLong(0);
        JsonNode contractInfo = data.path("contractInfo");
        int    serviceGroup = contractInfo.path("serviceGroup").asInt(0);
        int    serviceType  = contractInfo.path("serviceType").asInt(0);
        String contractCode = contractInfo.path("contractCode").asText("");
        String subContractCode = contractInfo.path("subcontractCode").asText("");
        // isInputCompleteDate: 1 cho services có completeDate; null/0 cho HI GIO.
        int    isInputCompleteDate = completeNeedsCompleteDate(serviceType)
                ? data.path("isInputCompleteDate").asInt(1) : 0;

        String userAction = !userActionIn.isBlank() ? userActionIn
                : (deployUser != null && !deployUser.isBlank() ? deployUser : usernameFromToken(smToken));
        if (userAction == null || userAction.isBlank())
            throw new GeneratorException("Không xác định được userAction — điền tay param userAction");

        trace(log, "deployCode=" + deployCode + " deployStatus=" + deployStatus + " result=" + currentResult
                + " dept=" + departmentId + " svcGroup=" + serviceGroup + " svcType=" + serviceType
                + " HĐ=" + contractCode + " PL=" + subContractCode);

        // Skip nếu đã Hoàn tất rồi. deployStatus:
        //  0=NEW, 1=INPROCESS/Phân công done (OncallCX), 2=Cấu hình done (hoặc Complete của 2-step),
        //  3=Gửi nghiệm thu done (OncallCX), 4=COMPLETE (multi-step), 6=SYNCED_BMS.
        int finalStatus = completeStatus(serviceType);
        if (deployStatus >= finalStatus) {
            trace(log, "Phiếu đã Hoàn thành (deployStatus=" + deployStatus + " >= finalStatus=" + finalStatus
                    + ", result=" + currentResult + ") — bỏ qua");
            return GenerationResult.builder(type())
                    .put("deployCode", deployCode).put("skipped", true)
                    .put("contractNo", contractCode).put("subContractNo", subContractCode)
                    .put("result", currentResult)
                    .log(log).durationMs(System.currentTimeMillis() - t0).build();
        }

        // Build common body từ detail (packages, serviceInfor, phoneAttaches, materials)
        // Auto-fill test data cho các field bắt buộc còn trống.
        JsonNode deployInfo = data.path("deployInfo");
        Map<String, Object> autoFill = new LinkedHashMap<>();
        // Package USD fields
        autoFill.put("subscriptionId", subscriptionId);
        autoFill.put("orderId", orderId);
        autoFill.put("paymentType", paymentType);
        autoFill.put("unitPriceUSD", unitPriceUsd);
        autoFill.put("totalCostUSD", totalCostUsd);
        autoFill.put("exchangeRate", exchangeRate);
        // serviceParams common
        autoFill.put("customerID", customerId);
        autoFill.put("userName", svcUserName);
        autoFill.put("company", svcCompany);
        autoFill.put("domain", svcDomain);
        autoFill.put("initType", svcInitType);
        // HI GIO CLOUD
        autoFill.put("tenantId", svcTenantId);
        autoFill.put("vcdsCluster", svcVcdsCluster);
        autoFill.put("accountName", svcAccountName);
        autoFill.put("s3Region", svcS3Region);
        autoFill.put("uuid", svcUuid);
        // O365 / Azure
        autoFill.put("accessLink", svcAccessLink);
        autoFill.put("password", svcPassword);
        // Hosting
        autoFill.put("dataBaseName", svcDbName);
        autoFill.put("serverType", svcServerType);
        autoFill.put("programLanguage", svcProgLang);
        // Oncall / Tổng đài
        autoFill.put("emailServer", svcEmailServer);
        autoFill.put("configDate", svcConfigDate);
        autoFill.put("channelModem", svcChannelModem);
        autoFill.put("oncallCXCluster", svcOncallCXCluster);
        autoFill.put("oncallCluster", svcOncallCluster);
        autoFill.put("voiceMailStogeTime", svcVoiceMailTime);
        autoFill.put("tanentId", svcTanentId);
        autoFill.put("recodingFileStogeTime", svcRecordTime);
        autoFill.put("crmDomainType", svcCrmDomainType);
        autoFill.put("crmDomain", svcCrmDomain);
        ArrayNode packagesOut = buildPackages(deployInfo.path("packages").path("packageList"), autoFill, serviceType);
        ArrayNode productServicesOut = buildProductServices(deployInfo.path("productServices").path("productServiceList"));
        ArrayNode materialsOut = cloneArray(deployInfo.path("materials"));
        ArrayNode phoneAttachesOut = cloneArray(deployInfo.path("phoneAttaches"));
        ObjectNode serviceInforOut = buildServiceInfor(data.path("serviceParams"), autoFill, serviceType);

        String nowIso = LocalDateTime.now(ZoneOffset.UTC).format(ISO_TS);
        int assigneeTargetStatus = assigneeStatus(serviceType);
        List<String> stepsRun = new ArrayList<>();

        // ── Step 1: POST /assignee (Phân công) ───────────────────────────────
        // Done when deployStatus >= assigneeTargetStatus (OncallCX=1, HI GIO/6007=2).
        if (deployStatus < assigneeTargetStatus) {
            ObjectNode assigneeDeploy = baseDeployNode(deployCode, "INPROCESS", assigneeTargetStatus, 0, nowIso,
                    userAction, note, serviceGroup, serviceType, departmentId, isInputCompleteDate, null);
            ObjectNode assigneeBody = buildFullBody(assigneeDeploy, serviceInforOut, phoneAttachesOut,
                    packagesOut, productServicesOut, materialsOut);
            String assigneeUrl = SM_SD_BASE + "/deploys/" + deployCode + "/assignee";
            trace(log, "POST " + assigneeUrl + " status=" + assigneeTargetStatus);
            JsonNode r = postJson(client, assigneeUrl, smToken, toJson(assigneeBody), log);
            if (r == null || !r.path("success").asBoolean(false))
                throw new GeneratorException("Phân công lỗi: " + (r != null ? r.path("error").toString() : "?"));
            stepsRun.add("assignee");
        } else {
            trace(log, "deployStatus=" + deployStatus + " >= " + assigneeTargetStatus + " — bỏ qua assignee");
        }

        // ── Step 2: POST /config (Cấu hình) — chỉ cho HI GIO/OncallCX/Tổng đài ──
        if (hasConfigStep(serviceType) && deployStatus < 2) {
            ObjectNode cfg = MAPPER.createObjectNode();
            cfg.put("deployId", deployId);
            cfg.put("deployCode", deployCode);
            cfg.put("deployStatus", 2);
            cfg.put("serviceGroup", serviceGroup);
            cfg.put("serviceType", serviceType);
            cfg.put("userAction", userAction);
            if (configNeedsAdminPassword(serviceType)) cfg.put("adminPassword", svcPassword);
            cfg.put("doneConfig", true);  // Manual mode: skip auto-config attempt, mark done.
            cfg.put("initializeType", configInitializeType(serviceType));
            String cfgUrl = SM_SD_BASE + "/deploys/" + deployCode + "/config";
            trace(log, "POST " + cfgUrl + " body=" + toJson(cfg));
            JsonNode r = postJson(client, cfgUrl, smToken, toJson(cfg), log);
            if (r == null || !r.path("success").asBoolean(false))
                throw new GeneratorException("Cấu hình lỗi: " + (r != null ? r.path("error").toString() : "?"));
            stepsRun.add("config");
        }

        // ── Step 3: POST /send-for-acceptance (Gửi nghiệm thu) — chỉ cho OncallCX/Tổng đài ──
        if (hasSendForAcceptanceStep(serviceType) && deployStatus < 3) {
            ObjectNode sfa = MAPPER.createObjectNode();
            sfa.put("deployId", deployId);
            sfa.put("deployCode", deployCode);
            sfa.put("updateBy", userAction);
            String sfaUrl = SM_SD_BASE + "/deploys/" + deployCode + "/send-for-acceptance";
            trace(log, "POST " + sfaUrl);
            JsonNode r = postJson(client, sfaUrl, smToken, toJson(sfa), log);
            if (r == null || !r.path("success").asBoolean(false))
                throw new GeneratorException("Gửi nghiệm thu lỗi: " + (r != null ? r.path("error").toString() : "?"));
            stepsRun.add("send-for-acceptance");
        }

        // ── Step 4: POST /complete (Hoàn thành) ──────────────────────────────
        int completeFinalStatus = completeStatus(serviceType);
        String effectiveCompleteDate = completeNeedsCompleteDate(serviceType) ? completeDate : null;
        ObjectNode completeDeploy = baseDeployNode(deployCode, "COMPLETE", completeFinalStatus, result, nowIso,
                userAction, note, serviceGroup, serviceType, departmentId, isInputCompleteDate, effectiveCompleteDate);
        ObjectNode completeBody = buildFullBody(completeDeploy, serviceInforOut, phoneAttachesOut, packagesOut,
                productServicesOut, materialsOut);
        String completeUrl = SM_SD_BASE + "/deploys/" + deployCode + "/complete";
        trace(log, "POST " + completeUrl + " status=" + completeFinalStatus + " result=" + result
                + " completeDate=" + effectiveCompleteDate);
        String completeBodyStr = toJson(completeBody);
        try {
            java.nio.file.Files.writeString(java.nio.file.Path.of("/tmp/sm_complete_body_" + deployCode + ".json"), completeBodyStr);
        } catch (Exception ignored) {}
        trace(log, "req body preview: " + completeBodyStr.substring(0, Math.min(2000, completeBodyStr.length())));
        JsonNode completeResp = postJson(client, completeUrl, smToken, completeBodyStr, log);
        boolean ok = completeResp != null && completeResp.path("success").asBoolean(false);
        if (!ok) {
            String msg = completeResp != null ? completeResp.path("error").path("message").asText("?") : "?";
            String errFull = completeResp != null ? completeResp.path("error").toString() : "?";
            trace(log, "complete fail detail: " + errFull.substring(0, Math.min(500, errFull.length())));
            throw new GeneratorException("Hoàn tất triển khai lỗi: " + msg + " | " + errFull.substring(0, Math.min(300, errFull.length())));
        }
        stepsRun.add("complete");
        trace(log, "Hoàn tất triển khai OK — steps=" + stepsRun);

        return GenerationResult.builder(type())
                .put("deployCode", deployCode).put("skipped", false)
                .put("contractNo", contractCode).put("subContractNo", subContractCode)
                .put("result", result).put("resultName", result == 1 ? "Thành công" : "Thất bại")
                .put("completeDate", completeDate)
                .put("steps", String.join(",", stepsRun))
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    // ── Builders ─────────────────────────────────────────────────────────────
    private ObjectNode baseDeployNode(String deployCode, String stepCode, int status, int result,
                                      String nowIso, String userAction, String note,
                                      int serviceGroup, int serviceType, long departmentId,
                                      int isInputCompleteDate, String completeDate) {
        ObjectNode d = MAPPER.createObjectNode();
        d.put("deployCode", deployCode);
        d.put("stepCode", stepCode);
        d.put("status", status);
        d.put("result", result);
        d.put("updateDate", nowIso);
        d.put("updateUser", userAction);
        d.put("note", note);
        d.put("appendixNote", "");
        d.put("serviceGroup", serviceGroup);
        d.put("serviceType", serviceType);
        if (completeDate != null) d.put("completeDate", completeDate);
        // isInputCompleteDate: 0 == null-ish (HI GIO), 1 == set (services có completeDate).
        if (isInputCompleteDate <= 0) d.putNull("isInputCompleteDate");
        else d.put("isInputCompleteDate", isInputCompleteDate);
        d.put("departmentId", departmentId);
        d.put("userAction", userAction);
        d.put("attachFile", "[]");
        d.put("attachFilesMaterials", "[]");
        return d;
    }

    private ObjectNode buildFullBody(ObjectNode deploy, ObjectNode serviceInfor, ArrayNode phoneAttaches,
                                     ArrayNode packages, ArrayNode productServices, ArrayNode materials) {
        ObjectNode body = MAPPER.createObjectNode();
        body.set("deploy", deploy);
        body.set("serviceInfor", serviceInfor);
        body.set("phoneAttaches", phoneAttaches);
        body.set("packages", packages);
        body.set("productServices", productServices);
        body.set("materials", materials);
        return body;
    }

    /** serviceParams (object) → serviceInfor.dataKeyValue[]. Auto fill value từ autoFill nếu rỗng.
     *  Union keys = GET detail serviceParams ∪ SERVICE_PARAMS_BY_TYPE[serviceType] để chắc chắn
     *  gửi đủ các field required dù GET detail chưa có chúng. */
    private ObjectNode buildServiceInfor(JsonNode serviceParams, Map<String, Object> autoFill, int serviceType) {
        ObjectNode si = MAPPER.createObjectNode();
        ArrayNode kv = MAPPER.createArrayNode();

        // Collect existing key→value from GET detail
        Map<String, String> existing = new LinkedHashMap<>();
        if (serviceParams != null && serviceParams.isObject()) {
            Iterator<Map.Entry<String, JsonNode>> it = serviceParams.fields();
            while (it.hasNext()) {
                Map.Entry<String, JsonNode> e = it.next();
                existing.put(e.getKey(), e.getValue().isNull() ? "" : e.getValue().asText(""));
            }
        }

        // Union với known required keys cho service này (giữ order của known-list)
        List<String> known = SERVICE_PARAMS_BY_TYPE.getOrDefault(serviceType, new ArrayList<>());
        Set<String> seen = new java.util.LinkedHashSet<>();
        List<String> orderedKeys = new ArrayList<>();
        for (String k : known) { if (seen.add(k)) orderedKeys.add(k); }
        for (String k : existing.keySet()) { if (seen.add(k)) orderedKeys.add(k); }

        for (String k : orderedKeys) {
            String v = existing.getOrDefault(k, "");
            if (v == null || v.isBlank()) {
                Object fill = findIgnoreCase(autoFill, k);
                if (fill != null) v = String.valueOf(fill);
            }
            ObjectNode row = MAPPER.createObjectNode();
            row.put("key", k);
            row.put("value", v != null ? v : "");
            kv.add(row);
        }
        si.set("dataKeyValue", kv);
        return si;
    }

    private Object findIgnoreCase(Map<String, Object> map, String key) {
        if (map == null || key == null) return null;
        for (Map.Entry<String, Object> e : map.entrySet()) {
            if (e.getKey().equalsIgnoreCase(key)) return e.getValue();
        }
        return null;
    }

    /** packageList → packages[] passthrough từ GET detail (giữ nguyên tất cả keys).
     *  Rename GET-detail uppercase keys (provinceID → provinceId, unitPriceUSD → unitPriceUsd)
     *  thành lowercase theo POST body shape của SM. Fill USD fields cho USD services nếu null. */
    private ArrayNode buildPackages(JsonNode packageList, Map<String, Object> autoFill, int serviceType) {
        ArrayNode out = MAPPER.createArrayNode();
        if (packageList == null || !packageList.isArray()) return out;
        boolean isUsdService = serviceType == 2001 || serviceType == 2002 || serviceType == 2003;
        String fillOrderId = (String) autoFill.get("orderId");
        String fillSubId   = (String) autoFill.get("subscriptionId");
        int    fillPayType = (int) autoFill.get("paymentType");
        long   fillUnitUsd = (long) autoFill.get("unitPriceUSD");
        long   fillTotalUsd = (long) autoFill.get("totalCostUSD");
        double fillRate = ((Number) autoFill.get("exchangeRate")).doubleValue();
        for (JsonNode pk : packageList) {
            // Deep copy nguyên package để giữ mọi field (packageServiceId, quantity, unitPrice, …)
            ObjectNode p = pk.deepCopy();

            // Rename uppercase ID → lowercase (POST body uses lowercase)
            renameField(p, "provinceID", "provinceId");
            renameField(p, "districtID", "districtId");
            renameField(p, "wardID", "wardId");
            renameField(p, "unitPriceUSD", "unitPriceUsd");
            renameField(p, "totalCostUSD", "totalCostUsd");

            // Null Decimal/numeric fields → 0 (SM deserializer không chấp nhận null cho Decimal)
            nullToZero(p, "exchangeRate", "unitPriceUsd", "totalCostUsd", "unitPrice", "intoMoney");

            // orderId + subscriptionId required cho MỌI service (SM validation) — pad per-package unique
            String uniqueSuffix = "-" + p.path("id").asLong(0);
            if (p.path("subscriptionId").isNull() || p.path("subscriptionId").asText("").isBlank())
                p.put("subscriptionId", fillSubId + uniqueSuffix);
            if (p.path("orderId").isNull() || p.path("orderId").asText("").isBlank())
                p.put("orderId", fillOrderId + uniqueSuffix);

            // paymentType + USD pricing cho USD services (2001/2002/2003)
            if (isUsdService) {
                if (p.path("paymentType").asInt(0) == 0) p.put("paymentType", fillPayType);
                if (p.path("unitPriceUsd").asLong(0) == 0) p.put("unitPriceUsd", fillUnitUsd);
                if (p.path("totalCostUsd").asLong(0) == 0) p.put("totalCostUsd", fillTotalUsd);
                if (p.path("exchangeRate").asDouble(0) == 0) p.put("exchangeRate", fillRate);
            }
            out.add(p);
        }
        return out;
    }

    private void renameField(ObjectNode obj, String oldKey, String newKey) {
        if (obj.has(oldKey)) {
            JsonNode v = obj.get(oldKey);
            obj.remove(oldKey);
            obj.set(newKey, v);
        }
    }

    /** Null numeric fields → 0 (SM backend reject null cho Decimal). */
    private void nullToZero(ObjectNode obj, String... keys) {
        for (String k : keys) {
            if (obj.has(k) && obj.get(k).isNull()) obj.put(k, 0);
        }
    }

    private ArrayNode buildProductServices(JsonNode list) {
        ArrayNode out = MAPPER.createArrayNode();
        if (list == null || !list.isArray()) return out;
        for (JsonNode ps : list) {
            ObjectNode p = ps.deepCopy();
            renameField(p, "provinceID", "provinceId");
            renameField(p, "districtID", "districtId");
            renameField(p, "wardID", "wardId");
            renameField(p, "unitPriceUSD", "unitPriceUsd");
            renameField(p, "totalCostUSD", "totalCostUsd");
            out.add(p);
        }
        return out;
    }

    private ArrayNode cloneArray(JsonNode src) {
        if (src == null || !src.isArray()) return MAPPER.createArrayNode();
        return src.deepCopy();
    }

    // ── HTTP ─────────────────────────────────────────────────────────────────
    private JsonNode getJson(HttpClient client, String url, String token, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token).GET().build();
        try {
            HttpResponse<String> r = client.send(req, HttpResponse.BodyHandlers.ofString());
            int sc = r.statusCode();
            trace(log, "-> GET " + sc);
            if (sc / 100 != 2) throw new GeneratorException("GET HTTP " + sc + ": " + r.body());
            return MAPPER.readTree(r.body());
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("GET lỗi: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e); }
    }

    private JsonNode postJson(HttpClient client, String url, String token, String body, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        try {
            HttpResponse<String> r = client.send(req, HttpResponse.BodyHandlers.ofString());
            int sc = r.statusCode();
            trace(log, "-> POST " + sc + " body=" + r.body().substring(0, Math.min(200, r.body().length())));
            if (sc / 100 != 2) throw new GeneratorException("POST HTTP " + sc + ": " + r.body());
            return MAPPER.readTree(r.body());
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("POST lỗi: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e); }
    }

    private String toJson(Object o) { try { return MAPPER.writeValueAsString(o); } catch (Exception e) { throw new GeneratorException("Serialize lỗi", e); } }
    private void trace(List<String> log, String line) { log.add("[" + LocalDateTime.now().format(TS) + "] " + line); }

    /** Decode JWT claim "Username" (or similar) để lấy username — không verify signature. */
    private String usernameFromToken(String jwt) {
        try {
            String[] parts = jwt.split("\\.");
            if (parts.length < 2) return null;
            String pad = parts[1];
            while (pad.length() % 4 != 0) pad += "=";
            byte[] decoded = java.util.Base64.getUrlDecoder().decode(pad);
            JsonNode payload = MAPPER.readTree(new String(decoded, java.nio.charset.StandardCharsets.UTF_8));
            for (String key : new String[]{"Username", "UserName", "username", "name"}) {
                String v = payload.path(key).asText(null);
                if (v != null && !v.isBlank()) return v;
            }
            // SOAP-style claim
            String soap = payload.path("http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name").asText(null);
            if (soap != null && !soap.isBlank()) return soap;
        } catch (Exception ignored) {}
        return null;
    }
}
