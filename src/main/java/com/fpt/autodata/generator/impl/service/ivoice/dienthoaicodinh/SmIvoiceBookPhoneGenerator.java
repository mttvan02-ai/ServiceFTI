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
 * Tạo yêu cầu book số điện thoại cố định trên SM v2 portal.
 *
 * Flow 4 bước (captured live 2026-12-08):
 *   1. POST /ivoice/api/phone-number/check-exists-reg-code
 *      body: {"phoneNumbers":["028..."]}
 *      → kiểm tra số đã được đăng ký chưa
 *
 *   2. GET /ivoice/api/phone-number/check-debt-charge?taxId=...
 *      → kiểm tra công nợ; trả về debt (số tiền)
 *
 *   3. POST /ivoice/api/booking-requests
 *      → tạo yêu cầu book; trả về id (requestId)
 *
 *   4. POST /ivoice/api/booking-requests/submit
 *      body: {"requestIds":[id]}
 *      → gửi duyệt; số loại "Bình thường" (typeNumber=99) tự duyệt ngay
 *
 * Dùng SM Bearer token (auth.get-sm-token-api).
 * Trước khi gọi, phải dùng ivoice.sm-search-phone để lấy danh sách số và
 * truyền items JSON theo đúng shape (phoneNumbers, price, typeNumber, isVoiceBrandName).
 */
