package com.fpt.autodata.generator.impl.service.sm.azure;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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

@Component
public class InsertSmAzureRegistrationGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 30;
    private static final int SERVICE_GROUP = 2000;
    private static final int SERVICE_TYPE  = 2002;

    private final AutodataProperties properties;

    public InsertSmAzureRegistrationGenerator(AutodataProperties properties) {
        this.properties = properties;
    }

    @Override public String type()        { return "sm.azure.insert-registration"; }
    @Override public String displayName() { return "Tạo YCHD — Azure (SM SD v2 + BMS v2)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "POST /sm/v2/sd/api/registrations (SM SD) → POST {bmsBase}/registration/{id} (BMS v2). serviceGroup=2000 serviceType=2002 (Azure).";
    }
    @Override public String signature() {
        return "POST {SM_SD_BASE}/registrations, POST {bmsBase}/registration/{registrationId}";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("bmsToken").label("BMS Bearer token").required().hint("lấy qua generator auth.get-token-api"),
                ParamSpec.password("smToken").label("SM Bearer token").required().hint("lấy qua generator auth.get-sm-token-api"),
                ParamSpec.text("opportunityId").label("Mã cơ hội").required().placeholder("CH00086772"),
                ParamSpec.number("registrationId").label("Registration ID").required().hint("số sau dấu _ trong RefCode"),
                ParamSpec.text("taxId").label("Mã số thuế KH").required().placeholder("1737263636"),
                ParamSpec.number("serviceId").label("Service ID (BMS)").required().hint("GET /registration/{id}.data.serviceId"),
                ParamSpec.text("saleName").label("Sale username (BMS)").required().placeholder("thitlh"),
                ParamSpec.number("packId").label("ID gói dịch vụ (packId)").required(),
                ParamSpec.text("packName").label("Tên gói dịch vụ").required().placeholder("Azure plan"),
                ParamSpec.number("packPrice").label("Đơn giá gói (đ)").defaultValue(0),
                ParamSpec.number("qty").label("Số lượng gói").defaultValue(1),
                ParamSpec.number("months").label("Số tháng sử dụng").defaultValue(1),
                ParamSpec.number("vat").label("VAT (%)").defaultValue(10),
                ParamSpec.number("isAddOn").label("Gói add-on? (0/1)").defaultValue(0),
                ParamSpec.number("licenseSize").label("License size").defaultValue(1),
                ParamSpec.text("accessLink").label("Access link").defaultValue("portal.office.com"),
                ParamSpec.text("userName").label("User name").defaultValue(""),
                ParamSpec.text("domain").label("Domain").defaultValue("qc-stag"),
                ParamSpec.password("password").label("Password").defaultValue(""),
                ParamSpec.text("customerID").label("Customer ID").defaultValue(""),
                ParamSpec.number("locationId").label("Tỉnh/Thành (locationId)").defaultValue(8),
                ParamSpec.text("billingName").label("Tên liên hệ thanh toán").defaultValue("qc"),
                ParamSpec.text("billingEmail").label("Email thanh toán").required().placeholder("vanmtt3@fpt.com"),
                ParamSpec.text("billingPhone").label("SĐT thanh toán").defaultValue("0345844589"),
                ParamSpec.number("districtId").label("District ID").defaultValue(1000009712),
                ParamSpec.text("techName").label("Tên liên hệ kỹ thuật").defaultValue("qc"),
                ParamSpec.text("techEmail").label("Email kỹ thuật").required().placeholder("vanmtt3@fpt.com"),
                ParamSpec.text("techPhone").label("SĐT kỹ thuật").defaultValue("0345855458"),
                ParamSpec.number("feeContract").label("Cước trả một lần (VNĐ)").defaultValue(0),
                ParamSpec.number("monthlyFeeContract").label("Cước tháng (VNĐ)").defaultValue(0),
                ParamSpec.number("dateContractMonth").label("Số tháng sử dụng HĐ").defaultValue(1),
                ParamSpec.number("limitCreditDay").label("Hạn mức công nợ (ngày)").defaultValue(30),
                ParamSpec.text("productServicesJson").label("Sản phẩm dịch vụ (JSON)").defaultValue("").hint("Array từ sm.sd.get-services"),
                ParamSpec.text("effectiveDate").label("Ngày hiệu lực HĐ (yyyy-MM-dd)").defaultValue(LocalDate.now().minusDays(1).toString())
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
        String packName    = Params.requireString(p, "packName");
        String packIdentifier = Params.optString(p, "packIdentifier", "1");
        long   packPrice   = Params.optInt(p, "packPrice", 0);
        int    qty         = (int) Params.optInt(p, "qty", 1);
        int    months      = (int) Params.optInt(p, "months", 1);
        int    vat         = (int) Params.optInt(p, "vat", 10);
        int    isAddOn     = (int) Params.optInt(p, "isAddOn", 0);
        int    licenseSize = (int) Params.optInt(p, "licenseSize", 1);
        String accessLink  = Params.optString(p, "accessLink", "portal.office.com");
        String userName    = Params.optString(p, "userName", "");
        String domain      = Params.optString(p, "domain", "qc-stag");
        String password    = Params.optString(p, "password", "");
        String customerID  = Params.optString(p, "customerID", "");
        int    locationId   = (int) Params.optInt(p, "locationId", 8);
        String billingName  = Params.optString(p, "billingName", "qc");
        String billingEmail = Params.requireString(p, "billingEmail");
        String billingPhone = Params.optString(p, "billingPhone", "0345844589");
        long   districtId   = Params.optInt(p, "districtId", 1000009712);
        String techName     = Params.optString(p, "techName", "qc");
        String techEmail    = Params.requireString(p, "techEmail");
        String techPhone    = Params.optString(p, "techPhone", "0345855458");
        long   feeContract       = Params.optInt(p, "feeContract", 0);
        long   monthlyFee        = Params.optInt(p, "monthlyFeeContract", 0);
        int    dateContractMonth = (int) Params.optInt(p, "dateContractMonth", 1);
        int    limitCreditDay    = (int) Params.optInt(p, "limitCreditDay", 30);
        String effectiveDate     = Params.optString(p, "effectiveDate", LocalDate.now().minusDays(1).toString());
        String productServicesJson  = Params.optString(p, "productServicesJson", "");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();
        long totalMoney = packPrice * qty;
        String saleUsername = saleName.contains("@") ? saleName.split("@")[0] : saleName;

        ObjectNode smRegistration = buildRegistration(taxId, opportunityId, refCode, totalMoney, vat, saleUsername);
        ObjectNode dataValue = MAPPER.createObjectNode();
        dataValue.put("accessLink", accessLink);
        dataValue.put("userName", userName);
        dataValue.put("domain", domain);
        dataValue.put("password", password);
        dataValue.put("customerID", customerID);
        ObjectNode serviceInfor = MAPPER.createObjectNode();
        serviceInfor.put("id", 0);
        serviceInfor.set("dataValue", dataValue);

        ObjectNode smBody = buildSmBody(smRegistration, serviceInfor, packId, packName, packPrice, qty, months, totalMoney, isAddOn, licenseSize, packIdentifier);
        String smEndpointUsed = SM_SD_BASE + "/registrations";
        String smResult = callSm(client, smEndpointUsed, smToken, smBody, log, refCode, packId);

        String bmsStatus = callBms(client, bmsBase, bmsToken, registrationId, opportunityId, saleName, saleUsername,
                serviceId, locationId, districtId, billingName, billingEmail, billingPhone,
                techName, techEmail, techPhone, feeContract, monthlyFee, dateContractMonth,
                limitCreditDay, effectiveDate, log);

        return GenerationResult.builder(type())
                .put("refCode", refCode).put("opportunityId", opportunityId)
                .put("registrationId", registrationId).put("packName", packName)
                .put("smEndpointUsed", smEndpointUsed).put("smResult", smResult).put("status", bmsStatus)
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    private ObjectNode buildRegistration(String taxId, String opportunityId, String refCode, long totalMoney, int vat, String saleUsername) {
        ObjectNode r = MAPPER.createObjectNode();
        r.put("id", 0); r.put("objId", 0);
        r.put("taxId", taxId != null ? taxId : "");
        r.put("opportunityCode", opportunityId); r.putNull("contractCode");
        r.put("refCode", refCode); r.put("serviceGroup", SERVICE_GROUP); r.put("serviceType", SERVICE_TYPE);
        r.put("status", 0); r.put("attachFile", "[]"); r.put("attachFileMaterial", "[]");
        r.putNull("note"); r.put("initServiceCharge", 0); r.put("discount", 0); r.put("discountType", 2);
        r.put("totalMoney", totalMoney); r.put("discountProduct", 0); r.put("discountTypeProduct", 2);
        r.put("totalMoneyProduct", 0); r.put("vat", vat); r.putNull("description");
        r.put("isTrialContract", 0); r.put("createUser", saleUsername); r.put("requestType", 1);
        return r;
    }

    private ObjectNode buildSmBody(ObjectNode smRegistration, ObjectNode serviceInfor, int packId, String packName,
            long packPrice, int qty, int months, long totalMoney, int isAddOn, int licenseSize, String packIdentifier) {
        ObjectNode d = MAPPER.createObjectNode();
        d.put("id", 0); d.put("type", 1); d.put("packageServiceId", packId);
        d.put("serviceGroup", SERVICE_GROUP); d.put("serviceType", SERVICE_TYPE);
        d.put("unitPrice", packPrice); d.put("quantity", qty); d.put("packageIdentifier", packIdentifier);
        d.putNull("description"); d.putNull("note");
        d.putNull("provinceId"); d.putNull("districtId"); d.putNull("wardId");
        d.put("address", ""); d.put("addressFull", ""); d.put("provinceName", "");
        d.put("districtName", ""); d.put("wardName", "");
        d.put("contactName", ""); d.put("contactPhone", ""); d.put("contactEmail", "");
        d.put("status", 0); d.put("name", packName); d.put("packageServiceDetail", "");
        d.put("licenseSize", licenseSize); d.put("isLadderPrice", 1); d.put("isManualAmount", false);
        d.put("monthUse", months); d.put("intoMoney", totalMoney); d.put("monthUser", months);
        d.put("isAddOn", isAddOn); d.put("isTrial", 0); d.put("prepaidMonth", 0);
        ObjectNode wrapper = MAPPER.createObjectNode();
        wrapper.set("dataDetail", d); wrapper.set("serviceDetails", MAPPER.createArrayNode());
        ObjectNode body = MAPPER.createObjectNode();
        body.set("registration", smRegistration); body.set("serviceInfor", serviceInfor);
        body.set("materials", MAPPER.createArrayNode()); body.set("phoneAttaches", MAPPER.createArrayNode());
        body.set("dataDetails", MAPPER.createArrayNode().add(wrapper));
        return body;
    }

    private String callSm(HttpClient client, String url, String smToken, ObjectNode smBody, List<String> log, String refCode, int packId) {
        trace(log, "POST " + url + " serviceGroup=" + SERVICE_GROUP + " serviceType=" + SERVICE_TYPE + " refCode=" + refCode + " packId=" + packId);
        JsonNode resp = postJson(client, url, smToken, toJson(smBody), log);
        String result = resp != null ? resp.toString() : "{}";
        boolean ok = resp != null && resp.path("success").asBoolean(false);
        if (ok) {
            trace(log, "SM SD POST OK");
        } else {
            String smMsg = resp != null ? resp.path("error").path("message").asText("SM trả success=false") : "SM trả response rỗng";
            if (smMsg != null && (smMsg.contains("đã tồn tại") || smMsg.contains("already exist"))) {
                trace(log, "SM đã tồn tại refCode — bỏ qua insert, tiếp tục bước BMS: " + smMsg);
                result = "sm-skip-already-exists: " + smMsg;
            } else {
                trace(log, "SM SD NOTOK: " + smMsg);
                throw new GeneratorException("SM POST /registrations thất bại — dataDetails sẽ không được lưu. Lỗi: " + smMsg);
            }
        }
        return result;
    }

    private String callBms(HttpClient client, String bmsBase, String bmsToken, int registrationId, String opportunityId,
            String saleName, String saleUsername, int serviceId, int locationId, long districtId,
            String billingName, String billingEmail, String billingPhone,
            String techName, String techEmail, String techPhone,
            long feeContract, long monthlyFee, int dateContractMonth, int limitCreditDay,
            String effectiveDate, List<String> log) {
        long contractValue = feeContract + monthlyFee;
        ObjectNode registration = MAPPER.createObjectNode();
        registration.put("typeDocContract", 1); registration.put("paymentMethod", 2);
        registration.put("location", locationId); registration.put("typeContract", 1);
        registration.putNull("eContractFlag"); registration.putNull("agencyContractFlag");
        registration.putNull("onSiteWarranty"); registration.putNull("autoRenewContract"); registration.putNull("isDebt");
        registration.put("feeContract", feeContract); registration.put("monthlyFeeContract", monthlyFee);
        registration.put("contractValue", contractValue); registration.put("dateContractMonth", dateContractMonth);
        registration.put("paymentTerm", 1); registration.put("effectiveContractDate", effectiveDate + "T00:00:00");
        registration.put("limitCreditDay", limitCreditDay);
        registration.putNull("notes"); registration.putNull("description"); registration.putNull("debtLimitDayCount");
        registration.putNull("debtApprovalEmail"); registration.putNull("debtUpdateDate"); registration.putNull("debtDateLimit");
        registration.putNull("startContractDate"); registration.putNull("endContractDate");
        registration.put("contractValueCurrency", "VND"); registration.putNull("status");
        registration.put("saleName", saleName);
        registration.putNull("contactName"); registration.putNull("contactEmail"); registration.putNull("contactPhone");
        registration.putNull("billingAddress"); registration.putNull("contactDeployName");
        registration.putNull("contactDeployEmail"); registration.putNull("contactDeployPhone");
        registration.putNull("preSigner"); registration.putNull("ftiRepresentative"); registration.putNull("subContractTemp");
        registration.putNull("emailCusToReceiveContract"); registration.putNull("ftiLegal");
        registration.putNull("techContact"); registration.putNull("techEmail"); registration.putNull("techNumber");
        registration.putNull("subContractNo"); registration.put("serviceId", serviceId);
        registration.put("contractNo", ""); registration.set("packServiceIds", MAPPER.createArrayNode());

        ObjectNode billing = MAPPER.createObjectNode();
        billing.put("contactName", billingName); billing.put("contactEmail", billingEmail);
        billing.put("contactPhone", billingPhone); billing.put("location", locationId);
        billing.putNull("locationName"); billing.put("district", districtId);
        billing.putNull("districtName"); billing.putNull("ward"); billing.putNull("wardName");
        billing.put("address", "22 Nguyễn Văn A"); billing.put("country", "vn");

        ObjectNode tech = MAPPER.createObjectNode();
        tech.put("name", techName); tech.put("email", techEmail); tech.put("phone", techPhone);

        ObjectNode deploy = MAPPER.createObjectNode();
        deploy.put("address", "22 Nguyễn Văn A"); deploy.put("fullAddress", "22 Nguyễn Văn A, Thành phố Hồ Chí Minh");
        deploy.put("location", locationId); deploy.put("district", districtId);
        deploy.put("contactName", saleName); deploy.put("contactEmail", billingEmail); deploy.put("contactPhone", billingPhone);
        deploy.put("serviceGroup", SERVICE_GROUP); deploy.put("serviceType", SERVICE_TYPE);
        deploy.putNull("refCodeIntegrated"); deploy.put("isAddressOfIntegrated", true); deploy.put("isSelected", true);

        ObjectNode member = MAPPER.createObjectNode();
        member.put("name", saleName); member.put("position", 1); member.put("contractRate", 100);

        ObjectNode bmsBody = MAPPER.createObjectNode();
        bmsBody.set("registration", registration);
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
        try {
            postJson(client, bmsUrl, bmsToken, toJson(bmsBody), log);
            return "Chờ BGĐ duyệt";
        } catch (GeneratorException e) {
            String msg = e.getMessage() != null ? e.getMessage() : "";
            if (msg.contains("đang trong quy trình") || msg.contains("BUSINESS_ERROR")) {
                trace(log, "BMS skip: " + msg.substring(0, Math.min(120, msg.length())));
                return "Đã tồn tại (skip BMS)";
            }
            throw e;
        }
    }

    private JsonNode postJson(HttpClient client, String url, String bearerToken, String body, List<String> log) {
        HttpRequest request = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + bearerToken)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        HttpResponse<String> response;
        try { response = client.send(request, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { trace(log, "network error: " + e.getMessage()); throw new GeneratorException("Không kết nối được " + url, HttpStatus.BAD_GATEWAY, e); }
        int statusCode = response.statusCode();
        trace(log, "-> HTTP " + statusCode + " body=" + response.body().substring(0, Math.min(300, response.body().length())));
        JsonNode parsed = parseQuietly(response.body());
        if (statusCode / 100 != 2) { HttpStatus st = HttpStatus.resolve(statusCode); throw new GeneratorException("API trả HTTP " + statusCode + ": " + response.body(), st != null ? st : HttpStatus.BAD_GATEWAY, null); }
        return parsed;
    }
    private String toJson(Object o) { try { return MAPPER.writeValueAsString(o); } catch (Exception e) { throw new GeneratorException("Serialize JSON lỗi", e); } }
    private JsonNode parseQuietly(String json) { if (json == null || json.isBlank()) return null; try { return MAPPER.readTree(json); } catch (Exception e) { return null; } }
    private void trace(List<String> log, String line) { log.add("[" + LocalDateTime.now().format(TS) + "] " + line); }
}
