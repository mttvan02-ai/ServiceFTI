package com.fpt.autodata.generator.impl.service.sm.sd;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fpt.autodata.config.AutodataProperties;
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
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Tạo YCTHD (triển khai SM) cho <b>tất cả</b> dịch vụ nhóm SD —
 * Cloud partner (Azure 2002 / Office365 2001 / Windows365 2003),
 * Điện toán đám mây (HI GIO CLOUD 6007 / Hosting-Email 6002),
 * Tổng đài (AutoCall 13009), Thiết bị (SDwan 9005).
 *
 * <p>Xử lý đặc thù per serviceType:
 * <ul>
 *   <li>SDwan 9005: dataDetail type=2 (productServiceList), địa chỉ đầy đủ.</li>
 *   <li>HI GIO 6007: serviceDetails resourceMap, type=2 productServices, isLadderPrice=0.</li>
 *   <li>Các dịch vụ còn lại: dataDetail type=1, isLadderPrice từ pack.</li>
 * </ul>
 */
@Component
public class InsertSmSdRegistrationGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 30;

    private static final int SVC_SDWAN = 9005;
    private static final int SVC_HIGIO = 6007;

    private final AutodataProperties properties;

    public InsertSmSdRegistrationGenerator(AutodataProperties properties) {
        this.properties = properties;
    }

    @Override public String type()        { return "sm.sd.insert-registration"; }
    @Override public String displayName() { return "Tạo YCTHD — dịch vụ SM SD (generic: Azure/O365/Win365/HI GIO/Hosting/AutoCall/SDwan)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "POST /sm/v2/sd/api/registrations (SM) → POST {bmsBase}/registration/{id} (BMS v2). "
             + "Phủ toàn bộ dịch vụ SD generic theo serviceGroup/serviceType + serviceInforJson.";
    }
    @Override public String signature() {
        return "POST {SM_SD_BASE}/registrations, POST {bmsBase}/registration/{registrationId}";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("bmsToken").label("BMS Bearer token").required().hint("auth.get-token-api"),
                ParamSpec.password("smToken").label("SM Bearer token").required().hint("auth.get-sm-token-api"),

                ParamSpec.text("opportunityId").label("Mã cơ hội").required().placeholder("CH00086772"),
                ParamSpec.number("registrationId").label("Registration ID").required(),
                ParamSpec.text("taxId").label("Mã số thuế KH").required(),
                ParamSpec.number("serviceId").label("Service ID (BMS)").required(),
                ParamSpec.number("serviceGroup").label("Service Group").required().placeholder("2000"),
                ParamSpec.number("serviceType").label("Service Type").required().placeholder("2002"),
                ParamSpec.text("saleName").label("Sale username").required(),

                ParamSpec.number("packId").label("ID gói dịch vụ").required(),
                ParamSpec.text("packName").label("Tên gói dịch vụ").required(),
                ParamSpec.text("packIdentifier").label("Package identifier").defaultValue("1"),
                ParamSpec.number("packPrice").label("Đơn giá (đ)").defaultValue(0),
                ParamSpec.number("qty").label("Số lượng").defaultValue(1),
                ParamSpec.number("months").label("Số tháng").defaultValue(1),
                ParamSpec.number("vat").label("VAT (%)").defaultValue(10),
                ParamSpec.number("isAddOn").label("Gói add-on? (0/1)").defaultValue(0),
                ParamSpec.number("licenseSize").label("License size").defaultValue(1),
                ParamSpec.number("isLadderPrice").label("Ladder price? (0/1) — từ pack").defaultValue(1),
                ParamSpec.number("prepaidMonth").label("Prepaid month — từ pack").defaultValue(0),

                ParamSpec.text("serviceInforJson").label("serviceInfor.dataValue (JSON)").defaultValue("")
                        .hint("{\"accessLink\":\"...\",\"domain\":\"...\"}; để trống = {}"),
                ParamSpec.text("productServicesJson").label("Sản phẩm dịch vụ (JSON array)").defaultValue("")
                        .hint("Array từ sm.sd.get-services; type=2 entries"),

                // Địa chỉ — SDwan bắt buộc; HiGio optional
                ParamSpec.number("locationId").label("Tỉnh/Thành (provinceId)").defaultValue(8),
                ParamSpec.number("districtId").label("District ID").defaultValue(1000009712),
                ParamSpec.number("wardId").label("Ward ID (0 = dùng districtId)").defaultValue(0),
                ParamSpec.text("provinceName").label("Tên tỉnh/thành").defaultValue(""),
                ParamSpec.text("districtName").label("Tên quận/huyện").defaultValue(""),
                ParamSpec.text("wardName").label("Tên phường/xã").defaultValue(""),
                ParamSpec.text("address").label("Địa chỉ").defaultValue("22 Nguyễn Văn A"),

                // BMS contact
                ParamSpec.text("billingName").label("Tên liên hệ thanh toán").defaultValue("qc"),
                ParamSpec.text("billingEmail").label("Email thanh toán").required(),
                ParamSpec.text("billingPhone").label("SĐT thanh toán").defaultValue("0345844589"),
                ParamSpec.text("techName").label("Tên liên hệ kỹ thuật").defaultValue("qc"),
                ParamSpec.text("techEmail").label("Email kỹ thuật").required(),
                ParamSpec.text("techPhone").label("SĐT kỹ thuật").defaultValue("0345855458"),

                ParamSpec.number("feeContract").label("Cước 1 lần (VNĐ)").defaultValue(0),
                ParamSpec.number("monthlyFeeContract").label("Cước tháng (VNĐ)").defaultValue(0),
                ParamSpec.number("dateContractMonth").label("Số tháng HĐ").defaultValue(1),
                ParamSpec.number("limitCreditDay").label("Hạn mức công nợ (ngày)").defaultValue(30),
                ParamSpec.text("effectiveDate").label("Ngày hiệu lực HĐ (yyyy-MM-dd)")
                        .defaultValue(LocalDate.now().minusDays(1).toString())
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String bmsToken = Params.requireString(p, "bmsToken");
        String smToken  = Params.requireString(p, "smToken");
        String bmsBase  = properties.getApi().getBaseUrl().replaceAll("/$", "");

        String opportunityId  = Params.requireString(p, "opportunityId");
        int    registrationId = (int) Params.optInt(p, "registrationId", 0);
        if (registrationId == 0) throw new GeneratorException("registrationId là bắt buộc");
        String taxId     = Params.requireString(p, "taxId");
        int    serviceId = (int) Params.optInt(p, "serviceId", 0);
        if (serviceId == 0) throw new GeneratorException("serviceId là bắt buộc");
        int    serviceGroup = (int) Params.optInt(p, "serviceGroup", 0);
        if (serviceGroup == 0) throw new GeneratorException("serviceGroup là bắt buộc");
        int    serviceType  = (int) Params.optInt(p, "serviceType", 0);
        if (serviceType == 0) throw new GeneratorException("serviceType là bắt buộc");
        String saleName  = Params.requireString(p, "saleName");
        String refCode   = opportunityId + "_" + registrationId;

        int    packId        = (int) Params.optInt(p, "packId", 0);
        if (packId == 0) throw new GeneratorException("packId là bắt buộc");
        String packName      = Params.requireString(p, "packName");
        String packIdentifier = Params.optString(p, "packIdentifier", "1");
        long   packPrice     = Params.optInt(p, "packPrice", 0);
        int    qty           = (int) Params.optInt(p, "qty", 1);
        int    months        = (int) Params.optInt(p, "months", 1);
        int    vat           = (int) Params.optInt(p, "vat", 10);
        int    isAddOn       = (int) Params.optInt(p, "isAddOn", 0);
        int    licenseSize   = (int) Params.optInt(p, "licenseSize", 1);
        int    isLadderPrice = (int) Params.optInt(p, "isLadderPrice", 1);
        int    prepaidMonth  = (int) Params.optInt(p, "prepaidMonth", 0);

        String serviceInforJson    = Params.optString(p, "serviceInforJson", "");
        String productServicesJson = Params.optString(p, "productServicesJson", "");

        int    locationId   = (int) Params.optInt(p, "locationId", 8);
        long   districtId   = Params.optInt(p, "districtId", 1000009712);
        long   wardIdRaw    = Params.optInt(p, "wardId", 0);
        long   wardId       = wardIdRaw == 0 ? districtId : wardIdRaw;
        String provinceName = Params.optString(p, "provinceName", "");
        String districtName = Params.optString(p, "districtName", "");
        String wardName     = Params.optString(p, "wardName", "");
        String address      = Params.optString(p, "address", "22 Nguyễn Văn A");
        String addressFull  = address + (districtName.isEmpty() ? "" : ", " + districtName)
                            + (provinceName.isEmpty() ? "" : ", " + provinceName);

        String billingName  = Params.optString(p, "billingName", "qc");
        String billingEmail = Params.requireString(p, "billingEmail");
        String billingPhone = Params.optString(p, "billingPhone", "0345844589");
        String techName     = Params.optString(p, "techName", "qc");
        String techEmail    = Params.requireString(p, "techEmail");
        String techPhone    = Params.optString(p, "techPhone", "0345855458");

        long   feeContract       = Params.optInt(p, "feeContract", 0);
        long   monthlyFee        = Params.optInt(p, "monthlyFeeContract", 0);
        int    dateContractMonth = (int) Params.optInt(p, "dateContractMonth", 1);
        int    limitCreditDay    = (int) Params.optInt(p, "limitCreditDay", 30);
        String effectiveDate     = Params.optString(p, "effectiveDate", LocalDate.now().minusDays(1).toString());

        boolean isSdwan = serviceType == SVC_SDWAN;
        boolean isHigio = serviceType == SVC_HIGIO;
        // SDwan và HiGio: isLadderPrice luôn 0
        if (isSdwan || isHigio) isLadderPrice = 0;

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        long packTotal = packPrice * qty;
        String saleUsername = saleName.contains("@") ? saleName.split("@")[0] : saleName;

        // Parse productServices → tính totalMoneyProduct
        ArrayNode productServices = parseArray(productServicesJson);
        long totalMoneyProduct = 0;
        for (JsonNode ps : productServices)
            totalMoneyProduct += ps.path("unitPrice").asLong(0) * ps.path("quantity").asInt(1);

        // SDwan: pack đi vào productServiceList (type=2) → totalMoney=0, totalMoneyProduct=packTotal
        long smTotalMoney        = isSdwan ? 0 : packTotal;
        long smTotalMoneyProduct = isSdwan ? packTotal : totalMoneyProduct;

        // ── SM registration ──────────────────────────────────────────────────────
        ObjectNode smReg = MAPPER.createObjectNode();
        smReg.put("id", 0); smReg.put("objId", 0); smReg.put("taxId", taxId != null ? taxId : "");
        smReg.put("opportunityCode", opportunityId); smReg.putNull("contractCode");
        smReg.put("refCode", refCode); smReg.put("serviceGroup", serviceGroup); smReg.put("serviceType", serviceType);
        smReg.put("status", 0); smReg.put("attachFile", "[]"); smReg.put("attachFileMaterial", "[]");
        smReg.putNull("note"); smReg.put("initServiceCharge", 0); smReg.put("discount", 0); smReg.put("discountType", 2);
        smReg.put("totalMoney", smTotalMoney); smReg.put("discountProduct", 0); smReg.put("discountTypeProduct", 2);
        smReg.put("totalMoneyProduct", smTotalMoneyProduct); smReg.put("vat", vat); smReg.putNull("description");
        smReg.put("isTrialContract", 0); smReg.put("createUser", saleUsername); smReg.put("requestType", 1);

        // ── serviceInfor ─────────────────────────────────────────────────────────
        ObjectNode serviceInfor = MAPPER.createObjectNode();
        serviceInfor.put("id", 0);
        if (isSdwan) {
            serviceInfor.putNull("dataValue");
        } else {
            ObjectNode dataValue;
            if (!serviceInforJson.isBlank()) {
                try {
                    JsonNode parsed = MAPPER.readTree(serviceInforJson);
                    if (!parsed.isObject()) throw new GeneratorException("serviceInforJson phải là JSON object");
                    dataValue = (ObjectNode) parsed;
                } catch (GeneratorException ge) { throw ge; }
                catch (Exception e) { throw new GeneratorException("serviceInforJson không hợp lệ: " + e.getMessage(), e); }
            } else {
                dataValue = MAPPER.createObjectNode();
            }
            serviceInfor.set("dataValue", dataValue);
        }

        // ── dataDetails ──────────────────────────────────────────────────────────
        ArrayNode dataDetailsArr = MAPPER.createArrayNode();

        // Main pack entry: SDwan dùng type=2, các dịch vụ khác dùng type=1
        int mainType = isSdwan ? 2 : 1;
        ObjectNode dd = MAPPER.createObjectNode();
        dd.put("id", 0); dd.put("type", mainType); dd.put("packageServiceId", packId);
        dd.put("serviceGroup", serviceGroup); dd.put("serviceType", serviceType);
        dd.put("unitPrice", packPrice); dd.put("quantity", qty);
        if (isSdwan) dd.putNull("packageIdentifier"); else dd.put("packageIdentifier", packIdentifier);
        dd.putNull("description"); dd.putNull("note");
        // Địa chỉ: SDwan và HiGio điền đầy đủ; các dịch vụ khác để null/rỗng
        if (isSdwan || isHigio) {
            dd.put("provinceId", locationId); dd.put("districtId", districtId); dd.put("wardId", wardId);
            dd.put("address", address); dd.put("addressFull", addressFull);
            dd.put("provinceName", provinceName); dd.put("districtName", districtName); dd.put("wardName", wardName);
            dd.put("contactName", techName); dd.put("contactPhone", techPhone); dd.put("contactEmail", techEmail);
        } else {
            dd.putNull("provinceId"); dd.putNull("districtId"); dd.putNull("wardId");
            dd.put("address", ""); dd.put("addressFull", ""); dd.put("provinceName", ""); dd.put("districtName", ""); dd.put("wardName", "");
            dd.put("contactName", ""); dd.put("contactPhone", ""); dd.put("contactEmail", "");
        }
        dd.put("status", 0); dd.put("name", packName);
        dd.put("packageServiceDetail", isHigio ? vcpuSummary(p) : "");
        dd.put("licenseSize", licenseSize); dd.put("isLadderPrice", isLadderPrice); dd.put("isManualAmount", false);
        dd.put("monthUse", months); dd.put("intoMoney", packTotal); dd.put("monthUser", months);
        dd.put("isAddOn", isAddOn); dd.put("isTrial", 0); dd.put("prepaidMonth", prepaidMonth);

        ObjectNode mainWrapper = MAPPER.createObjectNode();
        mainWrapper.set("dataDetail", dd);
        // HiGio: serviceDetails resourceMap; các dịch vụ khác: mảng rỗng
        mainWrapper.set("serviceDetails", isHigio ? buildHigioServiceDetails(p) : MAPPER.createArrayNode());
        dataDetailsArr.add(mainWrapper);

        // type=2 productServices (HiGio add-ons; và các dịch vụ có productServicesJson)
        for (JsonNode ps : productServices) {
            int    psId    = ps.path("id").asInt(0);
            String psName  = ps.path("name").asText("");
            long   psPrice = ps.path("unitPrice").asLong(0);
            int    psQty   = ps.path("quantity").asInt(1);
            int    psMon   = ps.path("monthUse").asInt(months);
            if (psId == 0 || psPrice < 0) continue; // bỏ service giá âm — Cloud Partner không chấp nhận
            ObjectNode psdd = MAPPER.createObjectNode();
            psdd.put("id", 0); psdd.put("type", 2); psdd.put("packageServiceId", psId);
            psdd.put("serviceGroup", serviceGroup); psdd.put("serviceType", serviceType);
            psdd.put("unitPrice", psPrice); psdd.put("quantity", psQty); psdd.putNull("packageIdentifier");
            psdd.putNull("description"); psdd.putNull("note");
            psdd.put("provinceId", locationId); psdd.put("districtId", districtId); psdd.put("wardId", wardId);
            psdd.put("address", address); psdd.put("addressFull", addressFull);
            psdd.put("provinceName", provinceName); psdd.put("districtName", districtName); psdd.put("wardName", wardName);
            psdd.put("contactName", techName); psdd.put("contactPhone", techPhone); psdd.put("contactEmail", techEmail);
            psdd.put("status", 0); psdd.put("name", psName); psdd.put("packageServiceDetail", ps.path("packageDetail").asText(""));
            psdd.put("licenseSize", 0); psdd.put("isLadderPrice", 0); psdd.put("isManualAmount", false);
            psdd.put("monthUse", psMon); psdd.put("intoMoney", psPrice * psQty); psdd.put("monthUser", psMon);
            psdd.put("isAddOn", 0); psdd.put("isTrial", 0); psdd.put("prepaidMonth", 0);
            ObjectNode psw = MAPPER.createObjectNode();
            psw.set("dataDetail", psdd); psw.set("serviceDetails", MAPPER.createArrayNode());
            dataDetailsArr.add(psw);
        }

        ObjectNode smBody = MAPPER.createObjectNode();
        smBody.set("registration", smReg); smBody.set("serviceInfor", serviceInfor);
        smBody.set("materials", MAPPER.createArrayNode()); smBody.set("phoneAttaches", MAPPER.createArrayNode());
        smBody.set("dataDetails", dataDetailsArr);

        // ── POST SM /registrations ────────────────────────────────────────────────
        String smEndpoint = SM_SD_BASE + "/registrations";
        String smResult;
        trace(log, "POST " + smEndpoint + " svcGroup=" + serviceGroup + " svcType=" + serviceType + " refCode=" + refCode);
        JsonNode smResp = postJson(client, smEndpoint, smToken, toJson(smBody), log);
        smResult = smResp != null ? smResp.toString() : "{}";
        boolean smOk = smResp != null && smResp.path("success").asBoolean(false);
        if (smOk) {
            trace(log, "SM POST /registrations OK");
        } else {
            String smMsg = smResp != null ? smResp.path("error").path("message").asText("SM trả success=false") : "SM trả response rỗng";
            if (smMsg != null && (smMsg.contains("đã tồn tại") || smMsg.contains("already exist"))) {
                trace(log, "SM đã tồn tại refCode — bỏ qua insert, tiếp tục BMS");
                smResult = "sm-skip-already-exists: " + smMsg;
            } else {
                trace(log, "SM NOTOK: " + smMsg);
                throw new GeneratorException("SM POST /registrations thất bại. Lỗi: " + smMsg);
            }
        }

        // ── POST BMS /registration/{id} ──────────────────────────────────────────
        long contractValue = feeContract + monthlyFee;
        ObjectNode reg = MAPPER.createObjectNode();
        reg.put("typeDocContract", 1); reg.put("paymentMethod", 2); reg.put("location", locationId); reg.put("typeContract", 1);
        reg.putNull("eContractFlag"); reg.putNull("agencyContractFlag"); reg.putNull("onSiteWarranty"); reg.putNull("autoRenewContract"); reg.putNull("isDebt");
        reg.put("feeContract", feeContract); reg.put("monthlyFeeContract", monthlyFee); reg.put("contractValue", contractValue);
        reg.put("dateContractMonth", dateContractMonth); reg.put("paymentTerm", 1);
        reg.put("effectiveContractDate", effectiveDate + "T00:00:00"); reg.put("limitCreditDay", limitCreditDay);
        reg.putNull("notes"); reg.putNull("description"); reg.putNull("debtLimitDayCount"); reg.putNull("debtApprovalEmail");
        reg.putNull("debtUpdateDate"); reg.putNull("debtDateLimit"); reg.putNull("startContractDate"); reg.putNull("endContractDate");
        reg.put("contractValueCurrency", "VND"); reg.putNull("status"); reg.put("saleName", saleName);
        reg.putNull("contactName"); reg.putNull("contactEmail"); reg.putNull("contactPhone"); reg.putNull("billingAddress");
        reg.putNull("contactDeployName"); reg.putNull("contactDeployEmail"); reg.putNull("contactDeployPhone");
        reg.putNull("preSigner"); reg.putNull("ftiRepresentative"); reg.putNull("subContractTemp");
        reg.putNull("emailCusToReceiveContract"); reg.putNull("ftiLegal"); reg.putNull("techContact");
        reg.putNull("techEmail"); reg.putNull("techNumber"); reg.putNull("subContractNo");
        reg.put("serviceId", serviceId); reg.put("contractNo", "");
        reg.set("packServiceIds", MAPPER.createArrayNode());

        ObjectNode billing = MAPPER.createObjectNode();
        billing.put("contactName", billingName); billing.put("contactEmail", billingEmail); billing.put("contactPhone", billingPhone);
        billing.put("location", locationId); billing.putNull("locationName"); billing.put("district", districtId);
        billing.putNull("districtName"); billing.putNull("ward"); billing.putNull("wardName");
        billing.put("address", "22 Nguyễn Văn A"); billing.put("country", "vn");

        ObjectNode tech = MAPPER.createObjectNode();
        tech.put("name", techName); tech.put("email", techEmail); tech.put("phone", techPhone);

        String deployFull = addressFull.isBlank() ? address + ", Thành phố Hồ Chí Minh" : addressFull;
        ObjectNode deploy = MAPPER.createObjectNode();
        deploy.put("address", address); deploy.put("fullAddress", deployFull);
        deploy.put("location", locationId); deploy.put("district", districtId);
        deploy.put("contactName", saleName); deploy.put("contactEmail", billingEmail); deploy.put("contactPhone", billingPhone);
        deploy.put("serviceGroup", serviceGroup); deploy.put("serviceType", serviceType);
        deploy.putNull("refCodeIntegrated"); deploy.put("isAddressOfIntegrated", true); deploy.put("isSelected", true);

        ObjectNode member = MAPPER.createObjectNode();
        member.put("name", saleName); member.put("position", 1); member.put("contractRate", 100);

        ObjectNode bmsBody = MAPPER.createObjectNode();
        bmsBody.set("registration", reg);
        bmsBody.set("listBillingContact", MAPPER.createArrayNode().add(billing));
        bmsBody.set("listTechContact", MAPPER.createArrayNode().add(tech));
        bmsBody.set("listDeployAddress", MAPPER.createArrayNode().add(deploy));
        bmsBody.put("isUpdateTemp", false); bmsBody.put("appCodeInsert", "FTIBMS"); bmsBody.put("opportunityId", opportunityId);
        bmsBody.set("listEContractDocument", MAPPER.createArrayNode());
        bmsBody.set("listCooperationAgreementDocument", MAPPER.createArrayNode());
        bmsBody.set("listMember", MAPPER.createArrayNode().add(member));
        bmsBody.set("listServiceTypeOfPack", MAPPER.createArrayNode());

        String bmsUrl = bmsBase + "/registration/" + registrationId;
        trace(log, "POST " + bmsUrl);
        String bmsStatus = "Chờ BGĐ duyệt";
        try {
            postJson(client, bmsUrl, bmsToken, toJson(bmsBody), log);
        } catch (GeneratorException e) {
            String msg = e.getMessage() != null ? e.getMessage() : "";
            if (msg.contains("đang trong quy trình") || msg.contains("BUSINESS_ERROR")) {
                trace(log, "BMS skip: " + msg.substring(0, Math.min(120, msg.length())));
                bmsStatus = "Đã tồn tại (skip BMS) — tiếp tục BGĐ/CM";
            } else { throw e; }
        }

        return GenerationResult.builder(type())
                .put("refCode", refCode)
                .put("opportunityId", opportunityId)
                .put("registrationId", registrationId)
                .put("serviceGroup", serviceGroup)
                .put("serviceType", serviceType)
                .put("packId", packId)
                .put("packName", packName)
                .put("smResult", smResult)
                .put("status", bmsStatus)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    // ── HiGio serviceDetails (resourceMap) ───────────────────────────────────────

    private ArrayNode buildHigioServiceDetails(Map<String, Object> p) {
        int    vcpu          = (int) Params.optInt(p, "vcpu", 2);
        String cpuGhz        = Params.optString(p, "cpuGhz", "2.4");
        int    memoryGb      = (int) Params.optInt(p, "memoryGb", 4);
        String os            = Params.optString(p, "os", "Linux");
        int    ipQuantity    = (int) Params.optInt(p, "ipQuantity", 1);
        int    dataVolumeGb  = (int) Params.optInt(p, "dataVolumeGb", 50);
        String iopsRequest   = Params.optString(p, "iopsRequest", "500");
        String vmSnapshot    = Params.optString(p, "vmSnapshot", "0");
        String volumeSnapshot = Params.optString(p, "volumeSnapshot", "0");
        ArrayNode arr = MAPPER.createArrayNode();
        arr.add(sdItem(String.valueOf(vcpu), "Core", "hiGioVCPU"));
        arr.add(sdItem(cpuGhz, "GHz", "hiGioCPUGHz"));
        arr.add(sdItem(String.valueOf(memoryGb), "GB", "hiGioMemory"));
        arr.add(sdItemNoUnit(os, "higioOS"));
        arr.add(sdItemNoUnit(String.valueOf(ipQuantity), "hiGioIPQt"));
        arr.add(sdItem(String.valueOf(dataVolumeGb), "GB", "hiGioDataVolumn"));
        arr.add(sdItemNoUnit(iopsRequest, "hiGioIOPS"));
        arr.add(sdItem(vmSnapshot, "GB", "hiGioVMShapshot"));
        arr.add(sdItem(volumeSnapshot, "GB", "hiGioVolumnSnapshot"));
        return arr;
    }

    private String vcpuSummary(Map<String, Object> p) {
        return Params.optInt(p, "vcpu", 2) + " Core X " + Params.optString(p, "cpuGhz", "2.4")
             + " GHz X " + Params.optInt(p, "memoryGb", 4) + " GB";
    }

    private ObjectNode sdItem(String value, String unit, String key) {
        ObjectNode n = MAPPER.createObjectNode();
        n.put("id", 0); n.put("packageServiceId", 0); n.put("value", value); n.put("unit", unit); n.put("resourceMap", key);
        return n;
    }

    private ObjectNode sdItemNoUnit(String value, String key) {
        ObjectNode n = MAPPER.createObjectNode();
        n.put("id", 0); n.put("packageServiceId", 0); n.put("value", value); n.putNull("unit"); n.put("resourceMap", key);
        return n;
    }

    // ── Utilities ────────────────────────────────────────────────────────────────

    private ArrayNode parseArray(String json) {
        if (json == null || json.isBlank()) return MAPPER.createArrayNode();
        try {
            JsonNode n = MAPPER.readTree(json);
            return n.isArray() ? (ArrayNode) n : MAPPER.createArrayNode();
        } catch (Exception e) { return MAPPER.createArrayNode(); }
    }

    private JsonNode postJson(HttpClient client, String url, String token, String body, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        HttpResponse<String> resp;
        try { resp = client.send(req, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { throw new GeneratorException("Không kết nối được " + url, HttpStatus.BAD_GATEWAY, e); }
        int code = resp.statusCode();
        String rb = resp.body() != null ? resp.body() : "";
        trace(log, "-> HTTP " + code + " " + rb.substring(0, Math.min(300, rb.length())));
        JsonNode parsed;
        try { parsed = MAPPER.readTree(rb.isBlank() ? "null" : rb); } catch (Exception e) { parsed = null; }
        if (code / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(code);
            throw new GeneratorException("HTTP " + code + ": " + rb, st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }
        return parsed;
    }

    private String toJson(Object o) {
        try { return MAPPER.writeValueAsString(o); }
        catch (Exception e) { throw new GeneratorException("Serialize JSON lỗi", e); }
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
