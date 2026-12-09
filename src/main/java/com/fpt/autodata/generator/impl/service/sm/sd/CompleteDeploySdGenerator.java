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
    private static final String SM_COMMON_BASE = "https://ftisapi-stag.fpt.net/sm/v2/api/common";
    private static final int TIMEOUT_SECONDS = 30;

    /** Cache department code → id across requests (per JVM) to avoid repeated lookups. */
    private static final Map<String, Long> DEPARTMENT_ID_CACHE = new java.util.concurrent.ConcurrentHashMap<>();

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

    /** UI-captured exact serviceInfor key order for POST /complete body per serviceType.
     *  Observation 2026-12-06: lowercase keys worked cho 2-step services nhưng không ghi
     *  workflow step history row cho multi-step (6007/13007/13002). UI dùng mix PascalCase
     *  với key duplicates (Uuid+UUID, Crm+CRM, OncallCXCluster x2). Copy exact để match. */
    private static final Map<Integer, List<String>> COMPLETE_SERVICE_INFOR_KEYS;
    static {
        COMPLETE_SERVICE_INFOR_KEYS = new HashMap<>();
        // 6007 HI GIO — from UI capture CH00086065-KT02
        COMPLETE_SERVICE_INFOR_KEYS.put(6007, Arrays.asList(
                "TenantId", "InitType", "VcdsCluster", "AccountName", "S3Region", "Uuid", "UUID", "Company", "UserName"));
        // 13007 OnCallCX — from UI capture CH00086730-KT01
        COMPLETE_SERVICE_INFOR_KEYS.put(13007, Arrays.asList(
                "EmailServer", "ConfigDate", "Domain", "ChannelModem", "OncallCXCluster", "OncallCXCluster",
                "OncallCluster", "VoiceMailStogeTime", "InitType", "Password", "TanentId",
                "RecodingFileStogeTime", "CrmDomainType", "CRMDomainType", "CrmDomain", "CRMDomain",
                "Company", "UserName"));
        // 13002 Tổng đài oncall — similar to 13007 but no OncallCXCluster
        COMPLETE_SERVICE_INFOR_KEYS.put(13002, Arrays.asList(
                "EmailServer", "ConfigDate", "Domain", "ChannelModem", "OncallCluster",
                "VoiceMailStogeTime", "InitType", "Password", "TanentId",
                "RecodingFileStogeTime", "CrmDomainType", "CRMDomainType", "CrmDomain", "CRMDomain",
                "Company", "UserName"));
    }

    /** serviceType → flow definition (how many steps + which status codes).
     *  Discovered via Playwright trace 2026-12-05 on FTMS stag UI. */
    private static boolean hasConfigStep(int serviceType) {
        return serviceType == 6007 || serviceType == 13007 || serviceType == 13002;
    }
    private static boolean hasSendForAcceptanceStep(int serviceType) {
        // 4-step OnCallCX/Tổng đài có Config + SFA
        // 13009 AutoCall có SFA (không có Config)
        return serviceType == 13007 || serviceType == 13002 || serviceType == 13009;
    }
    /** Config step requires admin password (OncallCX / Tổng đài). HI GIO không cần. */
    private static boolean configNeedsAdminPassword(int serviceType) {
        return serviceType == 13007 || serviceType == 13002;
    }
    /** initializeType value cho POST /config (QA mode = manual). */
    private static int configInitializeType(int serviceType) {
        return serviceType == 6007 ? 2 : 1;
    }
    /** Status gửi trong body assignee (= deployStatus SAU khi Phân công done).
     *  Observation 2026-12-06: tất cả service đều set deployStatus=2 sau Phân công
     *  (workflow step INPROCESS = stepOrder 1 → isFinish=true → deployStatus 2). */
    private static int assigneeStatus(int serviceType) {
        return 2;
    }
    /** Status gửi trong body /complete.
     *  Experiment 2026-12-06: khi body.deployStatus trùng với deployStatus hiện tại
     *  của deploy, backend ghi workflowStepTracking.COMPLETE với updateUser.
     *  Khi khác 1 bước, backend đôi khi không ghi row (observations with HI GIO & OnCallCX).
     *  Pattern an toàn:
     *    - 2-step (sau assignee deployStatus=2): send 2 (same) → WORKS
     *    - 13009 (sau SFA deployStatus=3): send 3 (same) → WORKS
     *    - 6007 (sau config deployStatus=3): send 3 (same) → thỉnh thoảng không ghi
     *    - 13007/13002 (sau SFA deployStatus=4): send 4 (same) → thỉnh thoảng không ghi
     *  Dùng +1 cho multi-step để chắc chắn step history record (hint từ UI pattern). */
    private static int completeStatus(int serviceType) {
        if (serviceType == 13007 || serviceType == 13002) return 5; // 4-step → increment to 5
        if (serviceType == 6007) return 4; // 3-step HI GIO → increment to 4
        if (serviceType == 13009) return 4; // AutoCall → increment to 4
        return 2; // 2-step (already works với 2)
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
        // Default HI GIO với Tạo mới flow (InitType=1) → TenantId rỗng, AccountName sẽ sinh sau.
        // VcdsCluster=HCM01 (valid cluster). S3Region="1" (HCM region code).
        String svcTenantId = Params.optString(p, "tenantId", "");
        String svcVcdsCluster = Params.optString(p, "vcdsCluster", "HCM01");
        String svcAccountName = Params.optString(p, "accountName", "");
        String svcS3Region = Params.optString(p, "s3Region", "1");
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
        long   departmentIdRaw = data.path("departmentId").asLong(0);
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

        // ── Department lookup ────────────────────────────────────────────────
        // BUG fix 2026-12-06: /assignee + /complete + /send-for-acceptance step
        // history silently drops updateUser khi departmentId=0. Backend lookup
        // actor-by-department fails → FTMS timeline shows grey "kỹ thuật thực hiện".
        // Always resolve ACTOR's departmentId từ JWT.department_code (actor =
        // người đang chạy generator); fallback về departmentIdRaw nếu lookup fail.
        long departmentId = 0;
        String deptCode = departmentCodeFromToken(smToken);
        if (deptCode != null && !deptCode.isBlank()) {
            Long resolved = resolveDepartmentId(client, smToken, deptCode, log);
            if (resolved != null && resolved > 0) {
                departmentId = resolved;
                trace(log, "Resolved departmentId=" + departmentId + " từ JWT.department_code=" + deptCode);
            }
        }
        if (departmentId <= 0) {
            departmentId = departmentIdRaw;
            trace(log, "Fallback departmentId=" + departmentId + " từ GET detail (raw)");
        }
        if (departmentId <= 0)
            trace(log, "WARN: departmentId vẫn = 0 — step history có thể không ghi được actor");

        trace(log, "deployCode=" + deployCode + " deployStatus=" + deployStatus + " result=" + currentResult
                + " dept=" + departmentId + " svcGroup=" + serviceGroup + " svcType=" + serviceType
                + " HĐ=" + contractCode + " PL=" + subContractCode);

        // Skip nếu đã Hoàn tất rồi. Dấu hiệu: result != 0 (đã có Thành công/Thất bại).
        // deployStatus có thể vẫn đứng ở số thấp nhưng nếu result đã set → BMS đã sync.
        if (currentResult != 0) {
            trace(log, "Phiếu đã Hoàn thành (deployStatus=" + deployStatus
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

        int assigneeTargetStatus = assigneeStatus(serviceType);
        List<String> stepsRun = new ArrayList<>();
        // Track deployStatus locally as we POST steps — backend advances it 1→2→3→4…
        // We must use the current local status (not GET-time status) để quyết định
        // step kế tiếp (nếu không sẽ gọi /config khi deployStatus GET=1 nhưng Phân công
        // vừa thực thi xong trong cùng request này).
        int liveStatus = deployStatus;

        // ── Step 1: POST /assignee (Phân công) ───────────────────────────────
        // Fresh deploy: deployStatus=1 (INPROCESS step is current → Phân công pending).
        // Sau Phân công: deployStatus=2 (COMPLETE/CONFIG step current).
        if (liveStatus < assigneeTargetStatus) {
            String nowIso = LocalDateTime.now(ZoneOffset.UTC).format(ISO_TS);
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
            liveStatus = assigneeTargetStatus;
            sleepBetweenSteps();
        } else {
            trace(log, "liveStatus=" + liveStatus + " >= " + assigneeTargetStatus + " — bỏ qua assignee");
        }

        // ── Step 2: POST /config (Cấu hình) — chỉ cho HI GIO/OncallCX/Tổng đài ──
        if (hasConfigStep(serviceType) && liveStatus < 3) {
            // UI pattern: 2-phase config → first POST doneConfig=false (auto-config attempt),
            // backend returns failure → UI shows "Cấu hình thất bại, thực hiện thủ công?" dialog →
            // user confirms → second POST doneConfig=true confirms manual mode.
            // Single doneConfig=true shortcut đôi khi khiến backend bỏ qua step COMPLETE
            // → implement 2-phase để match UI.
            int cfgTargetStatus = 3;
            String cfgUrl = SM_SD_BASE + "/deploys/" + deployCode + "/config";
            // Phase 1: doneConfig=false (auto-config attempt)
            ObjectNode cfg1 = MAPPER.createObjectNode();
            cfg1.put("deployId", deployId);
            cfg1.put("deployCode", deployCode);
            cfg1.put("deployStatus", cfgTargetStatus);
            cfg1.put("serviceGroup", serviceGroup);
            cfg1.put("serviceType", serviceType);
            cfg1.put("departmentId", departmentId);
            cfg1.put("updateUser", userAction);
            cfg1.put("userAction", userAction);
            if (configNeedsAdminPassword(serviceType)) cfg1.put("adminPassword", svcPassword);
            cfg1.put("doneConfig", false);
            cfg1.put("initializeType", configInitializeType(serviceType));
            trace(log, "POST config phase 1 doneConfig=false");
            try { postJson(client, cfgUrl, smToken, toJson(cfg1), log); } catch (Exception ignored) {}
            sleepBetweenSteps();
            // Phase 2: doneConfig=true (user confirms manual)
            ObjectNode cfg2 = cfg1.deepCopy();
            cfg2.put("doneConfig", true);
            trace(log, "POST config phase 2 doneConfig=true");
            JsonNode r = postJson(client, cfgUrl, smToken, toJson(cfg2), log);
            if (r == null || !r.path("success").asBoolean(false))
                throw new GeneratorException("Cấu hình lỗi: " + (r != null ? r.path("error").toString() : "?"));
            stepsRun.add("config");
            liveStatus = cfgTargetStatus;
            sleepBetweenSteps();
        }

        // ── Step 3: POST /send-for-acceptance (Gửi nghiệm thu) — chỉ cho OncallCX/Tổng đài ──
        // BUG fix 2026-12-06: body cũ chỉ gửi {deployId, deployCode, updateBy} — backend
        // thiếu dept/user context nên skip ghi SENDFORACCEPTANCE row trong workflow
        // tracking. Bổ sung departmentId + userAction + updateUser + serviceGroup/Type
        // để match pattern của /config body (step bên trước đã ghi OK).
        // SFA target: deployStatus sau khi SFA step isFinish=true (COMPLETE step kế tiếp current).
        //  - 4-step services (13007, 13002): CONFIG(2)→SFA(3)→COMPLETE(4)
        //    sau SFA deployStatus=4, nhưng SM backend thực tế expect status=4 trong SFA body
        //    (test 2026-12-06 không thấy lỗi với value 4; chạy OK và ghi history).
        //    Hmm — thực ra là status=3? Check lại: SFA body status gửi = target của SFA step.
        //  - 13009 AutoCall (no CONFIG): INPROCESS(1)→SFA(2)→COMPLETE(3), sau SFA deployStatus=3
        int sfaTargetStatus = (serviceType == 13009) ? 3 : 4;
        if (hasSendForAcceptanceStep(serviceType) && liveStatus < sfaTargetStatus) {
            ObjectNode sfa = MAPPER.createObjectNode();
            sfa.put("deployId", deployId);
            sfa.put("deployCode", deployCode);
            sfa.put("deployStatus", sfaTargetStatus);
            sfa.put("serviceGroup", serviceGroup);
            sfa.put("serviceType", serviceType);
            sfa.put("departmentId", departmentId);
            sfa.put("updateBy", userAction);
            sfa.put("updateUser", userAction);
            sfa.put("userAction", userAction);
            String sfaUrl = SM_SD_BASE + "/deploys/" + deployCode + "/send-for-acceptance";
            trace(log, "POST " + sfaUrl + " body=" + toJson(sfa));
            JsonNode r = postJson(client, sfaUrl, smToken, toJson(sfa), log);
            if (r == null || !r.path("success").asBoolean(false))
                throw new GeneratorException("Gửi nghiệm thu lỗi: " + (r != null ? r.path("error").toString() : "?"));
            stepsRun.add("send-for-acceptance");
            liveStatus = sfaTargetStatus;
            sleepBetweenSteps();
        }

        // ── Step 4: POST /complete (Hoàn thành) ──────────────────────────────
        // UI pattern captured from CH00086065-KT02 (6007) and CH00086730-KT01 (13007):
        //  - packages/productServices/phoneAttaches dùng MINIMAL shape (chỉ address+payment+id)
        //  - deploy.userAction = deploy.deployUser (người được Phân công), KHÔNG phải actor
        //  - deploy.updateUser = actor (DuyVM4 đang chạy generator)
        //  - deploy.departmentId = deploy's stored department (từ Phân công)
        // Extra sleep khi có nhiều step trước đó — backend có dedup window dài cho
        // multi-step services, 2.5s không đủ, cần 10s+. Khi có config/sfa thì 30s.
        if (stepsRun.size() >= 3) {
            // Re-GET detail để sync state mới nhất trước /complete
            try { Thread.sleep(30000); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
            trace(log, "Re-GET detail để sync state trước /complete");
            JsonNode refreshResp = getJson(client, detailUrl, smToken, log);
            if (refreshResp != null && refreshResp.path("success").asBoolean(false)) {
                data = refreshResp.path("data");
            }
        } else if (stepsRun.size() > 1) {
            try { Thread.sleep(10000); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }
        int completeFinalStatus = completeStatus(serviceType);
        String effectiveCompleteDate = completeNeedsCompleteDate(serviceType) ? completeDate : null;
        String completeNowIso = LocalDateTime.now(ZoneOffset.UTC).format(ISO_TS);
        // For /complete body: userAction = deploy's assigned user (deployUser from GET).
        // After we ran /assignee với userAction=our-user, deploy.deployUser = our-user.
        // Nhưng để chắc chắn match UI pattern, dùng lại deployUser từ GET detail.
        String completeUserAction = !deployUser.isBlank() ? deployUser : userAction;
        ObjectNode completeDeploy = baseDeployNode(deployCode, "COMPLETE", completeFinalStatus, result, completeNowIso,
                userAction, note, serviceGroup, serviceType, departmentId, isInputCompleteDate, effectiveCompleteDate);
        // Override: in /complete body, deploy.userAction is deployUser (not actor).
        completeDeploy.put("userAction", completeUserAction);
        // Build packages/productServices/phoneAttaches cho /complete body.
        // Multi-step services (6007/13007/13002): UI gửi packages ZEROED + productServices+materials+phoneAttaches EMPTY.
        // Dùng real data cho multi-step → backend skip ghi workflow step COMPLETE (confirmed via UI body diff 2026-12-06).
        ArrayNode packagesMin;
        ArrayNode productServicesMin;
        ArrayNode phoneAttachesMin;
        if (hasConfigStep(serviceType)) {
            packagesMin = buildZeroPackagesForComplete(deployInfo.path("packages").path("packageList"));
            productServicesMin = MAPPER.createArrayNode(); // empty
            phoneAttachesMin = MAPPER.createArrayNode(); // empty
        } else {
            packagesMin = buildMinimalPackages(deployInfo.path("packages").path("packageList"));
            productServicesMin = buildMinimalProductServices(deployInfo.path("productServices").path("productServiceList"));
            phoneAttachesMin = buildMinimalPhoneAttaches(deployInfo.path("phoneAttaches"));
        }
        // UI pattern: multi-step (6007/13007/13002) gửi exact-match UI serviceInfor keys
        // bao gồm duplicates (Uuid+UUID, Crm+CRM, OncallCXCluster x2). Observation 2026-12-06:
        // thiếu exact keys → backend skip ghi workflow step history row cho COMPLETE step.
        ObjectNode serviceInforForComplete = hasConfigStep(serviceType)
                ? buildServiceInforForComplete(data.path("serviceParams"), autoFill, serviceType)
                : serviceInforOut;
        ObjectNode completeBody = buildFullBody(completeDeploy, serviceInforForComplete, phoneAttachesMin, packagesMin,
                productServicesMin, materialsOut);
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

    /** PascalCase variant of a camelCase key (first letter uppercase).
     *  Why: UI sends PascalCase keys trong /complete body (test 2026-12-06).
     *  Lowercase keys trong body làm backend không ghi workflow step history row
     *  cho multi-step services (6007/13007/13002). */
    private static String toPascalCase(String camelKey) {
        if (camelKey == null || camelKey.isEmpty()) return camelKey;
        return Character.toUpperCase(camelKey.charAt(0)) + camelKey.substring(1);
    }

    /** serviceParams (object) → serviceInfor.dataKeyValue[]. Auto fill value từ autoFill nếu rỗng.
     *  Union keys = GET detail serviceParams ∪ SERVICE_PARAMS_BY_TYPE[serviceType] để chắc chắn
     *  gửi đủ các field required dù GET detail chưa có chúng. */
    private ObjectNode buildServiceInfor(JsonNode serviceParams, Map<String, Object> autoFill, int serviceType) {
        return buildServiceInfor(serviceParams, autoFill, serviceType, false);
    }

    /** Build serviceInfor matching EXACT UI key order + case for POST /complete body.
     *  Only applies to multi-step services where UI uses weird key patterns (Pascal + duplicates).
     *  For 2-step services, fallback to buildServiceInfor() với lowercase.
     *  NO AUTOFILL — UI sends GET-detail values AS-IS. Autofilling changes backend thinks
     *  it's a real edit → skip step history write. */
    private ObjectNode buildServiceInforForComplete(JsonNode serviceParams, Map<String, Object> autoFill,
                                                    int serviceType) {
        List<String> uiKeys = COMPLETE_SERVICE_INFOR_KEYS.get(serviceType);
        if (uiKeys == null) {
            // Fallback: use normal buildServiceInfor
            return buildServiceInfor(serviceParams, autoFill, serviceType, false);
        }
        ObjectNode si = MAPPER.createObjectNode();
        ArrayNode kv = MAPPER.createArrayNode();

        // Build existing map case-insensitive lookup
        Map<String, String> existing = new LinkedHashMap<>();
        if (serviceParams != null && serviceParams.isObject()) {
            Iterator<Map.Entry<String, JsonNode>> it = serviceParams.fields();
            while (it.hasNext()) {
                Map.Entry<String, JsonNode> e = it.next();
                existing.put(e.getKey(), e.getValue().isNull() ? "" : e.getValue().asText(""));
            }
        }

        for (String uiKey : uiKeys) {
            String v = findValueCaseInsensitive(existing, uiKey);
            // Fallback to autoFill when existing value is empty — simulates user input in UI.
            // Backend checks presence of VcdsCluster/TenantId etc. when marking COMPLETE step finished.
            if (v == null || v.isBlank()) {
                Object fill = findIgnoreCase(autoFill, uiKey);
                if (fill != null) v = String.valueOf(fill);
            }
            ObjectNode row = MAPPER.createObjectNode();
            row.put("key", uiKey);
            row.put("value", v != null ? v : "");
            kv.add(row);
        }
        si.set("dataKeyValue", kv);
        return si;
    }

    private String findValueCaseInsensitive(Map<String, String> map, String key) {
        if (map == null || key == null) return null;
        for (Map.Entry<String, String> e : map.entrySet()) {
            if (e.getKey().equalsIgnoreCase(key)) return e.getValue();
        }
        return null;
    }

    private ObjectNode buildServiceInfor(JsonNode serviceParams, Map<String, Object> autoFill,
                                         int serviceType, boolean pascalCase) {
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
            row.put("key", pascalCase ? toPascalCase(k) : k);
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

    /** Minimal packages shape cho POST /complete (confirmed từ UI 2026-12-06 OnCallCX + HI GIO).
     *  Chỉ giữ id + address info + payment fields. Loại bỏ packageName, serviceDetails, quantity…
     *  UI của Hoàn thành chỉ cần đủ để backend xác định package → ghi workflow step history. */
    /** For multi-step services' /complete body, UI sends packages[] with 1 entry all ZEROED
     *  (id=0, addressFull="", provinceId=0, …). Deviation from this causes backend to skip
     *  stamping workflowStepTracking.COMPLETE.updateUser. Confirmed via UI body diff 2026-12-06. */
    private ArrayNode buildZeroPackagesForComplete(JsonNode packageList) {
        ArrayNode out = MAPPER.createArrayNode();
        // Always produce at least one zero entry (matches UI even if source empty)
        int size = (packageList != null && packageList.isArray() && packageList.size() > 0) ? 1 : 1;
        for (int i = 0; i < size; i++) {
            ObjectNode p = MAPPER.createObjectNode();
            p.put("id", 0);
            p.put("addressFull", "");
            p.put("provinceId", 0);
            p.put("districtId", 0);
            p.put("wardId", 0);
            p.put("address", "");
            p.put("provinceName", "");
            p.put("districtName", "");
            p.put("wardName", "");
            p.put("subscriptionId", "");
            p.put("orderId", "");
            p.put("paymentType", 0);
            p.put("unitPriceUsd", 0);
            p.put("totalCostUsd", 0);
            p.put("exchangeRate", 0);
            out.add(p);
        }
        return out;
    }

    private ArrayNode buildMinimalPackages(JsonNode packageList) {
        ArrayNode out = MAPPER.createArrayNode();
        if (packageList == null || !packageList.isArray()) return out;
        for (JsonNode pk : packageList) {
            ObjectNode p = MAPPER.createObjectNode();
            p.put("id", pk.path("id").asLong(0));
            p.put("addressFull", pk.path("addressFull").asText(""));
            // Province/District/Ward IDs — uppercase trong GET detail
            long provinceId = pk.has("provinceId") ? pk.path("provinceId").asLong(0) : pk.path("provinceID").asLong(0);
            long districtId = pk.has("districtId") ? pk.path("districtId").asLong(0) : pk.path("districtID").asLong(0);
            long wardId = pk.has("wardId") ? pk.path("wardId").asLong(0) : pk.path("wardID").asLong(0);
            p.put("provinceId", provinceId);
            p.put("districtId", districtId);
            p.put("wardId", wardId);
            p.put("address", pk.path("address").asText(""));
            p.put("provinceName", "");
            p.put("districtName", "");
            p.put("wardName", "");
            p.put("subscriptionId", pk.path("subscriptionId").asText(""));
            p.put("orderId", pk.path("orderId").asText(""));
            p.put("paymentType", pk.path("paymentType").asInt(0));
            long upUsd = pk.has("unitPriceUsd") ? pk.path("unitPriceUsd").asLong(0) : pk.path("unitPriceUSD").asLong(0);
            long tcUsd = pk.has("totalCostUsd") ? pk.path("totalCostUsd").asLong(0) : pk.path("totalCostUSD").asLong(0);
            p.put("unitPriceUsd", upUsd);
            p.put("totalCostUsd", tcUsd);
            double er = pk.path("exchangeRate").asDouble(0);
            if (er == 0) p.put("exchangeRate", 0); else p.put("exchangeRate", er);
            out.add(p);
        }
        return out;
    }

    /** Minimal productServices shape — same minimal fields as packages. */
    private ArrayNode buildMinimalProductServices(JsonNode list) {
        ArrayNode out = MAPPER.createArrayNode();
        if (list == null || !list.isArray()) return out;
        for (JsonNode ps : list) {
            ObjectNode p = MAPPER.createObjectNode();
            p.put("id", ps.path("id").asLong(0));
            p.put("addressFull", ps.path("addressFull").asText(""));
            long provinceId = ps.has("provinceId") ? ps.path("provinceId").asLong(0) : ps.path("provinceID").asLong(0);
            long districtId = ps.has("districtId") ? ps.path("districtId").asLong(0) : ps.path("districtID").asLong(0);
            long wardId = ps.has("wardId") ? ps.path("wardId").asLong(0) : ps.path("wardID").asLong(0);
            p.put("provinceId", provinceId);
            p.put("districtId", districtId);
            p.put("wardId", wardId);
            p.put("address", ps.path("address").asText(""));
            p.put("provinceName", "");
            p.put("districtName", "");
            p.put("wardName", "");
            p.put("subscriptionId", ps.path("subscriptionId").asText(""));
            p.put("orderId", ps.path("orderId").asText(""));
            p.put("paymentType", ps.path("paymentType").asInt(0));
            long upUsd = ps.has("unitPriceUsd") ? ps.path("unitPriceUsd").asLong(0) : ps.path("unitPriceUSD").asLong(0);
            long tcUsd = ps.has("totalCostUsd") ? ps.path("totalCostUsd").asLong(0) : ps.path("totalCostUSD").asLong(0);
            p.put("unitPriceUsd", upUsd);
            p.put("totalCostUsd", tcUsd);
            double er = ps.path("exchangeRate").asDouble(0);
            if (er == 0) p.put("exchangeRate", 0); else p.put("exchangeRate", er);
            out.add(p);
        }
        return out;
    }

    /** Minimal phoneAttaches shape — match UI pattern (just functional fields). */
    private ArrayNode buildMinimalPhoneAttaches(JsonNode src) {
        ArrayNode out = MAPPER.createArrayNode();
        if (src == null || !src.isArray()) return out;
        for (JsonNode p : src) {
            ObjectNode e = MAPPER.createObjectNode();
            e.put("id", p.path("id").asLong(0));
            e.put("provider", p.path("provider").asInt(0));
            e.put("phoneNumber", p.path("phoneNumber").asText(""));
            e.put("contractIvoice", p.path("contractIvoice").asText(""));
            e.put("ipHost", p.path("ipHost").asText(""));
            e.put("port", p.path("port").asText(""));
            e.put("callIOFormat", p.path("callIOFormat").asText(""));
            e.put("extensionInfor", p.path("extensionInfor").asText(""));
            e.put("userCRMEmail", p.path("userCRMEmail").asText(""));
            e.put("userCRMRoleName", p.path("userCRMRoleName").asText(""));
            e.put("userCRMRole", p.path("userCRMRole").asInt(0));
            e.put("deployType", p.path("deployType").asInt(0));
            out.add(e);
        }
        return out;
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
            // SM backend rejects null for Decimal fields (6002 Hosting/Email + others).
            nullToZero(p, "exchangeRate", "unitPriceUsd", "totalCostUsd", "unitPrice", "intoMoney");
            // orderId + subscriptionId required cho MỌI service (SM validation) — pad per-ps unique
            String uniqueSuffix = "-" + p.path("id").asLong(0);
            if (p.path("subscriptionId").isNull() || p.path("subscriptionId").asText("").isBlank())
                p.put("subscriptionId", "SUB-TEST" + uniqueSuffix);
            if (p.path("orderId").isNull() || p.path("orderId").asText("").isBlank())
                p.put("orderId", "ORD-TEST" + uniqueSuffix);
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
                .header("Accept-Language", "vi")
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/")
                .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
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

    /** Chờ 2.5s giữa 2 step POST để backend commit record trước khi step tiếp theo
     *  insert (nếu không có, 2 updateDate quá gần nhau → backend dedup silently). */
    private void sleepBetweenSteps() {
        try { Thread.sleep(2500); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
    }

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

    /** Decode JWT claim "DepartmentCode" / "department_code" để lấy mã phòng ban. */
    private String departmentCodeFromToken(String jwt) {
        try {
            String[] parts = jwt.split("\\.");
            if (parts.length < 2) return null;
            String pad = parts[1];
            while (pad.length() % 4 != 0) pad += "=";
            byte[] decoded = java.util.Base64.getUrlDecoder().decode(pad);
            JsonNode payload = MAPPER.readTree(new String(decoded, java.nio.charset.StandardCharsets.UTF_8));
            for (String key : new String[]{"DepartmentCode", "departmentCode", "department_code"}) {
                String v = payload.path(key).asText(null);
                if (v != null && !v.isBlank()) return v;
            }
        } catch (Exception ignored) {}
        return null;
    }

    /** Resolve departmentCode → departmentId qua /common/master-datas/department-selections.
     *  Cache kết quả per JVM để tránh gọi lại. */
    private Long resolveDepartmentId(HttpClient client, String smToken, String deptCode, List<String> log) {
        Long cached = DEPARTMENT_ID_CACHE.get(deptCode);
        if (cached != null) return cached;
        try {
            String url = SM_COMMON_BASE + "/master-datas/department-selections";
            JsonNode r = getJson(client, url, smToken, log);
            if (r == null) return null;
            JsonNode items = r.path("data");
            if (items != null && items.isArray()) {
                for (JsonNode it : items) {
                    String code = it.path("code").asText("");
                    if (deptCode.equalsIgnoreCase(code)) {
                        long id = it.path("id").asLong(0);
                        if (id > 0) DEPARTMENT_ID_CACHE.put(deptCode, id);
                        return id;
                    }
                }
            }
        } catch (Exception e) {
            trace(log, "Lookup departmentId cho code=" + deptCode + " lỗi: " + e.getMessage());
        }
        return null;
    }
}
