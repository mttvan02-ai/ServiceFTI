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
 * Công cụ DEV — GET bất kỳ endpoint nào dưới {@code https://ftisapi-stag.fpt.net/sm/v2/}
 * bằng SM token, trả JSON thô. Dùng để tự dò endpoint/registration mẫu của các module
 * SM (sd = Tổng đài, ll = Kênh truyền, ivoice, mes...) khi reverse-engineer payload
 * tạo YCHD cho dịch vụ mới.
 *
 * <p>Vì shell sandbox không ra được internet trực tiếp, mọi call ngoài phải đi qua
 * backend; proxy generic {@code /api/proxy/**} chỉ trỏ {@code bms-service/api} nên không
 * chạm được {@code sm/v2/sd|ll}. Generator này lấp khoảng trống đó.</p>
 */
@Component
public class SmApiGetGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2/";
    private static final int TIMEOUT_SECONDS = 30;

    @Override public String type()        { return "sm.api-get"; }
    @Override public String displayName() { return "DEV · GET endpoint SM (sm/v2/*)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "Công cụ dev: GET https://ftisapi-stag.fpt.net/sm/v2/{path} với SM token, trả JSON thô. "
             + "path = phần sau sm/v2/, vd 'sd/api/deploys?pageNumber=1&...' hoặc 'sd/api/registrations/{id}'.";
    }
    @Override public String signature() { return "GET sm/v2/{path} → raw JSON"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("path").label("Path sau sm/v2/").required()
                        .placeholder("sd/api/deploys?pageNumber=1&pageSize=20&fromDate=2026-01-01&toDate=2026-12-31&timeSort=desc&serviceType=-1")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken = Params.requireString(p, "smToken");
        String path    = Params.requireString(p, "path").replaceFirst("^/+", "");
        String url     = SM_BASE + path;

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        trace(log, "GET " + url);

        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .GET()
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
