package com.fpt.autodata.generator.impl.service.sm.autocall;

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
public class InsertSmAutocallRegistrationGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 30;
    private static final int SERVICE_GROUP = 13000;
    private static final int SERVICE_TYPE  = 13009;

    private final AutodataProperties properties;
    public InsertSmAutocallRegistrationGenerator(AutodataProperties properties) { this.properties = properties; }

    @Override public String type()        { return "sm.autocall.insert-registration"; }
    @Override public String displayName() { return "Tạo YCHD — AutoCall (SM SD v2 + BMS v2)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() { return "POST /sm/v2/sd/api/registrations → POST {bmsBase}/registration/{id}. serviceGroup=13000 serviceType=13009."; }
    @Override public String signature()   { return "POST {SM_SD_BASE}/registrations, POST {bmsBase}/registration/{registrationId}"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("bmsToken").label("BMS Bearer token").required().hint("lấy qua generator auth.get-token-api"),
                ParamSpec.password("smToken").label("SM Bearer token").required().hint("lấy qua generator auth.get-sm-token-api"),
                ParamSpec.text("opportunityId").label("Mã cơ hội").required(),
                ParamSpec.number("registrationId").label("Registration ID").required().hint("số sau dấu _ trong RefCode"),
                ParamSpec.text("taxId").label("Mã số thuế KH").required(),
                ParamSpec.number("serviceId").label("Service ID (BMS)").required(),
                ParamSpec.text("saleName").label("Sale username (BMS)").required().placeholder("thitlh"),
                ParamSpec.number("packId").label("ID gói dịch vụ (packId)").required(),
                ParamSpec.text("packName").label("Tên gói dịch vụ").required(),
                ParamSpec.number("packPrice").label("Đơn giá gói (đ)").defaultValue(0),
                ParamSpec.number("qty").label("Số lượng gói").defaultValue(1),
                ParamSpec.number("months").label("Số tháng sử dụng").defaultValue(1),
                ParamSpec.number("vat").label("VAT (%)").defaultValue(10),
                ParamSpec.number("isAddOn").label("Gói add-on? (0/1)").defaultValue(0),
                ParamSpec.number("licenseSize").label("License size").defaultValue(0),
                ParamSpec.number("isLadderPrice").label("Ladder price? (0/1) — lấy từ pack").defaultValue(0),
                ParamSpec.number("prepaidMonth").label("Prepaid month — lấy từ pack").defaultValue(0),
                ParamSpec.text("company").label("Company").defaultValue("QC"),
                ParamSpec.text("userName").label("User name").defaultValue("qcuser"),
                ParamSpec.text("broadcastLimit").label("Broadcast limit").defaultValue("0"),
                ParamSpec.text("doNotCall").label("Do not call").defaultValue("2"),
                ParamSpec.text("portal").label("Portal").defaultValue("https://autocall.oncallcx.vn/"),
                ParamSpec.password("password").label("Password").defaultValue(""),
                ParamSpec.number("locationId").label("Tỉnh/Thành (locationId)").defaultValue(8),
                ParamSpec.text("billingName").label("Tên liên hệ thanh toán").defaultValue("qc"),
                ParamSpec.text("billingEmail").label("Email thanh toán").defaultValue("qc@fpt.com"),
                ParamSpec.text("billingPhone").label("SĐT thanh toán").defaultValue("0345844589"),
                ParamSpec.number("districtId").label("District ID").defaultValue(1000009712),
                ParamSpec.text("techName").label("Tên liên hệ kỹ thuật").defaultValue("qc"),
                ParamSpec.text("techEmail").label("Email kỹ thuật").defaultValue("qc@fpt.com"),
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
        int    isAddOn      = (int) Params.optInt(p, "isAddOn", 0);
        int    licenseSize  = (int) Params.optInt(p, "licenseSize", 0);
        int    isLadderPrice = (int) Params.optInt(p, "isLadderPrice", 0);
        int    prepaidMonth = (int) Params.optInt(p, "prepaidMonth", 0);
        String company        = Params.optString(p, "company", "QC");
        String userName       = Params.optString(p, "userName", "qcuser");
        String broadcastLimit = Params.optString(p, "broadcastLimit", "0");
        String doNotCall      = Params.optString(p, "doNotCall", "2");
        String portal         = Params.optString(p, "portal", "https://autocall.oncallcx.vn/");
        String password       = Params.optString(p, "password", "");
        int    locationId   = (int) Params.optInt(p, "locationId", 8);
        String billingName  = Params.optString(p, "billingName", "qc");
        String billingEmail = Params.optString(p, "billingEmail", "qc@fpt.com");
        String billingPhone = Params.optString(p, "billingPhone", "0345844589");
        long   districtId   = Params.optInt(p, "districtId", 1000009712);
        String techName     = Params.optString(p, "techName", "qc");
        String techEmail    = Params.optString(p, "techEmail", "qc@fpt.com");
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

        ObjectNode smReg = MAPPER.createObjectNode();
        smReg.put("id", 0); smReg.put("objId", 0); smReg.put("taxId", taxId != null ? taxId : "");
        smReg.put("opportunityCode", opportunityId); smReg.putNull("contractCode");
        smReg.put("refCode", refCode); smReg.put("serviceGroup", SERVICE_GROUP); smReg.put("serviceType", SERVICE_TYPE);
        smReg.put("status", 0); smReg.put("attachFile", "[]"); smReg.put("attachFileMaterial", "[]");
        smReg.putNull("note"); smReg.put("initServiceCharge", 0); smReg.put("discount", 0); smReg.put("discountType", 2);
        smReg.put("totalMoney", totalMoney); smReg.put("discountProduct", 0); smReg.put("discountTypeProduct", 2);
        smReg.put("totalMoneyProduct", 0); smReg.put("vat", vat); smReg.putNull("description");
        smReg.put("isTrialContract", 0); smReg.put("createUser", saleUsername); smReg.put("requestType", 1);

        ObjectNode dataValue = MAPPER.createObjectNode();
        dataValue.put("company", company);
        dataValue.put("userName", userName);
        dataValue.put("broadcastLimit", broadcastLimit);
        dataValue.put("doNotCall", doNotCall);
        dataValue.put("portal", portal);
        dataValue.put("password", password);
        ObjectNode serviceInfor = MAPPER.createObjectNode();
        serviceInfor.put("id", 0); serviceInfor.set("dataValue", dataValue);

        ObjectNode dd = MAPPER.createObjectNode();
        dd.put("id", 0); dd.put("type", 1); dd.put("packageServiceId", packId);
        dd.put("serviceGroup", SERVICE_GROUP); dd.put("serviceType", SERVICE_TYPE);
        dd.put("unitPrice", packPrice); dd.put("quantity", qty); dd.put("packageIdentifier", packIdentifier);
        dd.putNull("description"); dd.putNull("note");
        dd.putNull("provinceId"); dd.putNull("districtId"); dd.putNull("wardId");
        dd.put("address", ""); dd.put("addressFull", ""); dd.put("provinceName", ""); dd.put("districtName", ""); dd.put("wardName", "");
        dd.put("contactName", ""); dd.put("contactPhone", ""); dd.put("contactEmail", "");
        dd.put("status", 0); dd.put("name", packName); dd.put("packageServiceDetail", "");
        dd.put("licenseSize", licenseSize); dd.put("isLadderPrice", isLadderPrice); dd.put("isManualAmount", false);
        dd.put("monthUse", months);
        if (isLadderPrice == 1) dd.putNull("intoMoney"); else dd.put("intoMoney", totalMoney);
        dd.put("monthUser", months);
        dd.put("isAddOn", isAddOn); dd.put("isTrial", 0); dd.put("prepaidMonth", prepaidMonth);
        ObjectNode ddw = MAPPER.createObjectNode();
        ddw.set("dataDetail", dd); ddw.set("serviceDetails", MAPPER.createArrayNode());

        ObjectNode smBody = MAPPER.createObjectNode();
        smBody.set("registration", smReg); smBody.set("serviceInfor", serviceInfor);
        smBody.set("materials", MAPPER.createArrayNode()); smBody.set("phoneAttaches", MAPPER.createArrayNode());
        smBody.set("dataDetails", MAPPER.createArrayNode().add(ddw));

        String smUrl = SM_SD_BASE + "/registrations";
        String smResult;
        trace(log, "POST " + smUrl + " svcGroup=13000 svcType=13009 refCode=" + refCode + " packId=" + packId);
        try {
            JsonNode smResp = postJson(client, smUrl, smToken, toJson(smBody), log);
            smResult = smResp != null ? smResp.toString() : "{}";
            boolean ok = smResp != null && smResp.path("success").asBoolean(false);
            if (ok) { trace(log, "SM SD POST OK"); }
            else {
                String msg = smResp != null ? smResp.path("error").path("message").asText("?") : "?";
                String detail = smResp != null ? smResp.path("error").path("errors").toString() : "";
                trace(log, "SM SD NOTOK: " + msg + (detail.isEmpty() ? "" : " | errors=" + detail));
                smResult = "sm-failed: " + msg;
            }
        } catch (GeneratorException e) {
            String m = e.getMessage() != null ? e.getMessage() : "?";
            trace(log, "SM lỗi: " + m.substring(0, Math.min(250, m.length())));
            smResult = "sm-exception: " + m.substring(0, Math.min(250, m.length()));
        }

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
        reg.putNull("emailCusToReceiveContract"); reg.putNull("ftiLegal"); reg.putNull("techContact"); reg.putNull("techEmail");
        reg.putNull("techNumber"); reg.putNull("subContractNo"); reg.put("serviceId", serviceId);
        reg.put("contractNo", ""); reg.set("packServiceIds", MAPPER.createArrayNode());

        ObjectNode billing = MAPPER.createObjectNode();
        billing.put("contactName", billingName); billing.put("contactEmail", billingEmail); billing.put("contactPhone", billingPhone);
        billing.put("location", locationId); billing.putNull("locationName"); billing.put("district", districtId);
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
                .put("smResult", smResult).put("status", bmsStatus)
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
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
