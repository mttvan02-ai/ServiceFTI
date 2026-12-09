package com.fpt.autodata.generator.impl.service.ivoice.dienthoaicodinh;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Tự động tìm số điện thoại cố định trong kho rồi tạo booking trên SM v2.
 * Không cần user chọn số — generator tự pick số đầu tiên tìm được.
 *
 * Search fallback order (để handle staging thiếu data):
 *   1. serviceType=1 &location={city} &phoneNumberStatus=0  (ideal)
 *   2. serviceType=1 &location={city}                       (bỏ status filter)
 *   3. serviceType=1                                         (bỏ cả location)
 *   4. (không filter gì)                                    (lấy bất kỳ)
 *
 * Sau khi tìm được 1+ số, chạy luồng book 4 bước y hệt SmIvoiceBookPhoneGenerator:
 *   check-exists-reg-code → check-debt-charge → POST booking-requests → POST submit
 *
 * Số loại "Bình thường" (typeNumber=99) tự duyệt ngay sau submit.
 */
@Component
public class SmIvoiceAutoBookPhoneGenerator implements Generator {

    private static final Logger LOG = LoggerFactory.getLogger(SmIvoiceAutoBookPhoneGenerator.class);
    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int TIMEOUT_SECONDS = 30;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    private static final Map<String, String> CITY_NAMES = Map.of(
            "8", "Thành phố Hồ Chí Minh",
            "4", "Thành phố Hà Nội"
    );

