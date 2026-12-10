package com.fpt.autodata.generator.impl.service.ll.registration;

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
 * LL — "BMS Bước 2": nhập điều khoản hợp đồng + cước rồi gửi thành công Yêu cầu tạo HĐ/PL lên BMS
 * (status → "Chờ BGĐ duyệt"). Mirror khung SM/CSKH ({@code cskh.insert-registration} bước 3):
 * {@code POST {bms}/registration/{registrationId}} với {@code isUpdateTemp=false}.
 *
 * <p>Khác CSKH: LL KHÔNG có bước "insert-registration-iframe" của SM tool; dữ liệu nền (serviceId,
 * địa chỉ triển khai đã tích hợp, người liên hệ) lấy từ chính {@code GET /registration/{id}} rồi
 * ghép điều khoản/cước người dùng nhập. {@code contractValue = feeContract + monthlyFeeContract}
 * (đã xác nhận từ bundle bmsv2: {@code setFieldValue("contractValue", fee + monthlyFee)}).</p>
 *
 * <p>⚠️ CHƯA live-verify bước POST cho LL (payload suy từ khung CSKH + GET thật; lần PUT echo trước đó
 * trên CH00086825 bị 400 "Giá trị LeasedLine không đồng bộ" — xem memory/api-contracts.md §LL).
 * Dùng {@code dryRun=true} để chỉ dựng + trả body (KHÔNG gọi POST) và đối chiếu với cURL thật.</p>
 */
