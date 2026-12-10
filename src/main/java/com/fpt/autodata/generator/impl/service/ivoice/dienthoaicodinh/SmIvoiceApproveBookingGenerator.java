package com.fpt.autodata.generator.impl.service.ivoice.dienthoaicodinh;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
 * Captured live 2026-12-10: approvalId == bookingRequestId (cùng số).
 *   POST /ivoice/api/booking-request-approvals/{requestId}/approve   body: {}
 *   → verify GET /ivoice/api/booking-requests/{requestId}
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
        return "POST /booking-request-approvals/{requestId}/approve {} — duyệt YCBS booking số, " +
               "approvalId = requestId (captured live). Verify qua GET /booking-requests/{id}.";
    }
    @Override public String signature() {
        return "POST /sm/v2/ivoice/api/booking-request-approvals/{id}/approve";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token (GĐ/Manager)").required()
                        .hint("lấy qua auth.get-sm-token-api với tài khoản GĐ, vd DuyVM4@fpt.com"),
                ParamSpec.number("requestId").label("YCBS Request ID").required()
                        .hint("id từ POST /booking-requests response"),
                ParamSpec.text("requestCode").label("Mã YCBS (để verify)").defaultValue("")
                        .hint("vd YCBS24687 — dùng để kiểm tra sau khi duyệt")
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

        boolean approved = false;
        String phoneNumbers = "";
        String statusLabel = "";

        // approvalId == requestId (captured live 2026-12-10: cùng số)
        String approveUrl = SM_BASE + "/ivoice/api/booking-request-approvals/" + requestId + "/approve";
        trace(log, "POST " + approveUrl + " body={}");
        boolean called = false;
        try {
            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(approveUrl))
                    .timeout(Duration.ofSeconds(TIMEOUT))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + smToken)
                    .header("Content-Type", "application/json")
                    .header("Origin", "https://ftms-stag.fpt.net")
                    .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                    .header("x-skip-toast", "true")
                    .POST(HttpRequest.BodyPublishers.ofString("{}"))
                    .build();
            HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
            trace(log, "-> HTTP " + resp.statusCode() + " body: " + truncate(resp.body(), 400));
            called = resp.statusCode() / 100 == 2;
            if (called) trace(log, "✓ Gửi approve thành công");
            else trace(log, "⚠ HTTP " + resp.statusCode());
        } catch (Exception e) {
            trace(log, "⚠ Exception: " + e.getMessage());
        }

        // Verify status
        CheckResult cr = checkStatus(client, smToken, requestId, requestCode, log);
        approved = cr.approved;
        phoneNumbers = cr.phoneNumbers;
        statusLabel = cr.statusLabel;

        if (approved) trace(log, "✓ YCBS id=" + requestId + " đã được duyệt");
        else if (called) trace(log, "⚠ Đã gọi approve nhưng status chưa approved — có thể cần chờ thêm vài giây");
        else trace(log, "✗ Gọi approve thất bại");

        return GenerationResult.builder(type())
                .put("approved", approved)
                .put("requestId", requestId)
                .put("requestCode", requestCode)
                .put("statusLabel", statusLabel)
                .put("phoneNumbers", phoneNumbers)
                .put("called", called)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private record CheckResult(boolean approved, String phoneNumbers, String statusLabel) {}

    private CheckResult checkStatus(HttpClient client, String smToken, long requestId, String requestCode, List<String> log) {
        // Thử GET theo id trước
        String getUrl = SM_BASE + "/ivoice/api/booking-requests/" + requestId;
        trace(log, "GET " + getUrl + " (verify)");
        try {
            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(getUrl)).timeout(Duration.ofSeconds(TIMEOUT))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + smToken)
                    .header("Origin", "https://ftms-stag.fpt.net")
                    .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                    .GET().build();
            HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
            trace(log, "-> HTTP " + resp.statusCode() + " body: " + truncate(resp.body(), 400));
            if (resp.statusCode() / 100 == 2) {
                JsonNode root = MAPPER.readTree(resp.body());
                JsonNode data = root.path("data");
                if (data.isArray() && !data.isEmpty()) data = data.get(0);
                int status = data.path("status").asInt(-1);
                String acceptDate = data.path("acceptDate").asText("");
                String sLabel = data.path("statusName").asText(String.valueOf(status));
                boolean ok = status == 8 || (!acceptDate.isBlank() && !acceptDate.equals("null"));
                String phones = extractPhones(data);
                trace(log, "status=" + status + " acceptDate=" + acceptDate + " → approved=" + ok + " phones=" + phones);
                return new CheckResult(ok, phones, sLabel);
            }
        } catch (Exception e) {
            trace(log, "checkStatus GET lỗi: " + e.getMessage());
        }

        // Fallback tìm theo requestCode
        if (!requestCode.isBlank()) {
            String listUrl = SM_BASE + "/ivoice/api/booking-requests"
                    + "?searchField=requestCode&searchValue=" + requestCode + "&page=1&pageSize=1&dateFrom=&dateTo=";
            trace(log, "GET " + listUrl + " (fallback by code)");
            try {
                HttpRequest req = HttpRequest.newBuilder()
                        .uri(URI.create(listUrl)).timeout(Duration.ofSeconds(TIMEOUT))
                        .header("Accept", "application/json, text/plain, */*")
                        .header("Authorization", "Bearer " + smToken)
                        .header("Origin", "https://ftms-stag.fpt.net")
                        .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                        .GET().build();
                HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() / 100 == 2) {
                    JsonNode root = MAPPER.readTree(resp.body());
                    JsonNode items = root.path("data").path("items");
                    if (items.isArray() && !items.isEmpty()) {
                        JsonNode item = items.get(0);
                        int status = item.path("status").asInt(-1);
                        String acceptDate = item.path("acceptDate").asText("");
                        String sLabel = item.path("statusName").asText(String.valueOf(status));
                        boolean ok = status == 8 || (!acceptDate.isBlank() && !acceptDate.equals("null"));
                        trace(log, "list status=" + status + " → approved=" + ok);
                        return new CheckResult(ok, extractPhones(item), sLabel);
                    }
                }
            } catch (Exception e) {
                trace(log, "checkStatus list lỗi: " + e.getMessage());
            }
        }
        return new CheckResult(false, "", "");
    }

    private String extractPhones(JsonNode data) {
        JsonNode phonesNode = data.path("items");
        if (phonesNode.isArray()) {
            List<String> pns = new ArrayList<>();
            for (JsonNode it : phonesNode) {
                JsonNode pnArr = it.path("phoneNumbers");
                if (pnArr.isArray()) pnArr.forEach(ph -> pns.add(ph.asText()));
                else { String pn = it.path("phoneNumber").asText(""); if (!pn.isBlank()) pns.add(pn); }
            }
            return String.join(",", pns);
        }
        return "";
    }

    private String truncate(String s, int max) {
        if (s == null) return "null";
        return s.length() > max ? s.substring(0, max) + "…" : s;
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