    @Override public String type()        { return "ivoice.sm-auto-book-phone"; }
    @Override public String displayName() { return "Tự động tạo đầu số ĐT cố định (SM v2)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "Tự search kho → auto-pick số đầu tiên → book → submit. " +
               "Thử nhiều param fallback để handle staging thiếu data. " +
               "Kết quả: requestCode, phoneNumbers đã được đăng ký và duyệt.";
    }
    @Override public String signature() {
        return "search-phone → check-exists → check-debt → POST booking-requests → submit";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("taxCode").label("Mã số thuế KH").required(),
                ParamSpec.text("customerName").label("Tên khách hàng").required(),
                ParamSpec.number("cityId").label("City ID (8=HCM, 4=HN)").defaultValue(8),
                ParamSpec.text("wardId").label("Ward ID").required()
                        .hint("vd: 1000009709"),
                ParamSpec.text("wardName").label("Tên phường/xã").required(),
                ParamSpec.text("street").label("Số nhà, tên đường").required(),
                ParamSpec.text("saleEmail").label("Email Sale").required(),
                ParamSpec.number("saleId").label("Sale ID trong SM").defaultValue(1000772803),
                ParamSpec.number("departmentId").label("Department ID").defaultValue(6596),
                ParamSpec.text("divisionCode").label("Division Code").defaultValue("FTIDCSMN"),
                ParamSpec.text("note").label("Ghi chú").defaultValue("")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken      = Params.requireString(p, "smToken");
        String taxCode      = Params.requireString(p, "taxCode");
        String customerName = Params.requireString(p, "customerName");
        int    cityId       = (int) Params.optInt(p, "cityId", 8);
        String wardId       = Params.requireString(p, "wardId");
        String wardName     = Params.requireString(p, "wardName");
        String street       = Params.requireString(p, "street");
        String saleEmail    = Params.requireString(p, "saleEmail");
        long   saleId       = Params.optInt(p, "saleId", 1000772803);
        long   departmentId = Params.optInt(p, "departmentId", 6596);
        String divisionCode = Params.optString(p, "divisionCode", "FTIDCSMN");
        String note         = Params.optString(p, "note", "");

        String cityName = CITY_NAMES.getOrDefault(String.valueOf(cityId), "Thành phố Hồ Chí Minh");
        String bookedBy = saleEmail.contains("@") ? saleEmail.split("@")[0] : saleEmail;
        String address  = street + ", " + wardName + ", " + cityName + ", Việt Nam";

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        // ── Search ──────────────────────────────────────────────────────────
        List<JsonNode> candidates = searchCandidates(client, smToken, cityId, log);
        if (candidates.isEmpty()) {
            throw new GeneratorException(
                    "Không tìm được số nào trong kho. Kiểm tra SM portal → Kho số.");
        }

        // ── Batch check-exists-reg-code cho tất cả candidates 1 lần ────────
        String checkUrl = SM_BASE + "/ivoice/api/phone-number/check-exists-reg-code";
        ObjectNode checkBody = MAPPER.createObjectNode();
        ArrayNode checkArr = checkBody.putArray("phoneNumbers");
        candidates.forEach(c -> {
            String pn = c.path("phoneNumber").asText(null);
            if (pn != null) checkArr.add(pn);
        });
        trace(log, "Batch check-exists-reg-code cho " + candidates.size() + " số");
        JsonNode checkResp = postJson(client, smToken, checkUrl, checkBody, log);
        java.util.Set<String> hasRegCode = new java.util.HashSet<>();
        JsonNode checkData = checkResp.path("data");
        if (checkData.isArray()) {
            checkData.forEach(item -> hasRegCode.add(item.path("phoneNumber").asText("")));
        }
        if (!hasRegCode.isEmpty()) trace(log, "  ⚠ Loại " + hasRegCode.size() + " số đã có reg code: " + hasRegCode);

        // ── check-debt-charge 1 lần ──────────────────────────────────────────
        String debtUrl = SM_BASE + "/ivoice/api/phone-number/check-debt-charge?taxId=" + taxCode;
        JsonNode debtResp = getJson(client, smToken, debtUrl, log);
        double debt = debtResp.path("data").path("totalMoney").asDouble(0);
        trace(log, "✓ Công nợ hiện tại: " + debt);

        // ── Thử book lần lượt — tối đa 15 lần để tránh timeout ──────────────
        long requestId = 0;
        String requestCode = "";
        List<String> phoneNumbers = new ArrayList<>();
        JsonNode bookData = MAPPER.createObjectNode();
        JsonNode submitResp = MAPPER.createObjectNode();
        String lastBookError = "không có số nào thành công";
        int bookAttempts = 0;
        final int MAX_ATTEMPTS = 15;
        List<JsonNode> rejectedSamples = new ArrayList<>();  // raw JSON của số bị từ chối

        for (JsonNode candidate : candidates) {
            if (bookAttempts >= MAX_ATTEMPTS) {
                trace(log, "Đã thử " + MAX_ATTEMPTS + " lần booking — dừng để tránh timeout");
                break;
            }
            String chosenPhone = candidate.path("phoneNumber").asText(null);
            if (chosenPhone == null) continue;
            if (hasRegCode.contains(chosenPhone)) continue;

            long itemPrice = candidate.path("price").asLong(candidate.path("suggestedPrice").asLong(0));
            int  typeNum   = candidate.path("typeDetail").asInt(candidate.path("typeNumber").asInt(99));
            boolean isVB   = candidate.path("isVoiceBrandName").asBoolean(false);

            ObjectNode bookingItem = MAPPER.createObjectNode();
            bookingItem.putArray("phoneNumbers").add(chosenPhone);
            bookingItem.put("price", itemPrice);
            bookingItem.put("proposedPrice", itemPrice);
            bookingItem.put("typeNumber", typeNum);
            bookingItem.put("isVoiceBrandName", isVB);

            trace(log, "Thử [" + (bookAttempts + 1) + "/" + MAX_ATTEMPTS + "]: " + chosenPhone + " | raw=" + candidate);
            bookAttempts++;

            // ── POST booking-requests ───────────────────────────────────────
            String bookUrl = SM_BASE + "/ivoice/api/booking-requests";
            ArrayNode itemsArr = MAPPER.createArrayNode();
            itemsArr.add(bookingItem);
            ObjectNode bookBody = MAPPER.createObjectNode();
            bookBody.set("items", itemsArr);
            bookBody.put("bookedBy", bookedBy);
            bookBody.put("divisionCode", divisionCode);
            bookBody.put("customerName", customerName);
            bookBody.put("taxCode", taxCode);
            bookBody.put("address", address);
            bookBody.put("cityId", cityId);
            bookBody.put("cityName", cityName);
            bookBody.put("wardId", Long.parseLong(wardId));
            bookBody.put("wardName", wardName);
            bookBody.put("street", street);
            bookBody.put("email", saleEmail);
            bookBody.put("note", note);
            bookBody.put("saleId", saleId);
            bookBody.put("departmentId", departmentId);
            bookBody.put("debt", debt);
            JsonNode bookResp = postJson(client, smToken, bookUrl, bookBody, log);
            boolean bookSuccess = bookResp.path("success").asBoolean(true);
            bookData = bookResp.path("data");
            requestId = bookData.path("id").asLong(0);
            requestCode = bookData.path("requestCode").asText("");

            if (!bookSuccess || requestId == 0) {
                lastBookError = bookResp.path("message").asText(
                        bookData.path("message").asText(bookResp.toString()));
                trace(log, "  ✗ " + chosenPhone + " bị từ chối: " + lastBookError);
                if (rejectedSamples.size() < 3) rejectedSamples.add(candidate);
                requestId = 0;
                continue;
            }
            trace(log, "✓ Tạo YCBS thành công: " + requestCode + " (id=" + requestId + ", phone=" + chosenPhone + ")");

            // ── submit ─────────────────────────────────────────────────────
            String submitUrl = SM_BASE + "/ivoice/api/booking-requests/submit";
            ObjectNode submitBody = MAPPER.createObjectNode();
            submitBody.putArray("requestIds").add(requestId);
            submitResp = postJson(client, smToken, submitUrl, submitBody, log);
            trace(log, "✓ Submit & duyệt thành công: " + submitResp.path("data"));
            phoneNumbers.add(chosenPhone);
            break;
        }

        if (requestId == 0) {
            // Trả kết quả có logs + raw JSON thay vì throw, để UI hiển thị trace cho debug
            ArrayNode samplesNode = MAPPER.createArrayNode();
            rejectedSamples.forEach(samplesNode::add);
            return GenerationResult.builder(type())
                    .put("success", false)
                    .put("error", "Thử " + bookAttempts + " số đều bị từ chối. Lỗi cuối: " + lastBookError)
                    .put("rejected_samples", samplesNode)
                    .log(log)
                    .durationMs(System.currentTimeMillis() - t0)
                    .build();
        }

        return GenerationResult.builder(type())
                .put("requestId", requestId)
                .put("requestCode", requestCode)
                .put("phoneNumbers", phoneNumbers)
                .put("debt", debt)
                .put("bookResponse", bookData)
                .put("submitResponse", submitResp.path("data"))
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    /**
     * Thử lần lượt các bộ params, thu thập TẤT CẢ số đủ điều kiện.
     * Trả về list để caller retry booking nếu số đầu bị từ chối (vd: đang trong cơ hội triển khai).
     *
     * Điều kiện "thật sự trống" (confirmed từ API response 2026-12-08):
     *   - phoneNumberStatus trả về STRING "Trong kho" (không phải integer 0)
     *     → check string equals, không dùng asInt()
     *   - requestCode == null → chưa có YCBS nào đang xử lý
     *   - saleman == null → chưa gắn với sale person nào (thường đi kèm cơ hội)
     * Không có field nào chỉ ra "trong cơ hội triển khai" — phải retry booking khi bị từ chối.
     */
    private List<JsonNode> searchCandidates(HttpClient client, String smToken, int cityId, List<String> log) {
        // API bắt buộc phải có phoneNumberStatus hoặc prefix — không có thì báo lỗi.
        // Thử page 1 trước, nếu không đủ thử page 2 để có thêm candidates.
        // Thu thập từ TẤT CẢ pages để có đủ candidates — không early return
        // Mỗi page 20 số × 3 pages = tối đa 60 candidates
        String[][] attempts = {
            { "serviceType=1&location=" + cityId + "&phoneNumberStatus=0&typeDetail=99&page=1&pageSize=20", "typeDetail=99 page1" },
            { "serviceType=1&location=" + cityId + "&phoneNumberStatus=0&page=1&pageSize=20",               "page1" },
            { "serviceType=1&location=" + cityId + "&phoneNumberStatus=0&page=2&pageSize=20",               "page2" },
            { "serviceType=1&location=" + cityId + "&phoneNumberStatus=0&page=3&pageSize=20",               "page3" },
            { "serviceType=1&location=" + cityId + "&phoneNumberStatus=0&page=4&pageSize=20",               "page4" },
        };
        List<JsonNode> results = new ArrayList<>();
        java.util.Set<String> seen = new java.util.HashSet<>();
        for (String[] attempt : attempts) {
            String url = SM_BASE + "/ivoice/api/phone-number/search-phone-number?" + attempt[0];
            trace(log, "Search [" + attempt[1] + "]: GET " + url);
            try {
                JsonNode root = getRaw(client, smToken, url, log);
                JsonNode dataNode = root.path("data");
                JsonNode items = dataNode.isArray() ? dataNode : dataNode.path("items");
                if (!items.isArray()) continue;
                int added = 0;
                for (JsonNode phone : items) {
                    String pn = phone.path("phoneNumber").asText("");
                    if (pn.isBlank() || !seen.add(pn)) continue;
                    String pns = phone.path("phoneNumberStatus").asText("");
                    if (!pns.isBlank() && !pns.equals("Trong kho")) continue;
                    JsonNode rc = phone.path("requestCode");
                    if (!rc.isNull() && !rc.isMissingNode() && !rc.asText("").isBlank()) continue;
                    JsonNode sm = phone.path("saleman");
                    if (!sm.isNull() && !sm.isMissingNode() && !sm.asText("").isBlank()) continue;
                    results.add(phone);
                    added++;
                }
                trace(log, "  → +" + added + " số (tổng: " + results.size() + ")");
            } catch (Exception e) {
                trace(log, "  → lỗi: " + e.getMessage());
            }
        }
        return results;
    }

    private JsonNode postJson(HttpClient client, String smToken, String url, Object body, List<String> log) {
        String json;
        try { json = MAPPER.writeValueAsString(body); }
        catch (Exception e) { throw new GeneratorException("Serialize lỗi", e); }
        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(url)).timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Content-Type", "application/json")
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .POST(HttpRequest.BodyPublishers.ofString(json)).build();
        return execute(client, req, url, log);
    }

