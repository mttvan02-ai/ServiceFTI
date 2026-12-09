package com.fpt.autodata.generator.impl.service.ivoice.dienthoaicodinh;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
 * Tìm số điện thoại cố định có sẵn trong kho qua SM v2 booking API.
 *
 * Captured live 2026-12-08:
 *   GET /sm/v2/ivoice/api/phone-number/search-phone-number
 *       ?serviceType=1&location=8&phoneNumberStatus=0&page=1&pageSize=50
 *
 * Response: { "data": { "total": N, "items": [ { "phoneNumber", "price",
 *   "typeNumber", "typeNumberName", "isVoiceBrandName", "phoneNumberStatus" } ] } }
 *
 * Dùng SM Bearer token (auth.get-sm-token-api) — KHÔNG dùng cookie IVOICE.
 * Kết quả đưa vào ivoice.sm-book-phone để tạo YCBS trên SM portal.
 */
@Component
public class SmIvoiceSearchPhoneGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int TIMEOUT_SECONDS = 20;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    @Override public String type()        { return "ivoice.sm-search-phone"; }
    @Override public String displayName() { return "Tìm số ĐT cố định trong kho (SM v2 Booking)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "GET /sm/v2/ivoice/api/phone-number/search-phone-number — liệt kê số ĐT cố định " +
               "còn trong kho theo vùng miền, dùng SM Bearer token. Kết quả đưa vào ivoice.sm-book-phone.";
    }
    @Override public String signature() {
        return "GET " + SM_BASE + "/ivoice/api/phone-number/search-phone-number";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.enumOf("location", List.of("8", "4"))
                        .label("Vùng miền").defaultValue("8")
                        .hint("8 = HCM, 4 = HN"),
                ParamSpec.text("serviceType").label("Loại dịch vụ").defaultValue("1")
                        .hint("1 = Điện thoại cố định"),
                ParamSpec.text("prefix").label("Lọc đầu số").defaultValue("")
                        .hint("Nhập đầu số để lọc, vd: 028; để trống = tất cả"),
                ParamSpec.number("page").label("Trang").defaultValue(1),
                ParamSpec.number("pageSize").label("Số lượng / trang").defaultValue(25)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken    = Params.requireString(p, "smToken");
        String location   = Params.optString(p, "location", "8");
        String serviceType = Params.optString(p, "serviceType", "1");
        String prefix     = Params.optString(p, "prefix", "");
        int    page       = (int) Params.optInt(p, "page", 1);
        int    pageSize   = (int) Params.optInt(p, "pageSize", 25);

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        StringBuilder url = new StringBuilder(SM_BASE)
                .append("/ivoice/api/phone-number/search-phone-number")
                .append("?serviceType=").append(serviceType)
                .append("&location=").append(location)
                .append("&phoneNumberStatus=0")
                .append("&page=").append(page)
                .append("&pageSize=").append(pageSize);
        if (prefix != null && !prefix.isBlank()) {
            url.append("&prefix=").append(prefix);
        }

        trace(log, "GET " + url);
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url.toString()))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .GET().build();

        HttpResponse<String> response;
        try {
            response = client.send(request, HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            throw new GeneratorException("Không kết nối được SM API: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e);
        }
        trace(log, "-> HTTP " + response.statusCode());
        // Log raw response (truncated) để debug khi cần
        String rawBody = response.body();
        trace(log, "raw response (500 chars): " + (rawBody.length() > 500 ? rawBody.substring(0, 500) + "…" : rawBody));
        if (response.statusCode() / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(response.statusCode());
            throw new GeneratorException("SM API HTTP " + response.statusCode() + ": " + rawBody,
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }

        JsonNode root = parseQuietly(rawBody);
        JsonNode data = root != null ? root.path("data") : MAPPER.createObjectNode();
        // API trả data = array trực tiếp (không phải {items:[...],total:N})
        JsonNode items;
        int total;
        if (data.isArray()) {
            items = data;
            total = data.size() > 0 ? data.get(0).path("totalRecord").asInt(data.size()) : 0;
        } else {
            items = data.path("items");
            total = data.path("total").asInt(items.isArray() ? items.size() : 0);
        }
        trace(log, "Tìm thấy " + total + " số ĐT cố định trong kho");
        JsonNode rawSample = items.isArray() && items.size() > 0
                ? items.get(Math.min(2, items.size() - 1)) : MAPPER.createObjectNode();
        // Log to stdout for debug — xem field nào có thể dùng để lọc
        if (items.isArray() && items.size() > 0) {
            System.out.println("[DEBUG search-phone] phone[0]=" + items.get(0));
            System.out.println("[DEBUG search-phone] phone[1]=" + (items.size() > 1 ? items.get(1) : "n/a"));
        }

        return GenerationResult.builder(type())
                .put("phones", items)
                .put("total", total)
                .put("rawSample", rawSample)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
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
