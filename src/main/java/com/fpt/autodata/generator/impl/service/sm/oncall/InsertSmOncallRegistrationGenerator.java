package com.fpt.autodata.generator.impl.service.sm.oncall;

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

/**
 * Tạo YCHD cho <b>tất cả</b> dịch vụ nhóm Tổng đài SM (serviceGroup=13000):
 * OnCallCX (13007), Tổng đài OnCall (13002). serviceType truyền qua param.
 *
 * <p>Flow: POST /sm/v2/sd/api/registrations (SM SD) → POST {bmsBase}/registration/{id} (BMS v2).</p>
 * <p>serviceInfor: CHỈ 8 key đúng họ oncall — SM reject key lạ (confirmed live 2026-11-30).</p>
 */
@Component
public class InsertSmOncallRegistrationGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 30;
    private static final int SERVICE_GROUP = 13000;

    private final AutodataProperties properties;

    public InsertSmOncallRegistrationGenerator(AutodataProperties properties) {
        this.properties = properties;
    }

    @Override public String type()        { return "sm.oncall.insert-registration"; }
    @Override public String displayName() { return "Tạo YCHD — Tổng đài SM (OnCallCX 13007 / Tổng đài OnCall 13002)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "POST /sm/v2/sd/api/registrations (SM SD) → POST {bmsBase}/registration/{id} (BMS v2). "
             + "serviceGroup=13000, serviceType=13007 (OnCallCX) hoặc 13002 (Tổng đài OnCall).";
    }
    @Override public String signature() {
        return "POST {SM_SD_BASE}/registrations, POST {bmsBase}/registration/{registrationId}";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("bmsToken").label("BMS Bearer token").required().hint("auth.get-token-api"),
                ParamSpec.password("smToken").label("SM Bearer token").required().hint("auth.get-sm-token-api"),

                ParamSpec.text("opportunityId").label("Mã cơ hội").required().placeholder("CH00086724"),
                ParamSpec.number("registrationId").label("Registration ID").required(),
                ParamSpec.text("taxId").label("Mã số thuế KH").required(),
                ParamSpec.number("serviceId").label("Service ID (BMS)").required(),
                ParamSpec.number("serviceType").label("Service Type").required()
                        .hint("13007=OnCallCX / 13002=Tổng đài OnCall"),
                ParamSpec.text("saleName").label("Sale username").required(),

                ParamSpec.number("packId").label("ID gói dịch vụ").required(),
                ParamSpec.text("packName").label("Tên gói dịch vụ").required(),
                ParamSpec.text("packIdentifier").label("Package identifier").defaultValue("1"),
                ParamSpec.number("packPrice").label("Giá gói (đ/tháng)").defaultValue(0),
                ParamSpec.number("qty").label("Số lượng gói").defaultValue(1),
                ParamSpec.number("months").label("Số tháng").defaultValue(1),
                ParamSpec.number("vat").label("VAT (%)").defaultValue(10),

                ParamSpec.text("emailCrmCx").label("Email user CRM/CX").required()
                        .hint("validate qua sm.oncall-validate-email"),
                ParamSpec.text("modemInfo").label("Thông tin modem").defaultValue("KH-stg"),
                ParamSpec.text("ivoiceContract").label("Số HĐ Voice đính kèm").required(),
                ParamSpec.text("ivoicePhoneNumber").label("Đầu số iVoice").required()
                        .hint("lấy từ sm.oncall-phone-by-contract"),

                ParamSpec.number("locationId").label("Tỉnh/Thành (locationId)").defaultValue(8),
                ParamSpec.text("billingName").label("Tên liên hệ thanh toán").defaultValue("qc"),
                ParamSpec.text("billingEmail").label("Email thanh toán").required(),
                ParamSpec.text("billingPhone").label("SĐT thanh toán").defaultValue("0345844589"),
                ParamSpec.number("districtId").label("District ID").defaultValue(1000009712),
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
        int    serviceType = (int) Params.optInt(p, "serviceType", 13007);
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

        String emailCrmCx        = Params.requireString(p, "emailCrmCx");
        String modemInfo         = Params.optString(p, "modemInfo", "KH-stg");
        String ivoiceContract    = Params.requireString(p, "ivoiceContract");
        String ivoicePhoneNumber = Params.requireString(p, "ivoicePhoneNumber");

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

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        long totalMoney = packPrice * qty;
        String saleUsername = saleName.contains("@") ? saleName.split("@")[0] : saleName;

        // ── SM registration ──────────────────────────────────────────────────────
        ObjectNode smReg = MAPPER.createObjectNode();
        smReg.put("id", 0); smReg.put("objId", 0); smReg.put("taxId", taxId != null ? taxId : "");
        smReg.put("opportunityCode", opportunityId); smReg.putNull("contractCode");
        smReg.put("refCode", refCode); smReg.put("serviceGroup", SERVICE_GROUP); smReg.put("serviceType", serviceType);
        smReg.put("status", 0); smReg.put("attachFile", "[]"); smReg.put("attachFileMaterial", "[]");
        smReg.putNull("note"); smReg.put("initServiceCharge", 0); smReg.put("discount", 0); smReg.put("discountType", 2);
        smReg.put("totalMoney", totalMoney); smReg.put("discountProduct", 0); smReg.put("discountTypeProduct", 2);
        smReg.put("totalMoneyProduct", 0); smReg.put("vat", vat); smReg.putNull("description");
        smReg.put("isTrialContract", 0); smReg.put("createUser", saleUsername); smReg.put("requestType", 1);

        // serviceInfor: đúng 8 key họ oncall — SM reject key lạ
        ObjectNode dataValue = MAPPER.createObjectNode();
        dataValue.put("configDate", "").put("userName", emailCrmCx).put("company", "").put("password", "");
        dataValue.put("recodingFileStogeTime", "45").put("voiceMailStogeTime", "45");
        dataValue.put("channelModem", modemInfo).put("initType", "1");
        ObjectNode serviceInfor = MAPPER.createObjectNode();
        serviceInfor.put("id", 0); serviceInfor.set("dataValue", dataValue);

        // phoneAttaches
        ObjectNode phoneAttach = MAPPER.createObjectNode();
        phoneAttach.put("id", 0).put("provider", 1).put("phoneNumber", ivoicePhoneNumber);
        phoneAttach.put("contractIvoice", ivoiceContract).put("ipHost", "1.1.11.1").put("port", "80");
        phoneAttach.put("callIOFormat", "2").put("extensionInfor", "");
        phoneAttach.put("userCRMEmail", emailCrmCx).put("userCRMRole", 2).put("deployType", 0);

        // dataDetails
        long effDist = districtId > 0 ? districtId : 1000009697;
        ObjectNode dd = MAPPER.createObjectNode();
        dd.put("id", 0).put("type", 1).put("packageServiceId", packId);
        dd.put("serviceGroup", SERVICE_GROUP).put("serviceType", serviceType);
        dd.put("unitPrice", packPrice).put("quantity", qty).put("packageIdentifier", packIdentifier);
        dd.putNull("description").putNull("note");
        dd.put("provinceId", locationId).put("districtId", effDist).put("wardId", effDist);
        dd.put("address", "22").put("addressFull", "22, Phường An Đông, Thành phố Hồ Chí Minh");
        dd.put("provinceName", "Thành phố Hồ Chí Minh").put("districtName", "Phường An Đông").put("wardName", "Phường An Đông");
        dd.put("contactName", billingName).put("contactPhone", billingPhone);
        dd.put("contactEmail", !billingEmail.isBlank() ? billingEmail : emailCrmCx);
        dd.put("status", 0).put("name", packName).put("packageServiceDetail", "");
        dd.put("licenseSize", 0).put("isLadderPrice", 0).put("isManualAmount", false);
        dd.put("monthUse", months).put("intoMoney", totalMoney).put("monthUser", months);
        dd.put("isAddOn", 0).put("isTrial", 0).put("prepaidMonth", 0);
        ObjectNode ddw = MAPPER.createObjectNode();
        ddw.set("dataDetail", dd); ddw.set("serviceDetails", MAPPER.createArrayNode());

        ObjectNode smBody = MAPPER.createObjectNode();
        smBody.set("registration", smReg); smBody.set("serviceInfor", serviceInfor);
        smBody.set("materials", MAPPER.createArrayNode());
        smBody.set("phoneAttaches", MAPPER.createArrayNode().add(phoneAttach));
        smBody.set("dataDetails", MAPPER.createArrayNode().add(ddw));

        // POST SM
        String smEndpoint = SM_SD_BASE + "/registrations";
        String smResult;
        trace(log, "POST " + smEndpoint + " svcType=" + serviceType + " refCode=" + refCode);
        JsonNode smResp = postJson(client, smEndpoint, smToken, toJson(smBody), log);
        smResult = smResp != null ? smResp.toString() : "{}";
        boolean smOk = smResp != null && smResp.path("success").asBoolean(false);
        if (!smOk) {
            String smMsg = smResp != null ? smResp.path("error").path("message").asText("?") : "?";
            if (smMsg.contains("đã tồn tại") || smMsg.contains("already exist")) {
                trace(log, "SM đã tồn tại — bỏ qua, tiếp tục BMS");
                smResult = "sm-skip-already-exists: " + smMsg;
            } else {
                trace(log, "SM NOTOK: " + smMsg + " — tiếp tục BMS");
                smResult = "sm-failed: " + smMsg;
            }
        }

        // POST BMS
        long contractValue = feeContract + monthlyFee;
        ObjectNode reg = MAPPER.createObjectNode();
        reg.put("typeDocContract", 1).put("paymentMethod", 2).put("location", locationId).put("typeContract", 1);
        reg.putNull("eContractFlag").putNull("agencyContractFlag").putNull("onSiteWarranty").putNull("autoRenewContract").putNull("isDebt");
        reg.put("feeContract", feeContract).put("monthlyFeeContract", monthlyFee).put("contractValue", contractValue);
        reg.put("dateContractMonth", dateContractMonth).put("paymentTerm", 1);
        reg.put("effectiveContractDate", effectiveDate + "T00:00:00").put("limitCreditDay", limitCreditDay);
        reg.putNull("notes").putNull("description").putNull("debtLimitDayCount").putNull("debtApprovalEmail");
        reg.putNull("debtUpdateDate").putNull("debtDateLimit").putNull("startContractDate").putNull("endContractDate");
        reg.put("contractValueCurrency", "VND").putNull("status").put("saleName", saleName);
        reg.putNull("contactName").putNull("contactEmail").putNull("contactPhone").putNull("billingAddress");
        reg.putNull("contactDeployName").putNull("contactDeployEmail").putNull("contactDeployPhone");
        reg.putNull("preSigner").putNull("ftiRepresentative").putNull("subContractTemp");
        reg.putNull("emailCusToReceiveContract").putNull("ftiLegal").putNull("techContact");
        reg.putNull("techEmail").putNull("techNumber").putNull("subContractNo");
        reg.put("serviceId", serviceId).put("contractNo", "");
        reg.set("packServiceIds", MAPPER.createArrayNode());

        ObjectNode billing = MAPPER.createObjectNode();
        billing.put("contactName", billingName).put("contactEmail", billingEmail).put("contactPhone", billingPhone);
        billing.put("location", locationId).putNull("locationName").put("district", districtId);
        billing.putNull("districtName").putNull("ward").putNull("wardName");
        billing.put("address", "22 Nguyễn Văn A").put("country", "vn");

        ObjectNode tech = MAPPER.createObjectNode();
        tech.put("name", techName).put("email", techEmail).put("phone", techPhone);

        ObjectNode deploy = MAPPER.createObjectNode();
        deploy.put("address", "22 Nguyễn Văn A").put("fullAddress", "22 Nguyễn Văn A, Thành phố Hồ Chí Minh");
        deploy.put("location", locationId).put("district", districtId);
        deploy.put("contactName", saleName).put("contactEmail", billingEmail).put("contactPhone", billingPhone);
        deploy.put("serviceGroup", SERVICE_GROUP).put("serviceType", serviceType);
        deploy.putNull("refCodeIntegrated").put("isAddressOfIntegrated", true).put("isSelected", true);

        ObjectNode member = MAPPER.createObjectNode();
        member.put("name", saleName).put("position", 1).put("contractRate", 100);

        ObjectNode bmsBody = MAPPER.createObjectNode();
        bmsBody.set("registration", reg);
        bmsBody.set("listBillingContact", MAPPER.createArrayNode().add(billing));
        bmsBody.set("listTechContact", MAPPER.createArrayNode().add(tech));
        bmsBody.set("listDeployAddress", MAPPER.createArrayNode().add(deploy));
        bmsBody.put("isUpdateTemp", false).put("appCodeInsert", "FTIBMS").put("opportunityId", opportunityId);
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
                .put("refCode", refCode).put("opportunityId", opportunityId)
                .put("registrationId", registrationId).put("serviceType", serviceType)
                .put("packId", packId).put("packName", packName)
                .put("ivoicePhoneNumber", ivoicePhoneNumber).put("ivoiceContract", ivoiceContract)
                .put("smResult", smResult).put("status", bmsStatus)
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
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
        JsonNode parsed; try { parsed = MAPPER.readTree(rb.isBlank() ? "null" : rb); } catch (Exception e) { parsed = null; }
        if (code / 100 != 2) { HttpStatus st = HttpStatus.resolve(code); throw new GeneratorException("HTTP " + code + ": " + rb, st != null ? st : HttpStatus.BAD_GATEWAY, null); }
        return parsed;
    }

    private String toJson(Object o) { try { return MAPPER.writeValueAsString(o); } catch (Exception e) { throw new GeneratorException("Serialize JSON lỗi", e); } }
    private void trace(List<String> log, String line) { log.add("[" + LocalDateTime.now().format(TS) + "] " + line); }
}
