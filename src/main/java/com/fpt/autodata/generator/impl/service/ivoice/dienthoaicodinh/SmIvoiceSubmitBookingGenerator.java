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
import java.util.Arrays;
import java.util.List;
import java.util.stream.Collectors;

/**
 * Submit (phê duyệt) YCBS booking số theo requestId có sẵn.
 * POST /sm/v2/ivoice/api/booking-requests/submit
 * Body: {"requestIds":[203519]}
 *
 * Dùng khi booking đã tạo nhưng chưa submit, hoặc cần submit lại.
 */
@Component
public class SmIvoiceSubmitBookingGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int    TIMEOUT  = 30;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    @Override public String type()        { return "ivoice.sm-submit-booking"; }
    @Override public String displayName() { return "Duyệt YCBS booking số (SM v2)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "POST /ivoice/api/booking-requests/submit — duyệt YCBS theo requestId. " +
               "Nhận 1 hoặc nhiều requestId (phân cách dấu phẩy).";
    }
    @Override public String signature() {
        return "POST " + SM_BASE + "/ivoice/api/booking-requests/submit";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("requestIds").label("Request ID(s)").required()
                        .placeholder("203519")
                        .hint("1 hoặc nhiều requestId phân cách dấu phẩy, vd: 203519,203520")
        );
    }

    @Override
    public GenerationResult generate(java.util.Map<String, Object> p) {
        String smToken    = Params.requireString(p, "smToken");
        String rawIds     = Params.requireString(p, "requestIds");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();

        // Parse requestIds (comma-separated)
        List<Long> ids = Arrays.stream(rawIds.split("[,;\\s]+"))
                .map(String::trim).filter(s -> !s.isEmpty())
                .map(s -> { try { return Long.parseLong(s); } catch (NumberFormatException e) {
                    throw new GeneratorException("requestId không hợp lệ: " + s); } })
                .collect(Collectors.toList());

        if (ids.isEmpty()) throw new GeneratorException("Cần ít nhất 1 requestId");

        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT)).build();

        String url = SM_BASE + "/ivoice/api/booking-requests/submit";
        ObjectNode body = MAPPER.createObjectNode();
        ArrayNode arr = body.putArray("requestIds");
        ids.forEach(arr::add);

        trace(log, "POST " + url + " requestIds=" + ids);
        try {
            String json = MAPPER.writeValueAsString(body);
            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(url))
                    .timeout(Duration.ofSeconds(TIMEOUT))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Accept-Language", "vi")
                    .header("Authorization", "Bearer " + smToken)
                    .header("Content-Type", "application/json")
                    .header("Origin", "https://ftms-stag.fpt.net")
                    .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                    .header("x-skip-toast", "true")
                    .header("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36")
                    .POST(HttpRequest.BodyPublishers.ofString(json))
                    .build();

            HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
            trace(log, "-> HTTP " + resp.statusCode());
            trace(log, "response: " + resp.body());

            if (resp.statusCode() / 100 != 2) {
                HttpStatus st = HttpStatus.resolve(resp.statusCode());
                throw new GeneratorException("SM API HTTP " + resp.statusCode() + ": " + resp.body(),
                        st != null ? st : HttpStatus.BAD_GATEWAY, null);
            }

            JsonNode result = MAPPER.readTree(resp.body());
            boolean success = result.path("success").asBoolean(true);
            String message  = result.path("message").asText("");
            if (!success) {
                String detail = message.isBlank() ? result.toString() : message;
                throw new GeneratorException("Submit thất bại: " + detail);
            }

            trace(log, "✓ Submit thành công: " + (message.isBlank() ? "OK" : message));
            return GenerationResult.builder(type())
                    .put("submitted", true)
                    .put("requestIds", ids)
                    .put("message", message)
                    .put("data", result.path("data"))
                    .log(log)
                    .durationMs(System.currentTimeMillis() - t0)
                    .build();

        } catch (GeneratorException e) {
            throw e;
        } catch (Exception e) {
            throw new GeneratorException("Lỗi submit booking: " + e.getMessage(), e);
        }
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
