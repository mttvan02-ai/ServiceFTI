package com.fpt.autodata.generator.impl.service.sm.higio;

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
 * Tạo YCTHD cho dịch vụ FPT HI GIO CLOUD (SM SD v2 + BMS v2).
 * Flow capture live 2026-12-03 CH00086839 Custom VM:
 *   1. POST /sm/v2/sd/api/registrations — tạo registration SM (serviceInfor + dataDetails).
 *      serviceDetails dùng resourceMap: hiGioVCPU, hiGioCPUGHz, hiGioMemory, higioOS,
 *      hiGioIPQt, hiGioDataVolumn, hiGioIOPS, hiGioVMShapshot, hiGioVolumnSnapshot.
 *      Sản phẩm dịch vụ = dataDetails[1+] với type=2.
 *   2. POST {bmsBase}/registration/{registrationId} — BMS v2 finalize.
 */
@Component
public class InsertSmHigioRegistrationGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 30;
    private static final int SERVICE_GROUP = 6000;
    private static final int SERVICE_TYPE  = 6007;

    private final AutodataProperties properties;
    public InsertSmHigioRegistrationGenerator(AutodataProperties properties) { this.properties = properties; }

    @Override public String type()        { return "sm.higio.insert-registration"; }
    @Override public String displayName() { return "Tạo YCTHD — FPT HI GIO CLOUD (SM SD v2 + BMS v2)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "POST /sm/v2/sd/api/registrations → POST {bmsBase}/registration/{id}. "
             + "serviceGroup=6000 serviceType=6007. Hỗ trợ Custom VM (serviceDetails) + Sản phẩm dịch vụ (type=2).";
    }
    @Override public String signature()   { return "POST {SM_SD_BASE}/registrations, POST {bmsBase}/registration/{registrationId}"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                // Auth
                ParamSpec.password("bmsToken").label("BMS Bearer token").required().hint("lấy qua generator auth.get-token-api"),
                ParamSpec.password("smToken").label("SM Bearer token").required().hint("lấy qua generator auth.get-sm-token-api"),

                // Opportunity / Registration
                ParamSpec.text("opportunityId").label("Mã cơ hội").required(),
                ParamSpec.number("registrationId").label("Registration ID").required().hint("số sau dấu _ trong RefCode"),
                ParamSpec.text("taxId").label("Mã số thuế KH").required(),
                ParamSpec.number("serviceId").label("Service ID (BMS)").required(),
                ParamSpec.text("saleName").label("Sale username (BMS)").required().placeholder("thitlh"),

                // Gói dịch vụ (Custom VM — type=1)
                ParamSpec.number("packId").label("ID gói dịch vụ (packId)").required().hint("2523 = Custom VM"),
                ParamSpec.text("packName").label("Tên gói dịch vụ").defaultValue("Custom VM"),
                ParamSpec.number("packPrice").label("Đơn giá gói (đ)").defaultValue(0),
                ParamSpec.number("qty").label("Số lượng gói").defaultValue(1),
                ParamSpec.number("months").label("Số tháng sử dụng").defaultValue(1),
                ParamSpec.number("vat").label("VAT (%)").defaultValue(10),

                // THÔNG SỐ DỊCH VỤ — serviceInfor.dataValue
                ParamSpec.text("initType").label("Loại khởi tạo (initType) *").defaultValue("1")
                        .hint("1=Tạo mới | 2=Mua thêm từ tenant có sẵn | 4=Chuyển từ Trial"),
                ParamSpec.text("userName").label("User Name *").defaultValue("qcuser"),
                ParamSpec.text("accountName").label("Account name").defaultValue("")
                        .hint("Để trống khi Tạo mới; nhập org ID khi Mua thêm/Chuyển Trial"),

                // Chi tiết gói dịch vụ — serviceDetails (Custom VM specs)
                ParamSpec.number("vcpu").label("VCPU [Core] *").defaultValue(2),
                ParamSpec.text("cpuGhz").label("CPU [GHz] *").defaultValue("2.1"),
                ParamSpec.number("memoryGb").label("Memory [GB] *").defaultValue(4),
                ParamSpec.text("os").label("OS").defaultValue(""),
                ParamSpec.number("ipQuantity").label("IP quantity *").defaultValue(1),
                ParamSpec.number("dataVolumeGb").label("Data Volume [GB] *").defaultValue(100),
                ParamSpec.text("iopsRequest").label("IOPS request").defaultValue(""),
                ParamSpec.text("vmSnapshot").label("VM Snapshot [GB]").defaultValue(""),
                ParamSpec.text("volumeSnapshot").label("Volume Snapshot [GB]").defaultValue(""),

                // Liên hệ / Địa chỉ triển khai (per-package)
                ParamSpec.text("contactName").label("Tên liên hệ triển khai").defaultValue("qc"),
                ParamSpec.text("contactPhone").label("SĐT liên hệ triển khai").defaultValue("0345677895"),
                ParamSpec.text("contactEmail").label("Email liên hệ triển khai").defaultValue("qc@fpt.com"),
                ParamSpec.number("locationId").label("Tỉnh/Thành (provinceId)").defaultValue(8),
                ParamSpec.number("districtId").label("District ID").defaultValue(1000009697),
                ParamSpec.number("wardId").label("Ward ID").defaultValue(1000009697),
                ParamSpec.text("address").label("Địa chỉ chi tiết").defaultValue("22"),
                ParamSpec.text("addressFull").label("Địa chỉ đầy đủ").defaultValue("22, Thành phố Hồ Chí Minh"),

                // Sản phẩm dịch vụ (type=2 items) — JSON array
                ParamSpec.text("productServicesJson").label("Sản phẩm dịch vụ (JSON array)").defaultValue("")
                        .hint("[{\"id\":126,\"name\":\"S3 Storage\",\"unitPrice\":10000,\"quantity\":1,\"monthUse\":1,\"packageDetail\":\"1 - cái\"}]"),

                // BMS contact
                ParamSpec.text("billingName").label("Tên liên hệ thanh toán").defaultValue("qc"),
                ParamSpec.text("billingEmail").label("Email thanh toán").defaultValue("qc@fpt.com"),
                ParamSpec.text("billingPhone").label("SĐT thanh toán").defaultValue("0345844589"),
                ParamSpec.text("techName").label("Tên liên hệ kỹ thuật").defaultValue("qc"),
                ParamSpec.text("techEmail").label("Email kỹ thuật").defaultValue("qc@fpt.com"),
                ParamSpec.text("techPhone").label("SĐT kỹ thuật").defaultValue("0345855458"),

                // Tài chính HĐ
                ParamSpec.number("feeContract").label("Cước trả một lần (VNĐ)").defaultValue(0),
                ParamSpec.number("monthlyFeeContract").label("Cước tháng (VNĐ)").defaultValue(0),
                ParamSpec.number("dateContractMonth").label("Số tháng sử dụng HĐ").defaultValue(1),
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
        String saleName  = Params.requireString(p, "saleName");
        String refCode   = opportunityId + "_" + registrationId;

        int    packId    = (int) Params.optInt(p, "packId", 0);
        if (packId == 0) throw new GeneratorException("packId là bắt buộc");
        String packName  = Params.optString(p, "packName", "Custom VM");
        long   packPrice = Params.optInt(p, "packPrice", 0);
        int    qty       = (int) Params.optInt(p, "qty", 1);
        int    months    = (int) Params.optInt(p, "months", 1);
        int    vat       = (int) Params.optInt(p, "vat", 10);

        String initType    = Params.optString(p, "initType", "1");
        String userName    = Params.optString(p, "userName", "qcuser");
        String accountName = Params.optString(p, "accountName", "");

        // VM specs
        int    vcpu          = (int) Params.optInt(p, "vcpu", 2);
        String cpuGhz        = Params.optString(p, "cpuGhz", "2.1");
        int    memoryGb      = (int) Params.optInt(p, "memoryGb", 4);
        String os            = Params.optString(p, "os", "");
        int    ipQuantity    = (int) Params.optInt(p, "ipQuantity", 1);
        int    dataVolumeGb  = (int) Params.optInt(p, "dataVolumeGb", 100);
        String iopsRequest   = Params.optString(p, "iopsRequest", "");
        String vmSnapshot    = Params.optString(p, "vmSnapshot", "");
        String volumeSnapshot = Params.optString(p, "volumeSnapshot", "");

        // Contact / address
        String contactName = Params.optString(p, "contactName", "qc");
        String contactPhone = Params.optString(p, "contactPhone", "0345677895");
        String contactEmail = Params.optString(p, "contactEmail", "qc@fpt.com");
        int    locationId  = (int) Params.optInt(p, "locationId", 8);
        long   districtId  = Params.optInt(p, "districtId", 1000009697);
        long   wardId      = Params.optInt(p, "wardId", 1000009697);
        String address     = Params.optString(p, "address", "22");
        String addressFull = Params.optString(p, "addressFull", address + ", Thành phố Hồ Chí Minh");

        String productServicesJson = Params.optString(p, "productServicesJson", "");

        String billingName  = Params.optString(p, "billingName", "qc");
        String billingEmail = Params.optString(p, "billingEmail", contactEmail);
        String billingPhone = Params.optString(p, "billingPhone", "0345844589");
        String techName     = Params.optString(p, "techName", "qc");
        String techEmail    = Params.optString(p, "techEmail", "qc@fpt.com");
        String techPhone    = Params.optString(p, "techPhone", "0345855458");

        long   feeContract       = Params.optInt(p, "feeContract", 0);
        long   monthlyFee        = Params.optInt(p, "monthlyFeeContract", 0);
        int    dateContractMonth = (int) Params.optInt(p, "dateContractMonth", 1);
        int    limitCreditDay    = (int) Params.optInt(p, "limitCreditDay", 30);
        String effectiveDate     = Params.optString(p, "effectiveDate", LocalDate.now().minusDays(1).toString());

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        String saleUsername = saleName.contains("@") ? saleName.split("@")[0] : saleName;
        long packTotalMoney = packPrice * qty;

        // ── Build serviceDetails for Custom VM ───────────────────────────────────
        // resourceMap keys captured from live API 2026-12-03
        ArrayNode serviceDetailsArr = MAPPER.createArrayNode();
        serviceDetailsArr.add(sdItem(String.valueOf(vcpu), "Core", "hiGioVCPU"));
        serviceDetailsArr.add(sdItem(cpuGhz, "GHz", "hiGioCPUGHz"));
        serviceDetailsArr.add(sdItem(String.valueOf(memoryGb), "GB", "hiGioMemory"));
        serviceDetailsArr.add(sdItemNullUnit(os, "higioOS"));
        serviceDetailsArr.add(sdItemNullUnit(String.valueOf(ipQuantity), "hiGioIPQt"));
        serviceDetailsArr.add(sdItem(String.valueOf(dataVolumeGb), "GB", "hiGioDataVolumn"));
        serviceDetailsArr.add(sdItemNullUnit(iopsRequest, "hiGioIOPS"));
        serviceDetailsArr.add(sdItem(vmSnapshot, "GB", "hiGioVMShapshot"));
        serviceDetailsArr.add(sdItem(volumeSnapshot, "GB", "hiGioVolumnSnapshot"));

        String packageServiceDetail = vcpu + " Core X " + cpuGhz + " GHz X " + memoryGb + " GB";

        // ── Build product services (Sản phẩm dịch vụ, type=2) ────────────────────
        ArrayNode productServices = parseProductServices(productServicesJson);
        long totalMoneyProduct = 0;
        ArrayNode dataDetailsArr = MAPPER.createArrayNode();

        // Package (Gói dịch vụ, type=1)
        ObjectNode mainDataDetail = buildDataDetail(1, packId, packName, packPrice, qty, months,
                packageServiceDetail, 0, packTotalMoney,
                locationId, districtId, wardId, address, addressFull,
                contactName, contactPhone, contactEmail);
        ObjectNode mainWrapper = MAPPER.createObjectNode();
        mainWrapper.set("dataDetail", mainDataDetail);
        mainWrapper.set("serviceDetails", serviceDetailsArr);
        dataDetailsArr.add(mainWrapper);

        // Product services (Sản phẩm dịch vụ, type=2)
        for (JsonNode ps : productServices) {
            int    psId     = ps.path("id").asInt(0);
            String psName   = ps.path("name").asText("");
            long   psPrice  = ps.path("unitPrice").asLong(0);
            int    psQty    = ps.path("quantity").asInt(1);
            int    psMon    = ps.path("monthUse").asInt(1);
            String psDet    = ps.path("packageDetail").asText("");

            if (psId == 0) continue;
            long psTotal = psPrice * psQty;
            totalMoneyProduct += psTotal;

            ObjectNode psDataDetail = buildDataDetail(2, psId, psName, psPrice, psQty, psMon,
                    psDet, 0, psTotal,
                    locationId, districtId, wardId, address, addressFull,
                    contactName, contactPhone, contactEmail);
            ObjectNode psWrapper = MAPPER.createObjectNode();
            psWrapper.set("dataDetail", psDataDetail);
            psWrapper.set("serviceDetails", MAPPER.createArrayNode());
            dataDetailsArr.add(psWrapper);
        }

        // ── SM registration object ────────────────────────────────────────────────
        ObjectNode smReg = MAPPER.createObjectNode();
        smReg.put("id", 0);
        smReg.put("objId", 0);
        smReg.put("taxId", taxId != null ? taxId : "");
        smReg.put("opportunityCode", opportunityId);
        smReg.putNull("contractCode");
        smReg.put("refCode", refCode);
        smReg.put("serviceGroup", SERVICE_GROUP);
        smReg.put("serviceType", SERVICE_TYPE);
        smReg.put("status", 0);
        smReg.put("attachFile", "[]");
        smReg.put("attachFileMaterial", "[]");
        smReg.putNull("note");
        smReg.put("initServiceCharge", 0);
        smReg.put("discount", 0);
        smReg.put("discountType", 2);
        smReg.put("totalMoney", packTotalMoney);
        smReg.put("discountProduct", 0);
        smReg.put("discountTypeProduct", 2);
        smReg.put("totalMoneyProduct", totalMoneyProduct);
        smReg.put("vat", vat);
        smReg.putNull("description");
        smReg.put("isTrialContract", 0);
        smReg.put("createUser", saleUsername);
        smReg.put("requestType", 1);

        // serviceInfor.dataValue — initType (không phải tenantId)
        ObjectNode dataValue = MAPPER.createObjectNode();
        dataValue.put("initType", initType);
        dataValue.put("userName", userName);
        dataValue.put("accountName", accountName);
        ObjectNode serviceInfor = MAPPER.createObjectNode();
        serviceInfor.put("id", 0);
        serviceInfor.set("dataValue", dataValue);

        ObjectNode smBody = MAPPER.createObjectNode();
        smBody.set("registration", smReg);
        smBody.set("serviceInfor", serviceInfor);
        smBody.set("materials", MAPPER.createArrayNode());
        smBody.set("phoneAttaches", MAPPER.createArrayNode());
        smBody.set("dataDetails", dataDetailsArr);

        String smUrl = SM_SD_BASE + "/registrations";
        String smResult;
        trace(log, "POST " + smUrl + " svcGroup=6000 svcType=6007 refCode=" + refCode
                + " packId=" + packId + " initType=" + initType + " spdvCount=" + productServices.size());
        JsonNode smResp = postJson(client, smUrl, smToken, toJson(smBody), log);
        smResult = smResp != null ? smResp.toString() : "{}";
        boolean smOk = smResp != null && smResp.path("success").asBoolean(false);
        if (smOk) {
            trace(log, "SM SD POST OK");
        } else {
            String smMsg = smResp != null ? smResp.path("error").path("message").asText("SM trả success=false") : "SM trả response rỗng";
            if (smMsg != null && (smMsg.contains("đã tồn tại") || smMsg.contains("already exist"))) {

                trace(log, "SM đã tồn tại refCode — bỏ qua insert, tiếp tục bước BMS: " + smMsg);

                smResult = "sm-skip-already-exists: " + smMsg;

            } else {

                trace(log, "SM SD NOTOK: " + smMsg);

                throw new GeneratorException("SM POST /registrations thất bại — dataDetails sẽ không được lưu. Lỗi: " + smMsg);

            }
        }

        // ── BMS v2 — POST /registration/{registrationId} ─────────────────────────
        long contractValue = feeContract + monthlyFee;
        ObjectNode reg = MAPPER.createObjectNode();
        reg.put("typeDocContract", 1); reg.put("paymentMethod", 2);
        reg.put("location", locationId); reg.put("typeContract", 1);
        reg.putNull("eContractFlag"); reg.putNull("agencyContractFlag");
        reg.putNull("onSiteWarranty"); reg.putNull("autoRenewContract"); reg.putNull("isDebt");
        reg.put("feeContract", feeContract); reg.put("monthlyFeeContract", monthlyFee);
        reg.put("contractValue", contractValue); reg.put("dateContractMonth", dateContractMonth);
        reg.put("paymentTerm", 1);
        reg.put("effectiveContractDate", effectiveDate + "T00:00:00");
        reg.put("limitCreditDay", limitCreditDay);
        reg.putNull("notes"); reg.putNull("description");
        reg.putNull("debtLimitDayCount"); reg.putNull("debtApprovalEmail");
        reg.putNull("debtUpdateDate"); reg.putNull("debtDateLimit");
        reg.putNull("startContractDate"); reg.putNull("endContractDate");
        reg.put("contractValueCurrency", "VND"); reg.putNull("status");
        reg.put("saleName", saleName);
        reg.putNull("contactName"); reg.putNull("contactEmail"); reg.putNull("contactPhone");
        reg.putNull("billingAddress"); reg.putNull("contactDeployName");
        reg.putNull("contactDeployEmail"); reg.putNull("contactDeployPhone");
        reg.putNull("preSigner"); reg.putNull("ftiRepresentative"); reg.putNull("subContractTemp");
        reg.putNull("emailCusToReceiveContract"); reg.putNull("ftiLegal");
        reg.putNull("techContact"); reg.putNull("techEmail"); reg.putNull("techNumber");
        reg.putNull("subContractNo"); reg.put("serviceId", serviceId);
        reg.put("contractNo", ""); reg.set("packServiceIds", MAPPER.createArrayNode());

        ObjectNode billing = MAPPER.createObjectNode();
        billing.put("contactName", billingName); billing.put("contactEmail", billingEmail);
        billing.put("contactPhone", billingPhone); billing.put("location", locationId);
        billing.putNull("locationName"); billing.put("district", districtId);
        billing.putNull("districtName"); billing.putNull("ward"); billing.putNull("wardName");
        billing.put("address", "22 Nguyễn Văn A"); billing.put("country", "vn");

        ObjectNode tech = MAPPER.createObjectNode();
        tech.put("name", techName); tech.put("email", techEmail); tech.put("phone", techPhone);

        ObjectNode deploy = MAPPER.createObjectNode();
        deploy.put("address", address); deploy.put("fullAddress", addressFull);
        deploy.put("location", locationId); deploy.put("district", districtId);
        deploy.put("contactName", saleName); deploy.put("contactEmail", billingEmail);
        deploy.put("contactPhone", billingPhone);
        deploy.put("serviceGroup", SERVICE_GROUP); deploy.put("serviceType", SERVICE_TYPE);
        deploy.putNull("refCodeIntegrated");
        deploy.put("isAddressOfIntegrated", true); deploy.put("isSelected", true);

        ObjectNode member = MAPPER.createObjectNode();
        member.put("name", saleName); member.put("position", 1); member.put("contractRate", 100);

        ObjectNode bmsBody = MAPPER.createObjectNode();
        bmsBody.set("registration", reg);
        bmsBody.set("listBillingContact", MAPPER.createArrayNode().add(billing));
        bmsBody.set("listTechContact", MAPPER.createArrayNode().add(tech));
        bmsBody.set("listDeployAddress", MAPPER.createArrayNode().add(deploy));
        bmsBody.put("isUpdateTemp", false); bmsBody.put("appCodeInsert", "FTIBMS");
        bmsBody.put("opportunityId", opportunityId);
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
                bmsStatus = "Đã tồn tại (skip BMS)";
            } else { throw e; }
        }

        return GenerationResult.builder(type())
                .put("refCode", refCode).put("opportunityId", opportunityId)
                .put("registrationId", registrationId).put("packName", packName)
                .put("initType", initType).put("totalMoneyProduct", totalMoneyProduct)
                .put("smResult", smResult).put("status", bmsStatus)
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    // ── Helpers ──────────────────────────────────────────────────────────────────

    private ObjectNode buildDataDetail(int type, int packageServiceId, String name,
            long unitPrice, int quantity, int monthUse, String packageServiceDetail,
            int licenseSize, long intoMoney,
            int provinceId, long districtId, long wardId, String address, String addressFull,
            String contactName, String contactPhone, String contactEmail) {
        ObjectNode d = MAPPER.createObjectNode();
        d.put("id", 0);
        d.put("type", type);
        d.put("packageServiceId", packageServiceId);
        d.put("serviceGroup", SERVICE_GROUP);
        d.put("serviceType", SERVICE_TYPE);
        d.put("unitPrice", unitPrice);
        d.put("quantity", quantity);
        if (type == 1) d.put("packageIdentifier", "1"); else d.putNull("packageIdentifier");
        d.putNull("description"); d.putNull("note");
        d.put("provinceId", provinceId);
        d.put("districtId", districtId);
        d.put("wardId", wardId);
        d.put("address", address);
        d.put("addressFull", addressFull);
        d.put("provinceName", ""); d.put("districtName", ""); d.put("wardName", "");
        d.put("contactName", contactName);
        d.put("contactPhone", contactPhone);
        d.put("contactEmail", contactEmail);
        d.put("status", 0);
        d.put("name", name);
        d.put("packageServiceDetail", packageServiceDetail);
        d.put("licenseSize", licenseSize);
        d.put("isLadderPrice", 0);
        d.put("isManualAmount", false);
        d.put("monthUse", monthUse);
        d.put("intoMoney", intoMoney);
        d.put("monthUser", monthUse);
        d.put("isAddOn", 0);
        d.put("isTrial", 0);
        d.put("prepaidMonth", 0);
        return d;
    }

    /** serviceDetail item {id,value,unit,resourceMap} — unit có giá trị */
    private ObjectNode sdItem(String value, String unit, String resourceMap) {
        ObjectNode n = MAPPER.createObjectNode();
        n.put("id", 0);
        n.put("value", value != null ? value : "");
        n.put("unit", unit);
        n.put("resourceMap", resourceMap);
        return n;
    }

    /** serviceDetail item khi unit = null */
    private ObjectNode sdItemNullUnit(String value, String resourceMap) {
        ObjectNode n = MAPPER.createObjectNode();
        n.put("id", 0);
        n.put("value", value != null ? value : "");
        n.putNull("unit");
        n.put("resourceMap", resourceMap);
        return n;
    }

    private ArrayNode parseProductServices(String json) {
        ArrayNode empty = MAPPER.createArrayNode();
        if (json == null || json.isBlank()) return empty;
        try {
            JsonNode parsed = MAPPER.readTree(json);
            if (parsed.isArray()) return (ArrayNode) parsed;
            return empty;
        } catch (Exception e) { return empty; }
    }

    private JsonNode postJson(HttpClient client, String url, String bearerToken, String body, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + bearerToken)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        HttpResponse<String> response;
        try { response = client.send(req, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { trace(log, "network error: " + e.getMessage()); throw new GeneratorException("Không kết nối được " + url, HttpStatus.BAD_GATEWAY, e); }
        int sc = response.statusCode();
        trace(log, "-> HTTP " + sc + " body=" + response.body().substring(0, Math.min(300, response.body().length())));
        JsonNode parsed = parseQuietly(response.body());
        if (sc / 100 != 2) { HttpStatus st = HttpStatus.resolve(sc); throw new GeneratorException("API trả HTTP " + sc + ": " + response.body(), st != null ? st : HttpStatus.BAD_GATEWAY, null); }
        return parsed;
    }

    private String toJson(Object o) { try { return MAPPER.writeValueAsString(o); } catch (Exception e) { throw new GeneratorException("Serialize JSON lỗi", e); } }
    private JsonNode parseQuietly(String s) { if (s == null || s.isBlank()) return null; try { return MAPPER.readTree(s); } catch (Exception e) { return null; } }
    private void trace(List<String> log, String line) { log.add("[" + LocalDateTime.now().format(TS) + "] " + line); }
}