    private JsonNode getJson(HttpClient client, String smToken, String url, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(url)).timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .GET().build();
        return execute(client, req, url, log);
    }

    /** GET trả về raw parsed JsonNode — không throw trên HTTP lỗi để fallback tiếp. */
    private JsonNode getRaw(HttpClient client, String smToken, String url, List<String> logList) throws Exception {
        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(url)).timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .GET().build();
        HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
        String bodySnippet = resp.body().length() > 500 ? resp.body().substring(0, 500) + "…" : resp.body();
        trace(logList, "  → HTTP " + resp.statusCode() + " body(500): " + bodySnippet);
        LOG.info("[sm-auto-book] search HTTP {} url={} body={}", resp.statusCode(), url, bodySnippet);
        if (resp.statusCode() / 100 != 2) {
            throw new RuntimeException("HTTP " + resp.statusCode());
        }
        return MAPPER.readTree(resp.body());
    }

    private JsonNode execute(HttpClient client, HttpRequest req, String url, List<String> log) {
        HttpResponse<String> response;
        try {
            response = client.send(req, HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            throw new GeneratorException("Không kết nối được SM API: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e);
        }
        trace(log, "-> HTTP " + response.statusCode());
        if (response.statusCode() / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(response.statusCode());
            throw new GeneratorException("SM API HTTP " + response.statusCode() + " tại " + url + ": " + response.body(),
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }
        JsonNode parsed;
        try { parsed = MAPPER.readTree(response.body()); }
        catch (Exception e) { throw new GeneratorException("SM API trả về non-JSON: " + response.body()); }
        String status = parsed.path("status").asText("");
        if ("OK".equals(status) || "SUCCESS".equals(status) || response.statusCode() == 200) {
            return parsed;
        }
        throw new GeneratorException("SM API lỗi (status=" + status + "): " + response.body());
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
