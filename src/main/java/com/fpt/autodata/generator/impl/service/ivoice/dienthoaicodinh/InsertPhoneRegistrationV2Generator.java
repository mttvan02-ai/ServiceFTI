package com.fpt.autodata.generator.impl.service.ivoice.dienthoaicodinh;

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
 * Tạo YCHD Điện thoại cố định dùng BMS v2 JSON API (không legacy form-urlencoded).
 *
 * <p>Khác với {@link InsertBmsRegistrationGenerator} (legacy cookie endpoint
 * {@code RegistrationMagt_v12/InsertRegistration}), generator này gọi BMS v2
 * REST endpoint {@code POST /registration/{id}} — cùng endpoint mà
 * {@code Insert1800RegistrationGenerator} dùng cho 1800. Lý do chuyển sang v2:
 * legacy registration thiếu {@code serviceId} và {@code effectiveContractDate}
 * nên BMS CM validation trả {@code CM_VALIDATION_FAILED} khi BGĐ duyệt.</p>
 *
 * <p>Flow:
 * <ol>
 *   <li>GET /registration/{id} — auto-fetch {@code serviceId} và {@code saleName}</li>
 *   <li>POST /registration/{id} — submit BMS v2 payload (bearer token, JSON)</li>
 * </ol>
 * Bước IVOICE ({@code ivoice.create-registration-detail}) vẫn chạy riêng trước.</p>
 */
