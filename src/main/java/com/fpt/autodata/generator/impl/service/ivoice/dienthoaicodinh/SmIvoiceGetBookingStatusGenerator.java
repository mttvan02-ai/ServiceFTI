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
 * Poll trạng thái YCBS (booking-requests) theo requestCode.
 * GET /sm/v2/ivoice/api/booking-requests?page=1&pageSize=50 → tìm theo requestCode.
 * Trả approved=true khi acceptDate != null.
 * Số loại "Bình thường" (typeNumber=99) tự duyệt ngay sau submit.
 */
@Component
public class SmIvoiceGetBookingStatusGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int TIMEOUT_SECONDS = 20;

    @Override public String type()        { return "ivoice.sm-booking-status"; }
    @Override public String displayName() { return "Kiểm tra trạng thái YCBS booking số (SM v2)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "GET /sm/v2/ivoice/api/booking-requests → tìm YCBS theo requestCode → trả approved + phoneNumbers.";
    }
    @Override public String signature() {
        return "GET /sm/v2/ivoice/api/booking-requests?page=1&pageSize=50";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required(),
                ParamSpec.number("requestId").label("Request ID (ưu tiên)").defaultValue(0)
                        .hint("ID số từ booking response — dùng GET /booking-requests/{id} trực tiếp"),
                ParamSpec.text("requestCode").label("Mã YCBS (fallback)").defaultValue("")
                        .hint("vd YCBS24685 — chỉ dùng khi không có requestId"),
                ParamSpec.number("pageSize").label("PageSize tìm kiếm").defaultValue(50)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken     = Params.requireString(p, "smToken");
        long   requestId   = Params.optInt(p, "requestId", 0);
        String requestCode = Params.optString(p, "requestCode", "");
        int    pageSize    = (int) Params.optInt(p, "pageSize", 50);

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        JsonNode found = null;

        // ── Ưu tiên: GET trực tiếp theo requestId ───────────────────────────
        if (requestId > 0) {
            String url = SM_BASE + "/ivoice/api/booking-requests/" + requestId;
            trace(log, "GET " + url + " (direct by id)");
            HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                    .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + smToken)
                    .header("Origin", "https://ftms-stag.fpt.net")
                    .header("Referer", "https://ftms-stag.fpt.net/")
                    .GET().build();
            try {
                HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
                trace(log, "-> HTTP " + resp.statusCode());
                if (resp.statusCode() / 100 == 2) {
                    JsonNode root = MAPPER.readTree(resp.body());
                    JsonNode data = root.path("data");
                    // GET-by-id trả object đơn hoặc array; thử cả hai
                    if (data.isObject() && data.has("id")) {
                        found = data;
                    } else if (data.isArray() && data.size() > 0) {
                        found = data.get(0);
                    }
                    if (found != null) {
                        requestCode = found.path("requestCode").asText(requestCode);
                        trace(log, "✓ Found by id=" + requestId + " requestCode=" + requestCode);
                    }
                }
            } catch (Exception e) {
                trace(log, "⚠ GET-by-id lỗi: " + e.getMessage() + " — fallback sang list search");
            }
        }

        // ── Fallback: search theo requestCode trong danh sách ───────────────
        if (found == null) {
            String url = SM_BASE + "/ivoice/api/booking-requests?page=1&pageSize=" + pageSize;
            trace(log, "GET " + url + " (search by requestCode=" + requestCode + ")");
            HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                    .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + smToken)
                    .header("Origin", "https://ftms-stag.fpt.net")
                    .header("Referer", "https://ftms-stag.fpt.net/")
                    .GET().build();
            try {
                HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() / 100 != 2) {
                    HttpStatus st = HttpStatus.resolve(resp.statusCode());
                    throw new GeneratorException("HTTP " + resp.statusCode() + ": " + resp.body(),
                            st != null ? st : HttpStatus.BAD_GATEWAY, null);
                }
                JsonNode root = MAPPER.readTree(resp.body());
                JsonNode data = root.path("data");
                JsonNode rows = data.isArray() ? data : data.path("items");
                if (rows.isArray()) {
                    for (JsonNode row : rows) {
                        boolean matchCode = !requestCode.isBlank() &&
                                requestCode.equalsIgnoreCase(row.path("requestCode").asText(""));
                        boolean matchId   = requestId > 0 && row.path("id").asLong(0) == requestId;
                        if (matchCode || matchId) { found = row; break; }
                    }
                    if (found == null) {
                        trace(log, "⚠ Không tìm thấy trong " + rows.size() + " records (page1)");
                    }
                }
            } catch (GeneratorException e) {
                throw e;
            } catch (Exception e) {
                throw new GeneratorException("Không kết nối SM: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e);
            }
        }

        boolean approved = false;
        String phoneNumbers = "";
        String statusLabel = "Không tìm thấy";
        int status = -1;

        if (found != null) {
            String acceptDate = found.path("acceptDate").asText("");
            status = found.path("status").asInt(-1);
            statusLabel = found.path("statusLabel").asText("");
            phoneNumbers = found.path("phoneNumbers").asText("");
            if (requestCode.isBlank()) requestCode = found.path("requestCode").asText("");
            approved = (!acceptDate.isBlank() && !acceptDate.equals("null")) || status == 8;
            trace(log, "✓ " + requestCode + " → status=" + status + "(" + statusLabel
                    + ") acceptDate=" + acceptDate + " approved=" + approved);
        }

        return GenerationResult.builder(type())
                .put("approved", approved)
                .put("requestId", requestId)
                .put("requestCode", requestCode)
                .put("status", status)
                .put("statusLabel", statusLabel)
                .put("phoneNumbers", phoneNumbers)
                .put("booking", found != null ? MAPPER.convertValue(found, Object.class) : null)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
