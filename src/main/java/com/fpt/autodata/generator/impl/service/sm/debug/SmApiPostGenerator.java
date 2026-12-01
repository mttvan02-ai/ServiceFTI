package com.fpt.autodata.generator.impl.service.sm.debug;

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
 * Công cụ DEV — POST bất kỳ endpoint nào dưới {@code https://ftisapi-stag.fpt.net/sm/v2/}
 * bằng SM token với body JSON tuỳ ý, trả JSON thô. Song sinh với {@link SmApiGetGenerator}
 * nhưng cho phép POST — dùng để reverse-engineer payload tạo YCHD/registration của các
 * module SM mới (Cloud partner, Điện toán đám mây, SaaS, Thiết bị, Hội nghị...) khi chưa
 * biết shape serviceInfor, bằng cách POST thử rồi đọc validation SM trả về.
 *
 * <p>Shell sandbox không ra được internet trực tiếp nên mọi call ngoài phải đi qua backend;
 * generator này lấp khoảng trống POST mà proxy generic ({@code /api/proxy/**}, chỉ trỏ
 * bms-service) không chạm được.</p>
 */
@Component
public class SmApiPostGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2/";
    private static final int TIMEOUT_SECONDS = 30;

    @Override public String type()        { return "sm.api-post"; }
    @Override public String displayName() { return "DEV · POST endpoint SM (sm/v2/*)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "Công cụ dev: POST https://ftisapi-stag.fpt.net/sm/v2/{path} với SM token + body JSON, trả JSON thô. "
             + "path = phần sau sm/v2/, vd 'sd/api/registrations'.";
    }
    @Override public String signature() { return "POST sm/v2/{path} (body JSON) → raw JSON"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("path").label("Path sau sm/v2/").required()
                        .placeholder("sd/api/registrations"),
                ParamSpec.text("body").label("Body JSON").required()
                        .hint("chuỗi JSON gửi đi nguyên văn")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken = Params.requireString(p, "smToken");
        String path    = Params.requireString(p, "path").replaceFirst("^/+", "");
        String body    = Params.requireString(p, "body");
        String url     = SM_BASE + path;

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        trace(log, "POST " + url + " bodyBytes=" + body.length());

        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();

        HttpResponse<String> response;
        try {
            response = client.send(request, HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            throw new GeneratorException("Không kết nối được SM API: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e);
        }
        trace(log, "-> HTTP " + response.statusCode() + " bytes=" + response.body().length());

        JsonNode parsed = parseQuietly(response.body());
        return GenerationResult.builder(type())
                .put("httpStatus", response.statusCode())
                .put("url", url)
                .put("body", parsed != null ? parsed : response.body())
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
