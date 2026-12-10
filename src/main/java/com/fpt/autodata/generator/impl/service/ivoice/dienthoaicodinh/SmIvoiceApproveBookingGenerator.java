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
 * Captured live 2026-12-10: cùng endpoint POST /booking-requests/submit nhưng
 * dùng SM Bearer token của GĐ/Manager (FTIIVO.ADMIN) thì SM hiểu là "duyệt",
 * không phải "gửi duyệt" như khi Sale gọi.
 *
 * Flow:
 *   POST /ivoice/api/booking-requests/submit  {"requestIds":[id]}  — GĐ token
 *   → GET  /ivoice/api/booking-requests?searchField=requestCode&searchValue=... — kiểm tra status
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
        return "POST /booking-requests/submit với SM Bearer token của GĐ/Manager để duyệt YCBS. " +
               "Cùng endpoint với bước 'gửi duyệt' nhưng dùng token GĐ thì SM hiểu là phê duyệt.";
    }
    @Override public String signature() {
        return "POST /sm/v2/ivoice/api/booking-requests/submit (GĐ token)";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token (GĐ/Manager)").required()
                        .hint("lấy qua auth.get-sm-token-api với tài khoản GĐ, vd DuyVM4@fpt.com"),
                ParamSpec.number("requestId").label("YCBS Request ID").required()
                        .hint("id từ POST /booking-requests response"),
                ParamSpec.text("requestCode").label("Mã YCBS (để check status)").defaultValue("")
                        .hint("vd YCBS24687 — dùng để verify sau khi submit")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken    = Params.requireString(p, "smToken");
        long   requestId  = Params.optInt(p, "requestId", 0);
        if (requestId == 0) throw new GeneratorException("requestId là bắt buộc");
        String requestCode = Params.optString(p, "requestCode", "");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT)).build();

        // POST /booking-requests/submit với GĐ token = duyệt YCBS
        String submitUrl = SM_BASE + "/ivoice/api/booking-requests/submit";
        ObjectNode body = MAPPER.createObjectNode();
        ArrayNode idsArr = body.putArray("requestIds");
        idsArr.add(requestId);

        trace(log, "POST " + submitUrl + " requestId=" + requestId + " (GĐ token = duyệt)");
        String json;
        try { json = MAPPER.writeValueAsString(body); }
        catch (Exception e) { throw new GeneratorException("Serialize lỗi", e); }

        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(submitUrl))
                .timeout(Duration.ofSeconds(TIMEOUT))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Content-Type", "application/json")
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .header("x-skip-toast", "true")
                .POST(HttpRequest.BodyPublishers.ofString(json))
                .build();

        HttpResponse<String> resp;
        try { resp = client.send(request, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { throw new GeneratorException("Không kết nối được SM API: " + e.getMessage(), e); }

        trace(log, "-> HTTP " + resp.statusCode() + " body: " + truncate(resp.body(), 400));

        if (resp.statusCode() / 100 != 2) {
            throw new GeneratorException("SM API HTTP " + resp.statusCode() + ": " + resp.body());
        }

        // Verify status qua GET danh sách (cùng pattern SmIvoiceGetBookingStatusGenerator)
        boolean approved = false;
        String phoneNumbers = "";
        String statusLabel = "";

        // Thử GET trực tiếp theo id trước
        String getUrl = SM_BASE + "/ivoice/api/booking-requests/" + requestId;
        trace(log, "GET " + getUrl + " (kiểm tra status sau submit)");
        try {
            HttpRequest getReq = HttpRequest.newBuilder()
                    .uri(URI.create(getUrl)).timeout(Duration.ofSeconds(TIMEOUT))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + smToken)
                    .header("Origin", "https://ftms-stag.fpt.net")
                    .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                    .GET().build();
            HttpResponse<String> getResp = client.send(getReq, HttpResponse.BodyHandlers.ofString());
            trace(log, "-> HTTP " + getResp.statusCode() + " body: " + truncate(getResp.body(), 400));
            if (getResp.statusCode() / 100 == 2) {
                JsonNode root = MAPPER.readTree(getResp.body());
                JsonNode data = root.path("data");
                if (data.isArray() && data.size() > 0) data = data.get(0);
                int status = data.path("status").asInt(-1);
                String acceptDate = data.path("acceptDate").asText("");
                statusLabel = data.path("statusName").asText(String.valueOf(status));
                approved = status == 8 || (!acceptDate.isBlank() && !acceptDate.equals("null"));
                // Lấy danh sách số đã duyệt
                JsonNode phonesNode = data.path("items");
                if (phonesNode.isArray()) {
                    List<String> pns = new ArrayList<>();
                    for (JsonNode it : phonesNode) {
                        JsonNode pnArr = it.path("phoneNumbers");
                        if (pnArr.isArray()) pnArr.forEach(ph -> pns.add(ph.asText()));
                        else { String pn = it.path("phoneNumber").asText(""); if (!pn.isBlank()) pns.add(pn); }
                    }
                    phoneNumbers = String.join(",", pns);
                }
                trace(log, "status=" + status + " acceptDate=" + acceptDate + " → approved=" + approved
                        + " phones=" + phoneNumbers);
            }
        } catch (Exception e) {
            trace(log, "GET check lỗi: " + e.getMessage());
        }

        // Fallback: tìm theo requestCode nếu GET theo id không có data
        if (!approved && !requestCode.isBlank()) {
            String listUrl = SM_BASE + "/ivoice/api/booking-requests"
                    + "?searchField=requestCode&searchValue=" + requestCode + "&page=1&pageSize=1&dateFrom=&dateTo=";
            trace(log, "GET " + listUrl + " (fallback tìm theo requestCode)");
            try {
                HttpRequest lReq = HttpRequest.newBuilder()
                        .uri(URI.create(listUrl)).timeout(Duration.ofSeconds(TIMEOUT))
                        .header("Accept", "application/json, text/plain, */*")
                        .header("Authorization", "Bearer " + smToken)
                        .header("Origin", "https://ftms-stag.fpt.net")
                        .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                        .GET().build();
                HttpResponse<String> lResp = client.send(lReq, HttpResponse.BodyHandlers.ofString());
                trace(log, "-> HTTP " + lResp.statusCode() + " body: " + truncate(lResp.body(), 400));
                if (lResp.statusCode() / 100 == 2) {
                    JsonNode root = MAPPER.readTree(lResp.body());
                    JsonNode items = root.path("data").path("items");
                    if (items.isArray() && items.size() > 0) {
                        JsonNode item = items.get(0);
                        int status = item.path("status").asInt(-1);
                        String acceptDate = item.path("acceptDate").asText("");
                        statusLabel = item.path("statusName").asText(String.valueOf(status));
                        approved = status == 8 || (!acceptDate.isBlank() && !acceptDate.equals("null"));
                        trace(log, "list status=" + status + " → approved=" + approved);
                    }
                }
            } catch (Exception e) {
                trace(log, "list check lỗi: " + e.getMessage());
            }
        }

        if (approved) trace(log, "✓ YCBS id=" + requestId + " đã được duyệt");
        else trace(log, "⚠ Submit thành công (HTTP " + resp.statusCode() + ") nhưng status chưa 'approved' — có thể cần chờ thêm");

        return GenerationResult.builder(type())
                .put("approved", approved)
                .put("requestId", requestId)
                .put("requestCode", requestCode)
                .put("statusLabel", statusLabel)
                .put("phoneNumbers", phoneNumbers)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private String truncate(String s, int max) {
        if (s == null) return "null";
        return s.length() > max ? s.substring(0, max) + "…" : s;
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
