package com.fpt.autodata.generator.impl.service.idc;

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
import java.util.List;
import java.util.Map;

/**
 * GET 1 endpoint của IDC API ({@code https://apis-stag.fpt.net/idc}) bằng IDC token
 * ({@code auth.get-idc-token-api}). Dùng cho dropdown form "Thêm chi tiết" (Tạo yêu cầu triển khai) của dịch vụ
 * Trung tâm dữ liệu: {@code api/master-data/noc/locations}, {@code api/master-data/noc/data-centers?locationId=}…
 * (đọc từ bundle ftms-stag.fpt.net/idc/V3/BMS/Add, đã chạy thật 2026-12-09).
 */
@Component
public class IdcApiGetGenerator implements Generator {

    static final String IDC_BASE = "https://apis-stag.fpt.net/idc";
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Override public String type()        { return "idc.api-get"; }
    @Override public String displayName() { return "IDC · GET API apis-stag.fpt.net/idc"; }
    @Override public String category()    { return "IDC"; }
    @Override public String description() {
        return "GET https://apis-stag.fpt.net/idc/<path> bằng IDC token — trả data (vd api/master-data/noc/locations).";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("idcToken").label("IDC token (auth.get-idc-token-api)").required(),
            ParamSpec.text("path").label("Path (sau /idc/)").required().defaultValue("api/master-data/noc/locations")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String path = Params.requireString(p, "path").trim().replaceFirst("^/", "");
        String url = IDC_BASE + "/" + path;
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(20)).build();
        try {
            HttpResponse<String> r = client.send(HttpRequest.newBuilder().uri(URI.create(url)).timeout(Duration.ofSeconds(30))
                .header("Accept", "application/json").header("Authorization", "Bearer " + Params.requireString(p, "idcToken"))
                .GET().build(), HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() / 100 != 2) throw new GeneratorException("GET " + url + " → HTTP " + r.statusCode() + ": " + r.body());
            JsonNode root = MAPPER.readTree(r.body());
            JsonNode data = root.has("data") ? root.get("data") : root;
            return GenerationResult.builder(type()).put("url", url).put("status", r.statusCode())
                .put("data", MAPPER.convertValue(data, Object.class)).durationMs(System.currentTimeMillis() - t0).build();
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("Không gọi được " + url + ": " + e.getMessage()); }
    }
}