@Component
public class LlInsertBmsRegistrationGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int TIMEOUT_SECONDS = 30;

    private final AutodataProperties properties;

    public LlInsertBmsRegistrationGenerator(AutodataProperties properties) { this.properties = properties; }

    @Override public String type()        { return "ll.insert-bms-registration"; }
    @Override public String displayName() { return "LL · Tạo YCHD/PL trên BMS (Bước 2 — điều khoản & cước)"; }
    @Override public String category()    { return "LL"; }
    @Override public String description() {
        return "GET registration → ghép điều khoản HĐ + cước (feeContract/monthlyFeeContract) → POST "
             + "{bms}/registration/{id} isUpdateTemp=false. Status sau khi chạy: \"Chờ BGĐ duyệt\". "
             + "dryRun=true chỉ dựng body, không gửi.";
    }
    @Override public String signature() {
        return "GET {bmsBase}/registration/{registrationId}, POST {bmsBase}/registration/{registrationId}";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("bmsToken").label("BMS Bearer token (sale)").required(),
            ParamSpec.text("opportunityId").label("Mã cơ hội").required().placeholder("CH00086825"),
            ParamSpec.number("registrationId").label("Registration ID").required().hint("vd 101082 — từ lookup cơ hội"),
            ParamSpec.number("feeContract").label("Cước trả một lần (feeContract)").defaultValue(0),
            ParamSpec.number("monthlyFeeContract").label("Cước tháng / trả trước (monthlyFeeContract)").defaultValue(0),
            ParamSpec.number("dateContractMonth").label("Số tháng sử dụng (Trả sau) / Số tháng trả trước (Trả trước)").defaultValue(1),
            ParamSpec.number("acceptanceDate").label("Thời hạn KH nghiệm thu (ngày)").defaultValue(30)
                .hint("new-CM create-contract bắt buộc ('Ngày KH nghiệm thu là bắt buộc.') — để trống thì CM không tạo được HĐ/PL"),
            ParamSpec.number("limitCreditDay").label("Hạn mức công nợ (ngày)").defaultValue(30),
            ParamSpec.number("typeContract").label("Phân loại hợp đồng (1=Hợp đồng dịch vụ, 3=Hợp đồng hợp tác)").defaultValue(1),
            ParamSpec.number("locationId").label("Pháp nhân ký HĐ (8=Công ty TNHH MTV VTQT FPT, 4=Chi nhánh; trống: theo địa chỉ triển khai)").defaultValue(0),
            ParamSpec.text("effectiveDate").label("Ngày hiệu lực HĐ (yyyy-MM-dd)").hint("trống = hôm qua"),
            ParamSpec.number("typeDocContract").label("Loại văn bản (1=Hợp đồng, 2=Phụ lục, 3=Bổ sung phụ lục)").defaultValue(1),
            ParamSpec.number("paymentMethod").label("Hình thức thanh toán (1=Trả trước, 2=Trả sau)").defaultValue(2),
            ParamSpec.number("paymentTerm").label("Điều khoản thanh toán (paymentTerm)").defaultValue(1),
            ParamSpec.text("billingName").label("Liên hệ thu cước — Tên"),
            ParamSpec.text("billingPhone").label("Liên hệ thu cước — SĐT"),
            ParamSpec.text("billingEmail").label("Liên hệ thu cước — Email (trống = theo liên hệ địa chỉ triển khai)"),
            ParamSpec.text("billingAddress").label("Liên hệ thu cước — Địa chỉ"),
            ParamSpec.text("techName").label("Liên hệ kỹ thuật — Tên"),
            ParamSpec.text("techPhone").label("Liên hệ kỹ thuật — SĐT"),
            ParamSpec.text("techEmail").label("Liên hệ kỹ thuật — Email"),
            ParamSpec.text("memberName").label("ListMember — tên Sale (trống = saleName của registration)"),
            ParamSpec.number("memberRate").label("ListMember — tỷ lệ (%)").defaultValue(100),
            ParamSpec.text("selectedRefKeys").label("Địa chỉ triển khai được chọn theo refKey (csv; = refCodeIntegrated, ưu tiên hơn index)"),
            ParamSpec.text("billingContactsJson").label("Cụm liên hệ thu cước (JSON array: contactName,contactPhone,contactEmail,address)"),
            ParamSpec.text("techContactsJson").label("Cụm liên hệ kỹ thuật (JSON array: name,phone,email)"),
            ParamSpec.text("selectedDeployIndexes").label("Địa chỉ triển khai được chọn (index 0-based, phân cách ','; trống = tất cả)"),
            ParamSpec.bool("isUpdateTemp").label("isUpdateTemp — true = lưu nháp (đặt contractValue), false = gửi chính thức").defaultValue(false),
            ParamSpec.bool("dryRun").label("dryRun — chỉ dựng body, không POST").defaultValue(false)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        String token = Params.requireString(p, "bmsToken");
        String opportunityId = Params.requireString(p, "opportunityId").trim();
        long registrationId = Params.optInt(p, "registrationId", 0);
        if (registrationId == 0) throw new GeneratorException("registrationId là bắt buộc");
        long fee = Params.optInt(p, "feeContract", 0);
        long monthly = Params.optInt(p, "monthlyFeeContract", 0);
        if (fee < 0 || monthly < 0 || fee + monthly == 0) {
            throw new GeneratorException("Cần nhập cước: feeContract và/hoặc monthlyFeeContract (số ≥ 0, tổng > 0).");
        }
        int dateContractMonth = (int) Params.optInt(p, "dateContractMonth", 1);
        int limitCreditDay = (int) Params.optInt(p, "limitCreditDay", 30);
        int acceptanceDate = (int) Params.optInt(p, "acceptanceDate", 30);
        int typeContract = (int) Params.optInt(p, "typeContract", 1);
        String effectiveDate = Params.optString(p, "effectiveDate", "");
        if (effectiveDate.isBlank()) effectiveDate = LocalDate.now().minusDays(1).toString();
        int typeDocContract = (int) Params.optInt(p, "typeDocContract", 1);
        int paymentMethod = (int) Params.optInt(p, "paymentMethod", 2);
        int paymentTerm = (int) Params.optInt(p, "paymentTerm", 1);
        boolean dryRun = Boolean.TRUE.equals(p.get("dryRun")) || "true".equalsIgnoreCase(String.valueOf(p.get("dryRun")));

        String bmsBase = properties.getApi().getBaseUrl().replaceAll("/$", "");
        String url = bmsBase + "/registration/" + registrationId;
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        trace(log, "GET " + url);
        JsonNode root = sendJson(client, HttpRequest.newBuilder().uri(URI.create(url))
            .timeout(Duration.ofSeconds(TIMEOUT_SECONDS)).header("Accept", "application/json")
            .header("Authorization", "Bearer " + token).GET().build(), log);
        JsonNode reg = root != null && root.has("data") ? root.get("data") : root;
        if (reg == null || reg.isMissingNode() || !reg.hasNonNull("id")) {
            throw new GeneratorException("GET registration/" + registrationId + " không trả dữ liệu hợp lệ");
        }
        if (!opportunityId.equals(reg.path("opportunityId").asText(opportunityId))) {
            throw new GeneratorException("registration " + registrationId + " thuộc cơ hội "
                + reg.path("opportunityId").asText() + ", không phải " + opportunityId);
        }
        long serviceId = reg.path("serviceId").asLong(0);
        if (serviceId == 0) throw new GeneratorException("registration chưa có serviceId — cơ hội chưa qua bước tạo dịch vụ?");
        String saleName = reg.path("saleName").asText("");

        // Địa chỉ triển khai: lấy từ registration, ép isSelected=true (BMS 400 REGIST_VALIDATE_NO_DEPLOY nếu không).
        ArrayNode deploy = MAPPER.createArrayNode();
        java.util.Set<Integer> picked = new java.util.HashSet<>();
        for (String s : Params.optString(p, "selectedDeployIndexes", "").split(",")) {
            if (!s.isBlank()) {
                try { picked.add(Integer.parseInt(s.trim())); }
                catch (NumberFormatException e) { throw new GeneratorException("selectedDeployIndexes không hợp lệ: " + s); }
            }
        }
        java.util.Set<String> pickedKeys = new java.util.HashSet<>();
        for (String s : Params.optString(p, "selectedRefKeys", "").split(",")) if (!s.isBlank()) pickedKeys.add(s.trim());
        int idx = 0;
        for (JsonNode d : reg.path("listDeployAddress")) {
            boolean take = !pickedKeys.isEmpty()
                ? pickedKeys.contains(d.path("refCodeIntegrated").asText(""))
                : (picked.isEmpty() || picked.contains(idx));
            if (take) {
                ObjectNode o = ((ObjectNode) d.deepCopy());
                o.put("isSelected", true);
                deploy.add(o);
            }
            idx++;
        }
        if (deploy.isEmpty()) throw new GeneratorException("Chưa có địa chỉ triển khai nào được chọn (listDeployAddress rỗng hoặc chọn sai).");
        // Fix 2026-12-08: địa chỉ được chọn mà BMS không có trong listDeployAddress trước đây bị BỎ ÂM THẦM
        // (HĐ HNLC01944: chọn 5, HĐ chỉ có 2) → dừng, báo rõ thay vì tạo HĐ thiếu địa chỉ.
        if (!pickedKeys.isEmpty()) {
            java.util.Set<String> found = new java.util.HashSet<>();
            for (JsonNode d : deploy) found.add(d.path("refCodeIntegrated").asText(""));
            List<String> missing = pickedKeys.stream().filter(k -> !found.contains(k)).sorted().toList();
            if (!missing.isEmpty())
                throw new GeneratorException("BMS chưa có " + missing.size() + " địa chỉ được chọn trong YC HĐ/PL (listDeployAddress): "
                    + String.join(", ", missing) + " — chưa tạo YC để tránh HĐ thiếu địa chỉ. Kiểm tra khảo sát các địa chỉ này rồi tải lại Bước 4.");
        }
        int locationId = (int) Params.optInt(p, "locationId", 0);
        if (locationId == 0) locationId = deploy.get(0).path("location").asInt(4);

        ObjectNode registration = MAPPER.createObjectNode();
        registration.put("typeDocContract", typeDocContract);
        registration.put("paymentMethod", paymentMethod);
        registration.put("location", locationId);
        registration.put("typeContract", typeContract);
        registration.putNull("eContractFlag");
        registration.putNull("agencyContractFlag");
        registration.putNull("onSiteWarranty");
        registration.putNull("autoRenewContract");
        registration.putNull("isDebt");
        registration.put("feeContract", fee);
        registration.put("monthlyFeeContract", monthly);
        registration.put("contractValue", fee + monthly);
        registration.put("dateContractMonth", dateContractMonth);
        registration.put("paymentTerm", paymentTerm);
        registration.put("effectiveContractDate", effectiveDate + "T00:00:00");
        registration.put("limitCreditDay", limitCreditDay);
        registration.put("acceptanceDate", acceptanceDate);
        registration.put("contractValueCurrency", "VND");
        registration.put("saleName", saleName);
        registration.put("serviceId", serviceId);
        registration.put("contractNo", "");
        registration.set("packServiceIds", MAPPER.createArrayNode());

        // Liên hệ thu cước / kỹ thuật: ưu tiên giá trị user nhập; rồi dữ liệu có sẵn của registration;
        // cuối cùng dựng từ liên hệ của địa chỉ triển khai đầu tiên.
        JsonNode firstDeploy = deploy.get(0);
        String billingName = Params.optString(p, "billingName", "");
        String billingPhone = Params.optString(p, "billingPhone", "");
        String billingEmail = Params.optString(p, "billingEmail", "");
        String billingAddress = Params.optString(p, "billingAddress", "");
        ArrayNode billingMulti = parseArray(Params.optString(p, "billingContactsJson", ""), "billingContactsJson");
        boolean billingGiven = !(billingName.isBlank() && billingPhone.isBlank() && billingEmail.isBlank() && billingAddress.isBlank());
        ArrayNode billing = MAPPER.createArrayNode();
        if (billingMulti != null && !billingMulti.isEmpty()) {
            for (JsonNode c : billingMulti) {
                billing.add(billingContact(firstDeploy, c.path("contactName").asText(""), c.path("contactEmail").asText(""),
                    c.path("contactPhone").asText(""), c.path("address").asText(""), c));
            }
        } else if (!billingGiven && reg.path("listBillingContact").isArray() && !reg.path("listBillingContact").isEmpty()) {
            billing.addAll((ArrayNode) reg.path("listBillingContact").deepCopy());
        } else {
            billing.add(billingContact(firstDeploy,
                billingName.isBlank() ? firstDeploy.path("contactName").asText("") : billingName,
                billingEmail.isBlank() ? firstDeploy.path("contactEmail").asText("") : billingEmail,
                billingPhone.isBlank() ? firstDeploy.path("contactPhone").asText("") : billingPhone,
                billingAddress.isBlank() ? firstDeploy.path("address").asText("") : billingAddress, null));
        }
        String techName = Params.optString(p, "techName", "");
        String techPhone = Params.optString(p, "techPhone", "");
        String techEmail = Params.optString(p, "techEmail", "");
        ArrayNode techMulti = parseArray(Params.optString(p, "techContactsJson", ""), "techContactsJson");
        boolean techGiven = !(techName.isBlank() && techPhone.isBlank() && techEmail.isBlank());
        ArrayNode tech = MAPPER.createArrayNode();
        if (techMulti != null && !techMulti.isEmpty()) {
            for (JsonNode c : techMulti) {
                ObjectNode tc = MAPPER.createObjectNode();
                tc.put("name", c.path("name").asText(""));
                tc.put("email", c.path("email").asText(""));
                tc.put("phone", c.path("phone").asText(""));
                tech.add(tc);
            }
        } else if (!techGiven && reg.path("listTechContact").isArray() && !reg.path("listTechContact").isEmpty()) {
            tech.addAll((ArrayNode) reg.path("listTechContact").deepCopy());
        } else {
            ObjectNode tc = MAPPER.createObjectNode();
            tc.put("name", techName.isBlank() ? firstDeploy.path("contactName").asText("") : techName);
            tc.put("email", techEmail.isBlank() ? firstDeploy.path("contactEmail").asText("") : techEmail);
            tc.put("phone", techPhone.isBlank() ? firstDeploy.path("contactPhone").asText("") : techPhone);
            tech.add(tc);
        }

        ObjectNode member = MAPPER.createObjectNode();
        String memberName = Params.optString(p, "memberName", "");
        member.put("name", memberName.isBlank() ? saleName : memberName);
        member.put("position", 1);
        member.put("contractRate", (int) Params.optInt(p, "memberRate", 100));

        ObjectNode body = MAPPER.createObjectNode();
        body.set("registration", registration);
        body.set("listBillingContact", billing);
        body.set("listTechContact", tech);
        body.set("listDeployAddress", deploy);
        if (reg.hasNonNull("listIntegrateDeployAddress")) body.set("listIntegrateDeployAddress", reg.get("listIntegrateDeployAddress").deepCopy());
        boolean isTemp = Boolean.TRUE.equals(p.get("isUpdateTemp")) || "true".equalsIgnoreCase(String.valueOf(p.get("isUpdateTemp")));
        body.put("isUpdateTemp", isTemp);
        body.put("appCodeInsert", "FTIBMS");
        body.put("opportunityId", opportunityId);
        body.set("listEContractDocument", MAPPER.createArrayNode());
        body.set("listCooperationAgreementDocument", MAPPER.createArrayNode());
        body.set("listMember", MAPPER.createArrayNode().add(member));
        body.set("listServiceTypeOfPack", MAPPER.createArrayNode());

        GenerationResult.Builder out = GenerationResult.builder(type())
            .put("refCode", opportunityId + "_" + registrationId)
            .put("registrationId", registrationId)
            .put("opportunityId", opportunityId)
            .put("feeContract", fee)
            .put("monthlyFeeContract", monthly)
            .put("contractValue", fee + monthly)
            .put("deployAddressCount", deploy.size());

        if (dryRun) {
            trace(log, "dryRun — KHÔNG POST");
            return out.put("dryRun", true).put("requestBody", MAPPER.convertValue(body, Map.class))
                .put("status", "dryRun (chưa gửi)").log(log).durationMs(System.currentTimeMillis() - t0).build();
        }

        trace(log, "POST " + url + " isUpdateTemp=" + isTemp + " contractValue=" + (fee + monthly));
        String status = isTemp ? "Đã lưu nháp" : "Chờ BGĐ duyệt";
        try {
            sendJson(client, HttpRequest.newBuilder().uri(URI.create(url)).timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*").header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body.toString())).build(), log);
        } catch (GeneratorException e) {
            String msg = e.getMessage() != null ? e.getMessage() : "";
            if (msg.contains("đang trong quy trình")) {
                trace(log, "BMS skip: " + msg.substring(0, Math.min(120, msg.length())));
                status = "Đã tồn tại (skip BMS) — tiếp tục BGĐ/CM";
            } else {
                throw e;
            }
        }
        return out.put("status", status).log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    private JsonNode sendJson(HttpClient client, HttpRequest request, List<String> log) {
        HttpResponse<String> resp;
        try {
            resp = client.send(request, HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            trace(log, "network error: " + e.getMessage());
            throw new GeneratorException("Không kết nối được " + request.uri(), HttpStatus.BAD_GATEWAY, e);
        }
        trace(log, "-> HTTP " + resp.statusCode());
        if (resp.statusCode() / 100 != 2) {
            trace(log, "response: " + resp.body());
            HttpStatus st = HttpStatus.resolve(resp.statusCode());
            throw new GeneratorException("API trả HTTP " + resp.statusCode() + ": " + resp.body(),
                st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }
        try { return resp.body() == null || resp.body().isBlank() ? null : MAPPER.readTree(resp.body()); }
        catch (Exception e) { return null; }
    }

    private static ArrayNode parseArray(String json, String name) {
        if (json == null || json.isBlank()) return null;
        try {
            JsonNode n = MAPPER.readTree(json);
            if (!n.isArray()) throw new GeneratorException(name + " phải là JSON array");
            return (ArrayNode) n;
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException(name + " không phải JSON hợp lệ: " + e.getMessage()); }
    }

    private void trace(List<String> log, String line) { log.add("[" + LocalDateTime.now().format(TS) + "] " + line); }

    /**
     * Liên hệ thu cước giống form "Thêm liên hệ thu cước" của BMS (bắt 2026-12-04, YCHD 11002 làm tay):
     * location/district = Tỉnh / Phường-Xã của ĐỊA CHỈ THU CƯỚC (không phải pháp nhân ký HĐ),
     * fullAddress = "&lt;địa chỉ&gt;, &lt;xã&gt;, &lt;tỉnh&gt;, Việt Nam", country = "Việt Nam".
     * Mặc định tỉnh/xã = của địa chỉ triển khai đầu tiên; ghi đè từng liên hệ bằng
     * location / district / locationName / districtName trong billingContactsJson.
     */
    private static ObjectNode billingContact(JsonNode firstDeploy, String name, String email, String phone, String address, JsonNode override) {
        JsonNode ov = override == null ? MAPPER.createObjectNode() : override;
        int location = ov.path("location").asInt(firstDeploy.path("location").asInt(0));
        long district = ov.path("district").asLong(firstDeploy.path("district").asLong(0));
        // Tên xã/tỉnh: lấy từ fullAddress của địa chỉ triển khai ("<đường>, <xã>, <tỉnh>") nếu cùng tỉnh/xã.
        String districtName = ov.path("districtName").asText("");
        String locationName = ov.path("locationName").asText("");
        boolean sameArea = location == firstDeploy.path("location").asInt(-1) && district == firstDeploy.path("district").asLong(-1);
        if (sameArea && (districtName.isBlank() || locationName.isBlank())) {
            String[] parts = firstDeploy.path("fullAddress").asText("").split(",\\s*");
            if (parts.length >= 3) {
                if (locationName.isBlank()) locationName = parts[parts.length - 1].trim();
                if (districtName.isBlank()) districtName = parts[parts.length - 2].trim();
            }
        }
        String country = ov.path("country").asText("Việt Nam");
        StringBuilder full = new StringBuilder(address);
        for (String x : new String[] { districtName, locationName, country }) if (!x.isBlank()) full.append(full.length() > 0 ? ", " : "").append(x);
        ObjectNode b = MAPPER.createObjectNode();
        b.put("contactName", name);
        b.put("contactEmail", email);
        b.put("contactPhone", phone);
        b.put("location", location);
        if (locationName.isBlank()) b.putNull("locationName"); else b.put("locationName", locationName);
        b.put("district", district);
        if (districtName.isBlank()) b.putNull("districtName"); else b.put("districtName", districtName);
        b.putNull("ward");
        b.putNull("wardName");
        b.put("address", address);
        b.put("country", country);
        b.put("fullAddress", full.toString());
        return b;
    }
}
