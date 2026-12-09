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
 * Gọi API RACA ({@code http://172.27.131.227:3001/raca-api}) — hệ thống duyệt phiếu Triển khai mới của IDC.
 * Đăng nhập: {@code POST send-otp {email}} → {@code POST verify-otp {email, otp}} → {token, refreshToken}; các API khác gửi header
 * {@code x-access-token}. Đã chạy thật 2026-12-09 (nhungttt16): deployment-new?locationId=&logFeedbackStatus=0,
 * deployment-new/pending?locationId=, deployment-new/accept-feedback, deployment-new/accept-device {deviceId, deploymentId}.
 */
@Component
public class RacaCallGenerator implements Generator {

    static final String RACA_BASE = "http://172.27.131.227:3001/raca-api";
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private final RacaSessionStore store;

    public RacaCallGenerator(RacaSessionStore store) { this.store = store; }

    @Override public String type()        { return "raca.call"; }
    @Override public String displayName() { return "RACA · gọi API 172.27.131.227:3001/raca-api"; }
    @Override public String category()    { return "IDC"; }
    @Override public String description() {
        return "Gọi API RACA (send-otp, verify-otp, locations, deployment-new, accept-feedback, accept-device…). Trả body JSON ở trường data.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.text("method").label("GET|POST").defaultValue("GET"),
            ParamSpec.text("path").label("Path (sau /raca-api, vd /deployment-new/pending?locationId=16)").required(),
            ParamSpec.text("email").label("Email tài khoản RACA (phiên dùng chung do server giữ; bỏ trống với send-otp/verify-otp)"),
            ParamSpec.text("bodyJson").label("Body JSON (POST)"),
            ParamSpec.text("loginBy").label("Người thao tác (ghi chú khi đăng nhập)")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String method = Params.optString(p, "method", "GET").trim().toUpperCase();
        String path = Params.requireString(p, "path").trim();
        if (!path.startsWith("/")) path = "/" + path;
        if (path.contains("..") || path.contains("://")) throw new GeneratorException("path không hợp lệ");
        String email = Params.optString(p, "email", "").trim();
        String body = Params.optString(p, "bodyJson", "");
        Object data;
        // Lệnh nội bộ về phiên dùng chung (token không bao giờ trả về trình duyệt)
        if ("/__status".equals(path)) {
            RacaSessionStore.Session s = store.get(email.isBlank() ? store.lastEmail() : email);
            Map<String, Object> m = new java.util.LinkedHashMap<>();
            m.put("loggedIn", s != null); m.put("email", email.isBlank() ? store.lastEmail() : email); m.put("loginBy", s == null ? null : s.loginBy());
            m.put("lastEmail", store.lastEmail());
            data = m;
        } else if ("/__logout".equals(path)) {
            store.remove(email); data = Map.of("loggedIn", false);
        } else if ("/verify-otp".equals(path)) {
            JsonNode r = send("POST", path, body, null);
            String token = r.path("token").asText(""), refresh = r.path("refreshToken").asText("");
            if (token.isBlank()) throw new GeneratorException("Sai mã OTP.");
            String em = Params.requireString(p, "email").trim();
            store.put(em, new RacaSessionStore.Session(token, refresh, System.currentTimeMillis(), Params.optString(p, "loginBy", "")));
            data = Map.of("loggedIn", true, "email", em.toLowerCase());
        } else if (email.isBlank()) {
            data = MAPPER.convertValue(send(method, path, body, null), Object.class);   // send-otp…
        } else {
            RacaSessionStore.Session s = store.get(email);
            if (s == null) throw new GeneratorException("Chưa đăng nhập RACA (" + email + ") — nhập OTP.");
            try { data = MAPPER.convertValue(send(method, path, body, s.token()), Object.class); }
            catch (GeneratorException e) {
                if (!isExpired(e)) throw e;
                // token 24h hết hạn → đổi bằng refreshToken (7 ngày); hết cả refreshToken mới phải nhập OTP lại
                try {
                    JsonNode rr = send("POST", "/get-token", MAPPER.writeValueAsString(Map.of("refreshToken", s.refreshToken() == null ? "" : s.refreshToken())), null);
                    String nt = rr.path("token").asText("");
                    if (nt.isBlank()) throw new GeneratorException("refresh thất bại");
                    store.put(email, new RacaSessionStore.Session(nt, s.refreshToken(), System.currentTimeMillis(), s.loginBy()));
                    data = MAPPER.convertValue(send(method, path, body, nt), Object.class);
                } catch (Exception e2) {
                    store.remove(email);
                    throw new GeneratorException("Hết phiên đăng nhập RACA — nhập OTP để đăng nhập lại.");
                }
            }
        }
        return GenerationResult.builder(type()).put("status", 200).put("data", data).durationMs(System.currentTimeMillis() - t0).build();
    }

    private static boolean isExpired(GeneratorException e) {
        String m = String.valueOf(e.getMessage());
        return m.contains("HTTP 401") || m.contains("Token is not found") || m.toLowerCase().contains("jwt") || m.toLowerCase().contains("expired");
    }

    private JsonNode send(String method, String path, String body, String token) {
        String url = RACA_BASE + path;
        try {
            HttpClient client = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(15)).proxy(java.net.ProxySelector.of(null)).build();
            HttpRequest.Builder b = HttpRequest.newBuilder().uri(URI.create(url)).timeout(Duration.ofSeconds(40))
                .header("Accept", "application/json").header("Content-Type", "application/json");
            if (token != null && !token.isBlank()) b.header("x-access-token", token);
            if ("POST".equals(method)) b.POST(HttpRequest.BodyPublishers.ofString(body == null || body.isBlank() ? "{}" : body)); else b.GET();
            HttpResponse<String> r = client.send(b.build(), HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() / 100 != 2) {
                String msg = r.body();
                try { JsonNode j = MAPPER.readTree(r.body()); if (j.hasNonNull("message")) msg = j.get("message").asText(); } catch (Exception ignore) { }
                throw new GeneratorException("RACA " + method + " " + path + " → HTTP " + r.statusCode() + ": " + msg);
            }
            return MAPPER.readTree(r.body());
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("Không gọi được RACA " + path + ": " + e.getMessage()); }
    }
}
