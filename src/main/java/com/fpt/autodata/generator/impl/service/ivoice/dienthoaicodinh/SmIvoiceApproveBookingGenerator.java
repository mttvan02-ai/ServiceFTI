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
 * Duyệt YCBS booking số từ phía GĐ/Manager qua SM v2 API (không cần Selenium).
 *
 * Thử lần lượt các endpoint (chưa có network capture chính xác):
 *   1. POST /ivoice/api/booking-requests/accept     {"requestIds":[id]}
 *   2. POST /ivoice/api/booking-requests/{id}/accept (REST style)
 *   3. POST /ivoice/api/booking-requests/confirm    {"requestIds":[id]}
 *   4. PUT  /ivoice/api/booking-requests/{id}       {"status":8}
 *
 * Sau mỗi lần thử: GET /booking-requests/{id} để kiểm tra status == 8 / acceptDate != null.
 * Dùng SM Bearer token của GĐ/Manager (người có quyền duyệt YCBS), không phải Sale token.
 */
@Component
public class SmIvoiceApproveBookingGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int    TIMEOUT  = 20;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    @Override public String type()        { return "ivoice.sm-approve-booking"; }
    @Override public String displayName() { return "Duyệt YCBS booking số — GĐ token (SM v2)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "Thử accept/confirm/put booking-request theo id dùng GĐ SM token. " +
               "Thử nhiều endpoint vì chưa có network capture chính xác.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token (GĐ/Manager)").required()
                        .hint("lấy qua auth.get-sm-token-api với tài khoản GĐ, vd DuyVM4@fpt.com"),
                ParamSpec.number("requestId").label("YCBS Request ID").required()
                        .hint("id từ POST /booking-requests response"),
                ParamSpec.text("note").label("Ghi chú duyệt").defaultValue("Duyệt YCBS tự động")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken  = Params.requireString(p, "smToken");
        long   requestId = Params.optInt(p, "requestId", 0);
        if (requestId == 0) throw new GeneratorException("requestId là bắt buộc");
        String note = Params.optString(p, "note", "Duyệt YCBS tự động");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT)).build();

        // Body chung cho các POST endpoint
        ObjectNode bodyWithIds = MAPPER.createObjectNode();
        ArrayNode idsArr = bodyWithIds.putArray("requestIds");
        idsArr.add(requestId);
        bodyWithIds.put("note", note);

        // Body cho PUT với status=8
        ObjectNode bodyStatus8 = MAPPER.createObjectNode();
        bodyStatus8.put("status", 8);
        bodyStatus8.put("note", note);

        // Thử endpoint theo thứ tự ưu tiên
        record Attempt(String method, String url, Object body) {}
        List<Attempt> attempts = List.of(
            new Attempt("POST", SM_BASE + "/ivoice/api/booking-requests/accept",   bodyWithIds),
            new Attempt("POST", SM_BASE + "/ivoice/api/booking-requests/" + requestId + "/accept", bodyWithIds),
            new Attempt("POST", SM_BASE + "/ivoice/api/booking-requests/confirm",  bodyWithIds),
            new Attempt("PUT",  SM_BASE + "/ivoice/api/booking-requests/" + requestId, bodyStatus8)
        );

        boolean approved = false;
        String usedEndpoint = null;

        for (Attempt attempt : attempts) {
            trace(log, attempt.method() + " " + attempt.url());
            try {
                String json = MAPPER.writeValueAsString(attempt.body());
                HttpRequest.Builder builder = HttpRequest.newBuilder()
                        .uri(URI.create(attempt.url()))
                        .timeout(Duration.ofSeconds(TIMEOUT))
                        .header("Accept", "application/json, text/plain, */*")
                        .header("Authorization", "Bearer " + smToken)
                        .header("Content-Type", "application/json")
                        .header("Origin", "https://ftms-stag.fpt.net")
                        .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                        .header("x-skip-toast", "true");
                if ("PUT".equals(attempt.method())) {
                    builder.PUT(HttpRequest.BodyPublishers.ofString(json));
                } else {
                    builder.POST(HttpRequest.BodyPublishers.ofString(json));
                }
                HttpResponse<String> resp = client.send(builder.build(), HttpResponse.BodyHandlers.ofString());
                trace(log, "-> HTTP " + resp.statusCode() + " body: " + truncate(resp.body(), 300));

                if (resp.statusCode() == 404 || resp.statusCode() == 405) {
                    trace(log, "⚠ Endpoint không tồn tại — thử tiếp");
                    continue;
                }

                // Với HTTP 2xx → kiểm tra booking status
                if (resp.statusCode() / 100 == 2) {
                    usedEndpoint = attempt.url();
                    // Kiểm tra status qua GET
                    approved = checkApproved(client, smToken, requestId, log);
                    if (approved) {
                        trace(log, "✓ Duyệt thành công qua " + attempt.url());
                        break;
                    }
                    trace(log, "⚠ HTTP 2xx nhưng status chưa approved — thử endpoint tiếp");
                } else {
                    // HTTP 4xx/5xx khác 404/405 → log và thử tiếp
                    trace(log, "⚠ HTTP " + resp.statusCode() + " — thử endpoint tiếp");
                }
            } catch (Exception e) {
                trace(log, "⚠ Exception: " + e.getMessage() + " — thử tiếp");
            }
        }

        if (!approved) {
            // Kiểm tra lại status lần cuối (có thể endpoint trả 4xx nhưng vẫn duyệt?)
            approved = checkApproved(client, smToken, requestId, log);
        }

        return GenerationResult.builder(type())
                .put("approved", approved)
                .put("requestId", requestId)
                .put("usedEndpoint", usedEndpoint)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private boolean checkApproved(HttpClient client, String smToken, long requestId, List<String> log) {
        String url = SM_BASE + "/ivoice/api/booking-requests/" + requestId;
        trace(log, "GET " + url + " (kiểm tra status)");
        try {
            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(url)).timeout(Duration.ofSeconds(TIMEOUT))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + smToken)
                    .GET().build();
            HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
            trace(log, "-> HTTP " + resp.statusCode() + " body: " + truncate(resp.body(), 300));
            if (resp.statusCode() / 100 == 2) {
                JsonNode root = MAPPER.readTree(resp.body());
                JsonNode data = root.path("data");
                if (data.isArray() && data.size() > 0) data = data.get(0);
                int status = data.path("status").asInt(-1);
                String acceptDate = data.path("acceptDate").asText("");
                boolean ok = status == 8 || (!acceptDate.isBlank() && !acceptDate.equals("null"));
                trace(log, "status=" + status + " acceptDate=" + acceptDate + " → approved=" + ok);
                return ok;
            }
        } catch (Exception e) {
            trace(log, "checkApproved lỗi: " + e.getMessage());
        }
        return false;
    }

    private String truncate(String s, int max) {
        if (s == null) return "null";
        return s.length() > max ? s.substring(0, max) + "…" : s;
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