@Component
public class SmIvoiceBookPhoneGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int TIMEOUT_SECONDS = 30;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    private static final Map<String, String> CITY_NAMES = Map.of(
            "8", "Thành phố Hồ Chí Minh",
            "4", "Thành phố Hà Nội"
    );

    @Override public String type()        { return "ivoice.sm-book-phone"; }
    @Override public String displayName() { return "Đăng ký số ĐT cố định — YCBS (SM v2 Booking)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "check-exists → check-debt → POST booking-requests → submit. " +
               "Tạo YCBS trên SM v2 portal cho số điện thoại cố định đã chọn từ ivoice.sm-search-phone.";
    }
    @Override public String signature() {
        return "POST /sm/v2/ivoice/api/booking-requests → POST .../submit";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("items").label("Danh sách số (JSON)").required()
                        .hint("[{\"phoneNumbers\":[\"02878...\"],\"price\":0,\"proposedPrice\":0,\"typeNumber\":99,\"isVoiceBrandName\":false}]"),
                ParamSpec.text("taxCode").label("Mã số thuế KH").required(),
                ParamSpec.text("customerName").label("Tên khách hàng").required(),
                ParamSpec.number("cityId").label("City ID (8=HCM, 4=HN)").defaultValue(8),
                ParamSpec.text("wardId").label("Ward ID").required()
                        .hint("vd: 1000009709 — lấy từ wardSelect.value"),
                ParamSpec.text("wardName").label("Tên phường/xã").required(),
                ParamSpec.text("street").label("Số nhà, tên đường").required(),
                ParamSpec.text("saleEmail").label("Email Sale").required()
                        .hint("vd: ThiTLH@fpt.com — dùng làm bookedBy + email booking"),
                ParamSpec.number("saleId").label("Sale ID trong SM").defaultValue(1000772803)
                        .hint("ID của Sale person trong SM — mặc định ThiTLH"),
                ParamSpec.number("departmentId").label("Department ID").defaultValue(6596)
                        .hint("ID phòng ban trong SM — mặc định DCSMN"),
                ParamSpec.text("divisionCode").label("Division Code").defaultValue("FTIDCSMN")
                        .hint("Mã chi nhánh trong SM"),
                ParamSpec.text("note").label("Ghi chú").defaultValue("")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken      = Params.requireString(p, "smToken");
        String itemsJson    = Params.requireString(p, "items");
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

        String cityName  = CITY_NAMES.getOrDefault(String.valueOf(cityId), "Thành phố Hồ Chí Minh");
        String bookedBy  = saleEmail.contains("@") ? saleEmail.split("@")[0] : saleEmail;
        String address   = street + ", " + wardName + ", " + cityName + ", Việt Nam";

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        // Parse items JSON
        JsonNode itemsNode;
        try {
            itemsNode = MAPPER.readTree(itemsJson);
            if (!itemsNode.isArray()) throw new IllegalArgumentException("items phải là JSON array");
        } catch (Exception e) {
            throw new GeneratorException("items JSON không hợp lệ: " + e.getMessage(), e);
        }

        // Collect all phoneNumbers for check-exists step
        List<String> allPhoneNumbers = new ArrayList<>();
        for (JsonNode item : itemsNode) {
            JsonNode phones = item.path("phoneNumbers");
            if (phones.isArray()) {
                phones.forEach(ph -> allPhoneNumbers.add(ph.asText()));
            }
        }
        trace(log, "Số điện thoại cần đăng ký: " + allPhoneNumbers);

        // ── Bước 1: check-exists-reg-code ───────────────────────────────────
        String checkExistsUrl = SM_BASE + "/ivoice/api/phone-number/check-exists-reg-code";
        ObjectNode checkBody = MAPPER.createObjectNode();
        ArrayNode phoneArr = checkBody.putArray("phoneNumbers");
        allPhoneNumbers.forEach(phoneArr::add);
        trace(log, "POST " + checkExistsUrl);
        JsonNode checkResp = postJson(client, smToken, checkExistsUrl, checkBody, log);
        JsonNode checkData = checkResp.path("data");
        // If any phone is already registered, the API returns a list; we just log
        if (checkData.isArray() && checkData.size() > 0) {
            trace(log, "⚠ Một số số đã tồn tại đăng ký: " + checkData);
        } else {
            trace(log, "✓ Các số chưa đăng ký — OK");
        }

        // ── Bước 2: check-debt-charge ────────────────────────────────────────
        String debtUrl = SM_BASE + "/ivoice/api/phone-number/check-debt-charge?taxId=" + taxCode;
        trace(log, "GET " + debtUrl);
        JsonNode debtResp = getJson(client, smToken, debtUrl, log);
        double debt = debtResp.path("data").path("totalMoney").asDouble(0);
        trace(log, "✓ Công nợ hiện tại: " + debt);

        // ── Bước 3: POST booking-requests — 1 call PER item (SM chỉ book 1 số/request) ──
        String bookUrl = SM_BASE + "/ivoice/api/booking-requests";
        List<Long> allRequestIds = new ArrayList<>();
        String firstRequestCode = "";
        JsonNode lastBookData = MAPPER.nullNode();

        for (int idx = 0; idx < itemsNode.size(); idx++) {
            JsonNode rawItem = itemsNode.get(idx);
            // Sanitize: BrandName giữ nguyên price (giá bán); số thường chỉ bỏ price khi = 0 (1800),
            // giữ lại price khi > 0 (1900 typeNumber=99 có price thực như 20_000_000).
            com.fasterxml.jackson.databind.node.ObjectNode itemObj = rawItem.deepCopy();
            if (!itemObj.path("isVoiceBrandName").asBoolean(false)
                    && itemObj.path("price").asLong(0) == 0) {
                itemObj.remove("price");
            }

            ObjectNode bookBody = MAPPER.createObjectNode();
            ArrayNode singleItem = bookBody.putArray("items");
            singleItem.add(itemObj);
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

            String itemPhone = itemObj.path("phoneNumbers").isArray() && itemObj.path("phoneNumbers").size() > 0
                    ? itemObj.path("phoneNumbers").get(0).asText("?") : "?";
            trace(log, "POST " + bookUrl + " [" + (idx+1) + "/" + itemsNode.size() + "] số=" + itemPhone);
            JsonNode bookResp = postJson(client, smToken, bookUrl, bookBody, log);
            boolean bookSuccess = bookResp.path("success").asBoolean(true);
            JsonNode bookData = bookResp.path("data");
            lastBookData = bookData;

            if (!bookSuccess) {
                String apiMsg = bookResp.path("message").asText(bookData.path("message").asText(""));
                String errDetail = apiMsg.isBlank() ? bookResp.toString() : apiMsg;
                trace(log, "✗ Booking thất bại cho " + itemPhone + ": " + errDetail);
                continue;
            }

            // Extract requestId — handle object hoặc array
            long requestId = extractId(bookData);
            String requestCode = extractCode(bookData, bookResp);
            if (idx == 0) firstRequestCode = requestCode;
            if (requestId > 0) allRequestIds.add(requestId);
            trace(log, "✓ Booking " + itemPhone + " → requestId=" + requestId + " " + requestCode);
        }

        long requestId = allRequestIds.isEmpty() ? 0 : allRequestIds.get(0);
        String requestCode = firstRequestCode;
        trace(log, "✓ Tạo YCBS thành công: ids=" + allRequestIds + " phones=" + allPhoneNumbers);

        // Fallback: nếu không parse được requestId từ response, tìm YCBS mới nhất theo phone
        if (allRequestIds.isEmpty() && !allPhoneNumbers.isEmpty()) {
            trace(log, "⚠ requestId=0 cho tất cả items — thử tìm YCBS mới tạo theo phone…");
            BookingLookup lookup = searchRecentBookingByPhone(client, smToken, allPhoneNumbers, log);
            if (lookup.requestId > 0) {
                requestId = lookup.requestId;
                if (requestCode.isBlank()) requestCode = lookup.requestCode;
                allRequestIds.add(requestId);
                trace(log, "✓ Fallback tìm được requestId=" + requestId + " requestCode=" + requestCode);
            } else {
                trace(log, "⚠ Không tìm được YCBS — kiểm tra SM portal để xác nhận YCBS");
            }
        }

        // ── Bước 4: submit TẤT CẢ requestIds cùng lúc ──────────────────────
        JsonNode submitResp = null;
        if (!allRequestIds.isEmpty()) {
            String submitUrl = SM_BASE + "/ivoice/api/booking-requests/submit";
            ObjectNode submitBody = MAPPER.createObjectNode();
            ArrayNode requestIdsNode = submitBody.putArray("requestIds");
            allRequestIds.forEach(requestIdsNode::add);
            trace(log, "POST " + submitUrl + " requestIds=" + allRequestIds);
            submitResp = postJson(client, smToken, submitUrl, submitBody, log);
            trace(log, "✓ Submit thành công: " + submitResp.path("data"));
        } else {
            trace(log, "⚠ Bỏ qua submit vì không có requestId — kiểm tra SM portal để xác nhận YCBS");
        }

        return GenerationResult.builder(type())
                .put("requestId", requestId)
                .put("requestIds", allRequestIds)
                .put("requestCode", requestCode)
                .put("phoneNumbers", allPhoneNumbers)
                .put("debt", debt)
                .put("bookResponse", lastBookData)
                .put("submitResponse", submitResp != null ? submitResp.path("data") : null)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private JsonNode postJson(HttpClient client, String smToken, String url, Object body, List<String> log) {
        String json;
        try { json = MAPPER.writeValueAsString(body); }
        catch (Exception e) { throw new GeneratorException("Serialize lỗi", e); }

        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Content-Type", "application/json")
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .header("x-skip-toast", "true")
                .POST(HttpRequest.BodyPublishers.ofString(json))
                .build();
        return execute(client, request, url, log);
    }

    private JsonNode getJson(HttpClient client, String smToken, String url, List<String> log) {
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .GET().build();
        return execute(client, request, url, log);
    }

    private JsonNode execute(HttpClient client, HttpRequest request, String url, List<String> log) {
        HttpResponse<String> response;
        try {
            response = client.send(request, HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            throw new GeneratorException("Không kết nối được SM API: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e);
        }
        trace(log, "-> HTTP " + response.statusCode() + " body: " + truncate(response.body(), 400));
        if (response.statusCode() / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(response.statusCode());
            throw new GeneratorException("SM API HTTP " + response.statusCode() + " tại " + url + ": " + response.body(),
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }
        JsonNode parsed = parseQuietly(response.body());
        if (parsed == null) {
            throw new GeneratorException("SM API trả về non-JSON: " + response.body());
        }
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

    private record BookingLookup(long requestId, String requestCode) {}

    private BookingLookup searchRecentBookingByPhone(HttpClient client, String smToken,
                                                      List<String> phones, List<String> log) {
        String url = SM_BASE + "/ivoice/api/booking-requests?page=1&pageSize=20";
        trace(log, "GET " + url + " (fallback search by phone=" + phones + ")");
        try {
            HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                    .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + smToken)
                    .header("Origin", "https://ftms-stag.fpt.net")
                    .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                    .GET().build();
            HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
            trace(log, "-> HTTP " + resp.statusCode());
            if (resp.statusCode() / 100 != 2) return new BookingLookup(0, "");
            JsonNode root = MAPPER.readTree(resp.body());
            JsonNode data = root.path("data");
            JsonNode rows = data.isArray() ? data : data.path("items");
            if (!rows.isArray()) return new BookingLookup(0, "");
            for (JsonNode row : rows) {
                long rowId = row.path("id").asLong(0);
                if (rowId == 0) continue;
                if (phoneMatchesRow(row, phones)) {
                    String code = row.path("requestCode").asText("");
                    trace(log, "✓ Khớp phone → requestId=" + rowId + " code=" + code);
                    return new BookingLookup(rowId, code);
                }
            }
            trace(log, "⚠ Không tìm được YCBS khớp trong 20 record gần nhất");
        } catch (Exception e) {
            trace(log, "⚠ searchRecentBookingByPhone lỗi: " + e.getMessage());
        }
        return new BookingLookup(0, "");
    }

    private boolean phoneMatchesRow(JsonNode row, List<String> phones) {
        JsonNode items = row.path("items");
        if (items.isArray()) {
            for (JsonNode item : items) {
                JsonNode phonesNode = item.path("phoneNumbers");
                if (phonesNode.isArray()) {
                    for (JsonNode ph : phonesNode) {
                        if (phones.contains(ph.asText())) return true;
                    }
                }
                if (phones.contains(item.path("phoneNumber").asText(""))) return true;
            }
        }
        return phones.contains(row.path("phoneNumber").asText(""));
    }

    private long extractId(JsonNode data) {
        if (data.isArray() && data.size() > 0) data = data.get(0);
        return data.path("id").asLong(data.path("requestId").asLong(
                data.path("bookingId").asLong(data.path("bookingRequestId").asLong(0))));
    }

    private String extractCode(JsonNode data, JsonNode root) {
        if (data.isArray() && data.size() > 0) data = data.get(0);
        return data.path("requestCode").asText(data.path("code").asText(root.path("message").asText("")));
    }

    private String truncate(String s, int max) {
        if (s == null) return "null";
        return s.length() > max ? s.substring(0, max) + "…" : s;
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
