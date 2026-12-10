package com.fpt.autodata.generator.impl.service.ivoice.cskh;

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
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Tạo yêu cầu book số CSKH mobile-trunking (YCBS) trên SM v2 portal.
 *
 * <p>Captured live 2026-12-10 — payload CSKH khác hẳn 1800 (không có địa chỉ,
 * có {@code cskhInfo} per item + {@code prices[]} level booking):
 * <pre>
 * Flow:
 *   1. POST /ivoice/api/phone-number/check-exists-reg-code {phoneNumbers:[pn]}
 *   2. GET  /ivoice/api/phone-number/check-debt-charge?taxId=...
 *   3. POST /ivoice/api/booking-requests
 *      items[].cskhInfo: {platform, operatorId, partnerId, subscriptionFee, ...}
 *      prices[]: {platformId, priceTypeId, partnerId, operatorId, callDirectionId, ...}
 *   4. POST /ivoice/api/booking-requests/submit {requestIds:[id]}
 * </pre>
 */
@Component
public class SmCskhBookPhoneGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int TIMEOUT_SECONDS = 30;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final DateTimeFormatter ISO = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss");

    @Override public String type()        { return "cskh.sm-book-phone"; }
    @Override public String displayName() { return "Đặt chỗ số CSKH mobile-trunking (YCBS)"; }
    @Override public String category()    { return "CSKH"; }
    @Override public String description() {
        return "check-exists → check-debt → POST booking-requests (CSKH payload: cskhInfo + prices) → submit. " +
               "Khác ivoice.sm-book-phone: không có địa chỉ, có cskhInfo per item + prices[] riêng.";
    }
    @Override public String signature() {
        return "POST /sm/v2/ivoice/api/booking-requests (CSKH payload)";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("phoneNumber").label("Số CSKH cần đặt chỗ").required()
                        .placeholder("0096748717"),
                ParamSpec.text("taxCode").label("Mã số thuế KH").required(),
                ParamSpec.text("customerName").label("Tên khách hàng").required(),
                ParamSpec.text("saleEmail").label("Email Sale").required()
                        .hint("vd: ThiTLH@fpt.com — dùng làm bookedBy + email"),
                ParamSpec.number("saleId").label("Sale ID trong SM").defaultValue(1000772803),
                ParamSpec.number("departmentId").label("Department ID").defaultValue(6596),
                ParamSpec.text("divisionCode").label("Division Code").defaultValue("FTIDCSMN"),
                // cskhInfo
                ParamSpec.number("platform").label("Nền tảng (platform)").defaultValue(81)
                        .hint("81=VOIP, 82=Brandname"),
                ParamSpec.number("operatorId").label("Nhà mạng (operatorId)").required()
                        .hint("lấy từ dữ liệu đầu số — GTEL=19, VinaPhone=?, Mobifone=?"),
                ParamSpec.number("partnerId").label("Đối tác (partnerId)").defaultValue(2)
                        .hint("Telesales=1, ViHAT=2, ITS=3..."),
                ParamSpec.number("subscriptionFee").label("Phí đăng ký (subscriptionFee)").defaultValue(400000),
                ParamSpec.number("methodBillingType").label("Phương thức tính cước").defaultValue(2),
                ParamSpec.text("brandName").label("BrandName").defaultValue("-"),
                // prices
                ParamSpec.number("priceTypeId").label("Loại giá (priceTypeId)").defaultValue(2)
                        .hint("2=Cố định, 1=Trả trước"),
                ParamSpec.number("callDirectionId").label("Hướng gọi (callDirectionId)").defaultValue(11)
                        .hint("11=Nội mạng, 12=Ngoại mạng, 13=Quốc tế"),
                ParamSpec.text("callDirectionName").label("Tên hướng gọi").defaultValue("Nội mạng"),
                ParamSpec.number("unitPrice").label("Đơn giá (VNĐ/phút)").defaultValue(300000),
                ParamSpec.number("minutesFrom").label("Số phút từ").defaultValue(0),
                ParamSpec.number("minutesTo").label("Số phút đến").defaultValue(999999)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken        = Params.requireString(p, "smToken");
        String phoneNumber    = Params.requireString(p, "phoneNumber");
        String taxCode        = Params.requireString(p, "taxCode");
        String customerName   = Params.requireString(p, "customerName");
        String saleEmail      = Params.requireString(p, "saleEmail");
        long   saleId         = Params.optInt(p, "saleId", 1000772803);
        long   departmentId   = Params.optInt(p, "departmentId", 6596);
        String divisionCode   = Params.optString(p, "divisionCode", "FTIDCSMN");
        // cskhInfo
        int    platform          = (int) Params.optInt(p, "platform", 81);
        int    operatorId        = (int) Params.optInt(p, "operatorId", 0);
        int    partnerId         = (int) Params.optInt(p, "partnerId", 2);
        long   subscriptionFee   = Params.optInt(p, "subscriptionFee", 400000);
        int    methodBillingType = (int) Params.optInt(p, "methodBillingType", 2);
        String brandName         = Params.optString(p, "brandName", "-");
        // price
        int    priceTypeId       = (int) Params.optInt(p, "priceTypeId", 2);
        int    callDirectionId   = (int) Params.optInt(p, "callDirectionId", 11);
        String callDirectionName = Params.optString(p, "callDirectionName", "Nội mạng");
        long   unitPrice         = Params.optInt(p, "unitPrice", 300000);
        int    minutesFrom       = (int) Params.optInt(p, "minutesFrom", 0);
        int    minutesTo         = (int) Params.optInt(p, "minutesTo", 999999);

        String bookedBy = saleEmail.contains("@") ? saleEmail.split("@")[0] : saleEmail;
        String today = LocalDate.now().atStartOfDay().format(ISO);

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        // ── Bước 1: check-exists-reg-code ───────────────────────────────────────
        String checkExistsUrl = SM_BASE + "/ivoice/api/phone-number/check-exists-reg-code";
        ObjectNode checkBody = MAPPER.createObjectNode();
        checkBody.putArray("phoneNumbers").add(phoneNumber);
        trace(log, "POST " + checkExistsUrl + " phoneNumber=" + phoneNumber);
        JsonNode checkResp = postJson(client, smToken, checkExistsUrl, checkBody, log);
        JsonNode checkData = checkResp.path("data");
        if (checkData.isArray() && checkData.size() > 0) {
            trace(log, "⚠ Số đã có đăng ký: " + checkData);
        } else {
            trace(log, "✓ Số chưa đăng ký — OK");
        }

        // ── Bước 2: check-debt-charge ────────────────────────────────────────────
        String debtUrl = SM_BASE + "/ivoice/api/phone-number/check-debt-charge?taxId=" + taxCode;
        trace(log, "GET " + debtUrl);
        JsonNode debtResp = getJson(client, smToken, debtUrl, log);
        double debt = debtResp.path("data").path("totalMoney").asDouble(0);
        trace(log, "✓ Công nợ: " + debt);

        // ── Bước 3: POST booking-requests ────────────────────────────────────────
        // Build cskhInfo object
        ObjectNode cskhInfo = MAPPER.createObjectNode();
        cskhInfo.put("platform", platform);
        cskhInfo.put("listedPrice", 0);
        cskhInfo.put("operatorId", operatorId);
        cskhInfo.put("partnerId", partnerId);
        cskhInfo.put("methodBillingType", methodBillingType);
        cskhInfo.put("subscriptionFee", subscriptionFee);
        cskhInfo.put("brandName", brandName);
        cskhInfo.put("fromDate", today);
        cskhInfo.put("toDate", today);
        cskhInfo.put("chargeCommitment", 0);
        cskhInfo.put("note", "-");

        // Build item
        ObjectNode item = MAPPER.createObjectNode();
        item.putArray("phoneNumbers").add(phoneNumber);
        item.put("proposedPrice", 0);
        item.set("cskhInfo", cskhInfo);

        // Build price entry
        ObjectNode priceEntry = MAPPER.createObjectNode();
        priceEntry.put("platformId", platform);
        priceEntry.put("priceTypeId", priceTypeId);
        priceEntry.put("partnerId", partnerId);
        priceEntry.put("operatorId", operatorId);
        priceEntry.put("callDirectionId", callDirectionId);
        priceEntry.put("callDirectionName", callDirectionName);
        priceEntry.put("unitPrice", unitPrice);
        priceEntry.put("minutesFrom", minutesFrom);
        priceEntry.put("minutesTo", minutesTo);

        // Build full booking body
        ObjectNode bookBody = MAPPER.createObjectNode();
        bookBody.putArray("items").add(item);
        bookBody.put("bookedBy", bookedBy);
        bookBody.put("saleId", saleId);
        bookBody.put("departmentId", departmentId);
        bookBody.put("customerName", customerName);
        bookBody.put("taxCode", taxCode);
        bookBody.put("divisionCode", divisionCode);
        bookBody.put("email", saleEmail);
        bookBody.putArray("prices").add(priceEntry);
        bookBody.put("debt", debt);
        bookBody.putArray("attachments");

        String bookUrl = SM_BASE + "/ivoice/api/booking-requests";
        try { trace(log, "booking body: " + MAPPER.writeValueAsString(bookBody)); }
        catch (Exception ignored) {}
        trace(log, "POST " + bookUrl);
        JsonNode bookResp = postJson(client, smToken, bookUrl, bookBody, log);
        boolean bookSuccess = bookResp.path("success").asBoolean(true);
        JsonNode bookData = bookResp.path("data");
        long requestId = bookData.path("id").asLong(
                bookData.path("requestId").asLong(
                bookData.path("bookingId").asLong(0)));
        if (requestId == 0 && bookData.isArray() && bookData.size() > 0) {
            requestId = bookData.get(0).path("id").asLong(0);
        }
        String requestCode = bookData.path("requestCode").asText(
                bookData.path("code").asText(""));
        trace(log, "booking: success=" + bookSuccess + " requestId=" + requestId
                + " requestCode=" + requestCode);
        if (!bookSuccess) {
            String apiMsg = bookResp.path("message").asText(bookData.path("message").asText(""));
            throw new GeneratorException("Tạo booking CSKH thất bại: " + (apiMsg.isBlank() ? bookResp.toString() : apiMsg));
        }
        trace(log, "✓ YCBS tạo thành công: " + requestCode + " (id=" + requestId + ")");

        // ── Bước 4: submit ───────────────────────────────────────────────────────
        JsonNode submitResp = null;
        if (requestId != 0) {
            String submitUrl = SM_BASE + "/ivoice/api/booking-requests/submit";
            ObjectNode submitBody = MAPPER.createObjectNode();
            submitBody.putArray("requestIds").add(requestId);
            trace(log, "POST " + submitUrl + " requestId=" + requestId);
            submitResp = postJson(client, smToken, submitUrl, submitBody, log);
            trace(log, "✓ Submit: " + submitResp.path("data"));
        } else {
            trace(log, "⚠ requestId=0 — bỏ qua submit, kiểm tra SM portal");
        }

        return GenerationResult.builder(type())
                .put("requestId", requestId)
                .put("requestCode", requestCode)
                .put("phoneNumber", phoneNumber)
                .put("debt", debt)
                .put("bookResponse", bookData)
                .put("submitResponse", submitResp != null ? submitResp.path("data") : null)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private JsonNode postJson(HttpClient client, String smToken, String url, Object body, List<String> log) {
        String json;
        try { json = MAPPER.writeValueAsString(body); }
        catch (Exception e) { throw new GeneratorException("Serialize lỗi", e); }
        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Content-Type", "application/json")
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/")
                .header("x-skip-toast", "true")
                .POST(HttpRequest.BodyPublishers.ofString(json))
                .build();
        return execute(client, req, url, log);
    }

    private JsonNode getJson(HttpClient client, String smToken, String url, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/")
                .GET().build();
        return execute(client, req, url, log);
    }

    private JsonNode execute(HttpClient client, HttpRequest req, String url, List<String> log) {
        HttpResponse<String> resp;
        try {
            resp = client.send(req, HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            throw new GeneratorException("Không kết nối được SM API: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e);
        }
        trace(log, "-> HTTP " + resp.statusCode());
        if (resp.statusCode() / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(resp.statusCode());
            throw new GeneratorException("SM API HTTP " + resp.statusCode() + " tại " + url + ": " + resp.body(),
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }
        JsonNode parsed = parseQuietly(resp.body());
        if (parsed == null) throw new GeneratorException("SM API trả non-JSON: " + resp.body());
        String status = parsed.path("status").asText("");
        if ("OK".equals(status) || "SUCCESS".equals(status) || resp.statusCode() == 200) return parsed;
        throw new GeneratorException("SM API lỗi (status=" + status + "): " + resp.body());
    }

    private JsonNode parseQuietly(String json) {
        if (json == null || json.isBlank()) return null;
        try { return MAPPER.readTree(json); }
        catch (Exception ignored) { return null; }
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
