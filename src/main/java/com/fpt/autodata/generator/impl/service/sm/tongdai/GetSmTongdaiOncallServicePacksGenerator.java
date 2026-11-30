package com.fpt.autodata.generator.impl.service.sm.tongdai;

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
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Tải danh sách gói dịch vụ cho <b>Tổng đài OnCall</b> (serviceGroup=13000,
 * serviceType=13002) — generator RIÊNG cho dịch vụ này (mỗi dịch vụ 1 bộ file).
 *
 * <p>Cùng endpoint master-datas/service-packs như OnCallCX nhưng cố định
 * serviceType=13002 để luồng của dịch vụ này độc lập. Dùng SM token.</p>
 */
@Component
public class GetSmTongdaiOncallServicePacksGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 20;
    private static final int SERVICE_GROUP = 13000;
    private static final int SERVICE_TYPE  = 13002;

    @Override public String type()        { return "sm.tongdai-oncall.service-packs"; }
    @Override public String displayName() { return "Tải gói dịch vụ — Tổng đài OnCall (13002)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "GET /sm/v2/sd/api/master-datas/service-packs?serviceType=13002&serviceGroup=13000 — gói dịch vụ Tổng đài OnCall.";
    }
    @Override public String signature() {
        return "GET /sm/v2/sd/api/master-datas/service-packs (serviceType=13002)";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken = Params.requireString(p, "smToken");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        String url = SM_SD_BASE + "/master-datas/service-packs?serviceType="
                + enc(String.valueOf(SERVICE_TYPE)) + "&serviceGroup=" + enc(String.valueOf(SERVICE_GROUP));
        trace(log, "GET " + url);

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
        trace(log, "-> HTTP " + response.statusCode());
        if (response.statusCode() / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(response.statusCode());
            throw new GeneratorException("SM API HTTP " + response.statusCode() + ": " + response.body(),
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }

        JsonNode root  = parseQuietly(response.body());
        JsonNode packs = root != null ? root.path("data") : null;
        int count = (packs != null && packs.isArray()) ? packs.size() : 0;
        trace(log, "Tìm thấy " + count + " gói dịch vụ");

        return GenerationResult.builder(type())
                .put("packs", packs)
                .put("count", count)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private String enc(String s) { return URLEncoder.encode(s, StandardCharsets.UTF_8); }

    private JsonNode parseQuietly(String json) {
        if (json == null || json.isBlank()) return null;
        try { return MAPPER.readTree(json); }
        catch (Exception ignored) { return null; }
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
