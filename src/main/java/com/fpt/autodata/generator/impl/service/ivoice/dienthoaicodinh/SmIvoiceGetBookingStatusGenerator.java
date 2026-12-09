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
                ParamSpec.text("requestCode").label("Mã YCBS").required().hint("vd YCBS24685"),
                ParamSpec.number("pageSize").label("PageSize tìm kiếm").defaultValue(50)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken     = Params.requireString(p, "smToken");
        String requestCode = Params.requireString(p, "requestCode");
        int    pageSize    = (int) Params.optInt(p, "pageSize", 50);

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        String url = SM_BASE + "/ivoice/api/booking-requests?page=1&pageSize=" + pageSize;
        trace(log, "GET " + url + " (tìm " + requestCode + ")");

        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/")
                .GET().build();

        HttpResponse<String> resp;
        try { resp = client.send(req, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { throw new GeneratorException("Không kết nối SM: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e); }

        if (resp.statusCode() / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(resp.statusCode());
            throw new GeneratorException("HTTP " + resp.statusCode() + ": " + resp.body(),
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }

        JsonNode root;
        try { root = MAPPER.readTree(resp.body()); } catch (Exception e) { root = MAPPER.createObjectNode(); }

        JsonNode data = root.path("data");
        JsonNode rows = data.isArray() ? data : data.path("items");

        JsonNode found = null;
        if (rows.isArray()) {
            for (JsonNode row : rows) {
                if (requestCode.equalsIgnoreCase(row.path("requestCode").asText(""))) {
                    found = row;
                    break;
                }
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
            // Approved khi acceptDate có giá trị HOẶC status=8 ("Hoàn tất book số")
            approved = (!acceptDate.isBlank() && !acceptDate.equals("null")) || status == 8;
            trace(log, "✓ " + requestCode + " → status=" + status + "(" + statusLabel + ") acceptDate=" + acceptDate + " approved=" + approved);
        } else {
            trace(log, "⚠ Không tìm thấy " + requestCode + " trong " + (rows.isArray() ? rows.size() : 0) + " records");
        }

        return GenerationResult.builder(type())
                .put("approved", approved)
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
