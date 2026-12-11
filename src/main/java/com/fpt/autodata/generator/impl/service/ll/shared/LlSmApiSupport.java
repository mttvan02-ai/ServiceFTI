package com.fpt.autodata.generator.impl.service.ll.shared;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fpt.autodata.config.AutodataProperties;
import com.fpt.autodata.generator.GeneratorException;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

/**
 * HTTP helper cho LL API mới trên portal sm/v2: {@code https://ftisapi-stag.fpt.net/sm/v2/ll/api/v1}.
 * Reverse-engineer 2026-11-30 từ bundle sm/v2 (llLookup.api, llSurvey.api, chunk màn
 * "Tạo yêu cầu khảo sát" /sm/v2/ll/surveys/create/:workId). Token = SM token
 * ({@code auth.get-sm-token-api}). Envelope: {@code {data, success, ...}}.
 */
@Component
public class LlSmApiSupport {

    public static final String BASE = "https://ftisapi-stag.fpt.net/sm/v2/ll/api/v1";
    /** BMO (Đối tác Offnet) — cùng SM token, khác base. */
    public static final String BMO_BASE = "https://ftisapi-stag.fpt.net/sm/v2/bmo/api/v1";
    public static final ObjectMapper MAPPER = new ObjectMapper();

    private final Duration timeout;

    public LlSmApiSupport(AutodataProperties props) {
        this.timeout = Duration.ofSeconds(Math.max(30, props.getApi().getTimeoutSeconds()));
    }

    /** path tương đối, vd "lookups/regions" hoặc "registrations/by-work-id/123/integrated-info". */
    public Result call(String method, String path, String token, Object body) {
        return call(BASE, method, path, token, body);
    }

    public Result call(String base, String method, String path, String token, Object body) {
        String p = path.startsWith("/") ? path.substring(1) : path;
        if (p.contains("..") || p.startsWith("http")) throw new GeneratorException("Path LL không hợp lệ: " + path);
        String url = base + "/" + p;
        try {
            HttpRequest.Builder rb = HttpRequest.newBuilder(URI.create(url))
                .timeout(timeout)
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token);
            if ("POST".equals(method) || "PUT".equals(method)) {
                rb.header("Content-Type", "application/json")
                  .method(method, body == null ? HttpRequest.BodyPublishers.noBody()
                      : HttpRequest.BodyPublishers.ofString(MAPPER.writeValueAsString(body)));
            } else {
                rb.GET();
            }
            HttpResponse<String> resp = HttpClient.newBuilder().connectTimeout(timeout).build()
                .send(rb.build(), HttpResponse.BodyHandlers.ofString());
            String raw = resp.body() == null ? "" : resp.body();
            JsonNode json;
            try { json = MAPPER.readTree(raw.isBlank() ? "null" : raw); }
            catch (Exception e) { json = MAPPER.getNodeFactory().textNode(raw.length() > 2000 ? raw.substring(0, 2000) : raw); }
            return new Result(url, resp.statusCode(), json);
        } catch (GeneratorException e) {
            throw e;
        } catch (Exception e) {
            throw new GeneratorException(method + " " + url + " lỗi: " + e.getMessage(), e);
        }
    }

    /** POST multipart 1 file (vd ảnh phương án thi công: field "File"). */
    public Result uploadFile(String path, String token, String field, String fileName, String contentType, byte[] bytes) {
        return uploadFile(BASE, path, token, field, fileName, contentType, bytes);
    }

    public Result uploadFile(String base, String path, String token, String field, String fileName, String contentType, byte[] bytes) {
        String url = base + "/" + (path.startsWith("/") ? path.substring(1) : path);
        String boundary = "----AutoDataLL" + java.util.UUID.randomUUID();
        try {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            out.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"" + field + "\"; filename=\""
                + fileName + "\"\r\nContent-Type: " + contentType + "\r\n\r\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
            out.write(bytes);
            out.write(("\r\n--" + boundary + "--\r\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
            HttpRequest req = HttpRequest.newBuilder(URI.create(url)).timeout(timeout)
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "multipart/form-data; boundary=" + boundary)
                .POST(HttpRequest.BodyPublishers.ofByteArray(out.toByteArray())).build();
            HttpResponse<String> resp = HttpClient.newBuilder().connectTimeout(timeout).build()
                .send(req, HttpResponse.BodyHandlers.ofString());
            String raw = resp.body() == null ? "" : resp.body();
            JsonNode json;
            try { json = MAPPER.readTree(raw.isBlank() ? "null" : raw); }
            catch (Exception e) { json = MAPPER.getNodeFactory().textNode(raw.length() > 2000 ? raw.substring(0, 2000) : raw); }
            return new Result(url, resp.statusCode(), json);
        } catch (Exception e) {
            throw new GeneratorException("POST " + url + " (upload) lỗi: " + e.getMessage(), e);
        }
    }

    public record Result(String url, int status, JsonNode json) {
        public boolean ok() {
            return status / 100 == 2 && !(json != null && json.has("success") && !json.path("success").asBoolean(true));
        }
        public Object dataAsJava() {
            JsonNode d = json != null && json.isObject() && json.has("data") ? json.get("data") : json;
            return MAPPER.convertValue(d, Object.class);
        }
    }
}