@Component
public class InsertPhoneRegistrationV2Generator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int TIMEOUT_SECONDS = 20;

    private final AutodataProperties properties;

    public InsertPhoneRegistrationV2Generator(AutodataProperties properties) {
        this.properties = properties;
    }

    @Override public String type()        { return "ivoice.insert-registration-v2"; }
    @Override public String displayName() { return "Tạo YCHD — Điện thoại cố định (BMS v2)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "POST {bmsBase}/registration/{id} cho điện thoại cố định — dùng BMS v2 JSON API (không legacy form). "
             + "Auto-fetch serviceId từ GET /registration/{id}. Giải quyết CM_VALIDATION_FAILED khi BGĐ duyệt.";
    }
    @Override public String signature() {
        return "GET {bmsBase}/registration/{id}, POST {bmsBase}/registration/{id}";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("bearerToken").label("BMS Bearer token").required()
                        .hint("lấy qua auth.get-token-api"),
                ParamSpec.text("baseUrl").label("API base URL").defaultValue(properties.getApi().getBaseUrl()),
                ParamSpec.text("opportunityCode").label("Mã cơ hội").required().placeholder("CH00086873"),
                ParamSpec.number("registrationId").label("Registration ID").required(),
                ParamSpec.number("serviceType").label("Loại dịch vụ").defaultValue(1)
                        .hint("1 = Điện thoại cố định"),
                ParamSpec.number("location").label("Tỉnh thành (8=HCM, 4=HN)").defaultValue(8),
                ParamSpec.number("paymentMethod").label("Hình thức TT").defaultValue(2),
                ParamSpec.number("limitCreditDay").label("Hạn mức công nợ (ngày)").defaultValue(30),
                ParamSpec.number("feeContract").label("Cước trả 1 lần (VNĐ)").defaultValue(0),
                ParamSpec.number("monthlyFeeContract").label("Cước tháng (VNĐ)").defaultValue(10),
                ParamSpec.number("dateContractMonth").label("Kỳ hạn TT (tháng)").defaultValue(1),
                ParamSpec.text("effectiveDate").label("Ngày hiệu lực HĐ (yyyy-MM-dd)")
                        .defaultValue(LocalDate.now().minusDays(1).toString()),
                ParamSpec.text("listMemberJson").label("ListMember (JSON array)").required()
                        .hint("vd [{\"Name\":\"thitlh\",\"Position\":1,\"ContractRate\":100,...}]"),
                ParamSpec.text("listBillingContactJson").label("ListBillingContact (JSON array)").required(),
                ParamSpec.text("techRegistrationsJson").label("TechRegistrations (JSON array)").required(),
                ParamSpec.text("listDeploymentJson").label("ListDeployment (JSON array)").required()
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String bearerToken    = Params.requireString(p, "bearerToken");
        String baseUrl        = Params.optString(p, "baseUrl", properties.getApi().getBaseUrl()).replaceAll("/$", "");
        String opportunityId  = Params.requireString(p, "opportunityCode");
        int    registrationId = (int) Params.optInt(p, "registrationId", 0);
        if (registrationId == 0) throw new GeneratorException("registrationId là bắt buộc");
        int    serviceType    = (int) Params.optInt(p, "serviceType", 1);
        int    location       = (int) Params.optInt(p, "location", 8);
        int    paymentMethod  = (int) Params.optInt(p, "paymentMethod", 2);
        int    limitCreditDay = (int) Params.optInt(p, "limitCreditDay", 30);
        long   feeContract    = Params.optInt(p, "feeContract", 0);
        long   monthlyFee     = Params.optInt(p, "monthlyFeeContract", 10);
        int    dateContractMonth = (int) Params.optInt(p, "dateContractMonth", 1);
        String effectiveDate  = Params.optString(p, "effectiveDate", LocalDate.now().minusDays(1).toString());

        JsonNode members = parseArray(Params.requireString(p, "listMemberJson"),        "listMemberJson");
        JsonNode billing = parseArray(Params.requireString(p, "listBillingContactJson"), "listBillingContactJson");
        JsonNode tech    = parseArray(Params.requireString(p, "techRegistrationsJson"),  "techRegistrationsJson");
        JsonNode deploys = parseArray(Params.requireString(p, "listDeploymentJson"),     "listDeploymentJson");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        // Step 1: auto-fetch serviceId + saleName from BMS GET
        String regUrl = baseUrl + "/registration/" + registrationId;
        trace(log, "GET " + regUrl + " (auto-fetch serviceId)");
        JsonNode regData = get(client, regUrl, bearerToken, log).path("data");
        int serviceId = regData.path("serviceId").asInt(0);
        if (serviceId == 0) throw new GeneratorException(
                "Không tìm được serviceId cho registrationId=" + registrationId + " — registration chưa tồn tại?");
        String saleName = regData.path("saleName").asText("qc");
        trace(log, "serviceId=" + serviceId + " saleName=" + saleName + " serviceType=" + serviceType);

        // Step 2: build BMS v2 payload
        long   contractValue      = feeContract + monthlyFee;
        String effectiveDatetime  = effectiveDate + "T00:00:00";

        ObjectNode registration = MAPPER.createObjectNode();
        registration.put("typeDocContract", 1);
        registration.put("paymentMethod", paymentMethod);
        registration.put("location", location);
        registration.put("typeContract", 1);
        registration.putNull("eContractFlag");
        registration.putNull("agencyContractFlag");
        registration.putNull("onSiteWarranty");
        registration.putNull("autoRenewContract");
        registration.putNull("isDebt");
        registration.put("feeContract", feeContract);
        registration.put("monthlyFeeContract", monthlyFee);
        registration.put("contractValue", contractValue);
        registration.put("dateContractMonth", dateContractMonth);
        registration.put("paymentTerm", 1);
        registration.put("effectiveContractDate", effectiveDatetime);
        registration.put("limitCreditDay", limitCreditDay);
        registration.putNull("notes");
        registration.putNull("description");
        registration.putNull("debtLimitDayCount");
        registration.putNull("debtApprovalEmail");
        registration.putNull("debtUpdateDate");
        registration.putNull("debtDateLimit");
        registration.putNull("startContractDate");
        registration.putNull("endContractDate");
        registration.put("contractValueCurrency", "VND");
        registration.putNull("status");
        registration.put("saleName", saleName);
        registration.putNull("contactName");
        registration.putNull("contactEmail");
        registration.putNull("contactPhone");
        registration.putNull("billingAddress");
        registration.putNull("contactDeployName");
        registration.putNull("contactDeployEmail");
        registration.putNull("contactDeployPhone");
        registration.putNull("preSigner");
        registration.putNull("ftiRepresentative");
        registration.putNull("subContractTemp");
        registration.putNull("emailCusToReceiveContract");
        registration.putNull("ftiLegal");
        registration.putNull("techContact");
        registration.putNull("techEmail");
        registration.putNull("techNumber");
        registration.putNull("subContractNo");
        registration.put("serviceId", serviceId);
        registration.put("contractNo", "");
        registration.set("packServiceIds", MAPPER.createArrayNode());

        // Convert legacy PascalCase billing contact → v2 camelCase
        ArrayNode billingArr = MAPPER.createArrayNode();
        for (JsonNode b : billing) {
            ObjectNode bc = MAPPER.createObjectNode();
            bc.put("contactName",  b.path("ContactName").asText(""));
            bc.put("contactEmail", b.path("ContactEmail").asText(""));
            bc.put("contactPhone", b.path("ContactPhone").asText(""));
            bc.put("location",     b.path("Location").asInt(location));
            bc.putNull("locationName");
            bc.put("district",     b.path("District").asLong(0));
            bc.putNull("districtName");
            bc.putNull("ward");
            bc.putNull("wardName");
            bc.put("address",      b.path("Address").asText(""));
            bc.put("country",      "vn");
            billingArr.add(bc);
        }

        // Convert legacy tech contact → v2
        ArrayNode techArr = MAPPER.createArrayNode();
        for (JsonNode t : tech) {
            ObjectNode tc = MAPPER.createObjectNode();
            tc.put("name",  t.path("techContact").asText(""));
            tc.put("email", t.path("techEmail").asText(""));
            tc.put("phone", t.path("techNumber").asText(""));
            techArr.add(tc);
        }

        // Convert legacy deploy address → v2
        ArrayNode deployArr = MAPPER.createArrayNode();
        for (JsonNode d : deploys) {
            ObjectNode da = MAPPER.createObjectNode();
            da.put("address",             d.path("Address").asText(""));
            da.put("fullAddress",         d.path("FullAddress").asText(""));
            da.put("location",            d.path("Location").asInt(location));
            da.put("district",            d.path("District").asLong(0));
            da.put("contactName",         d.path("ContactName").asText(""));
            da.put("contactEmail",        d.path("ContactEmail").asText(""));
            da.put("contactPhone",        d.path("ContactPhone").asText(""));
            da.putNull("refCodeIntegrated");
            da.put("isAddressOfIntegrated", true);
            da.put("isSelected",          true);
            deployArr.add(da);
        }

        // Convert legacy member → v2
        ArrayNode memberArr = MAPPER.createArrayNode();
        for (JsonNode m : members) {
            ObjectNode mr = MAPPER.createObjectNode();
            mr.put("name",         m.path("Name").asText(saleName));
            mr.put("position",     m.path("Position").asInt(1));
            mr.put("contractRate", m.path("ContractRate").asInt(100));
            memberArr.add(mr);
        }
        if (memberArr.isEmpty()) {
            ObjectNode mr = MAPPER.createObjectNode();
            mr.put("name", saleName); mr.put("position", 1); mr.put("contractRate", 100);
            memberArr.add(mr);
        }

        ObjectNode body = MAPPER.createObjectNode();
        body.set("registration",                   registration);
        body.set("listBillingContact",             billingArr);
        body.set("listTechContact",                techArr);
        body.set("listDeployAddress",              deployArr);
        body.put("isUpdateTemp",                   false);
        body.put("appCodeInsert",                  "FTIBMS");
        body.put("opportunityId",                  opportunityId);
        body.set("listEContractDocument",          MAPPER.createArrayNode());
        body.set("listCooperationAgreementDocument", MAPPER.createArrayNode());
        body.set("listMember",                     memberArr);
        body.set("listServiceTypeOfPack",          MAPPER.createArrayNode());

        // Step 3: POST to BMS v2
        trace(log, "POST " + regUrl + " opportunityId=" + opportunityId
                + " serviceType=" + serviceType + " serviceId=" + serviceId);
        try {
            postJson(client, regUrl, bearerToken, toJson(body), log);
        } catch (GeneratorException e) {
            String msg = e.getMessage() != null ? e.getMessage() : "";
            if (msg.contains("đang trong quy trình") || msg.contains("BUSINESS_ERROR")) {
                trace(log, "BMS skip (đã tồn tại): " + msg.substring(0, Math.min(120, msg.length())));
                return result()
                        .put("refCode", opportunityId + "_" + registrationId)
                        .put("status", "Đã tồn tại (skip BMS) — tiếp tục BGĐ/CM")
                        .log(log).durationMs(System.currentTimeMillis() - t0).build();
            }
            throw e;
        }

        return result()
                .put("refCode",        opportunityId + "_" + registrationId)
                .put("registrationId", registrationId)
                .put("opportunityId",  opportunityId)
                .put("serviceId",      serviceId)
                .put("status",         "Chờ BGĐ duyệt")
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    private JsonNode parseArray(String raw, String fieldName) {
        try {
            JsonNode node = MAPPER.readTree(raw);
            if (!node.isArray()) throw new GeneratorException(fieldName + " phải là JSON array");
            return node;
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException(fieldName + " không phải JSON hợp lệ: " + e.getMessage(), e); }
    }

    private JsonNode get(HttpClient client, String url, String token, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token).GET().build();
        return send(client, req, log);
    }

    private JsonNode postJson(HttpClient client, String url, String token, String body, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        return send(client, req, log);
    }

    private JsonNode send(HttpClient client, HttpRequest req, List<String> log) {
        HttpResponse<String> resp;
        try { resp = client.send(req, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { throw new GeneratorException("Không kết nối được " + req.uri(), HttpStatus.BAD_GATEWAY, e); }
        trace(log, "-> HTTP " + resp.statusCode());
        JsonNode parsed = parseQuietly(resp.body());
        if (resp.statusCode() / 100 != 2) {
            trace(log, "response: " + resp.body());
            HttpStatus st = HttpStatus.resolve(resp.statusCode());
            throw new GeneratorException("BMS v2 HTTP " + resp.statusCode() + ": " + resp.body(),
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }
        return parsed;
    }

    private String toJson(Object o) {
        try { return MAPPER.writeValueAsString(o); }
        catch (Exception e) { throw new GeneratorException("Serialize JSON lỗi", e); }
    }
    private JsonNode parseQuietly(String json) {
        if (json == null || json.isBlank()) return null;
        try { return MAPPER.readTree(json); } catch (Exception e) { return null; }
    }
    private GenerationResult.Builder result() { return GenerationResult.builder(type()); }
    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
