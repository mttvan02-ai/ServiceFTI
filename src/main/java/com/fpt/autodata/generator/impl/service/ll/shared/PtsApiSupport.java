package com.fpt.autodata.generator.impl.service.ll.shared;

import com.fpt.autodata.generator.impl.service.ll.debug.LlApiProbeGenerator;
import com.fasterxml.jackson.databind.JsonNode;
import com.fpt.autodata.config.AutodataProperties;
import com.fpt.autodata.generator.GeneratorException;
import org.springframework.stereotype.Component;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * HTTP helper cho Partner Tracking System ({@code https://ptracking-stag.fpt.net/pts}) — hệ thống
 * NGOÀI BMS/SM, nơi xử lý "Đề nghị khảo sát" khi thuê bao LL chọn đơn vị TIN/PNC (BR04-06).
 *
 * <p>Reverse-engineer 2026-12-01/02 từ JS nguồn thật ({@code js/helpers/CommonConst.js},
 * {@code js/partnermiddle/Survey/listDataTable.js}) + walkthrough thật trên staging (tài khoản
 * HuyenNHK, ticket PKSTIN2612020001 → Tiếp nhận → Phân công → Cập nhật kết quả → "Đã xử lý hoàn tất").
 *
 * <p>Auth khác hẳn LL/SM (Bearer JWT) — PTS dùng session cookie lấy qua
 * {@code GET RunToRice/SignInToRice?username=<user>} (không cần mật khẩu trên staging). Giống cách
 * {@code auth.get-ll-session-api}/{@code LlApiProbeGenerator} xử lý cookie LL: tự đọc header
 * {@code Set-Cookie} của response login và gửi lại nguyên văn qua header {@code Cookie} ở mọi call
 * sau — KHÔNG dùng {@link java.net.CookieManager} (java.net.http.HttpClient + CookieManager không
 * nhận đúng cookie {@code SameSite=lax} của PTS trong môi trường này, gây PTS redirect 302 về login
 * ở các POST tiếp theo dù curl tay với cookie-jar vẫn chạy đúng).
 */
@Component
public class PtsApiSupport {

    // 2026-12-10 (VanMTT3): staging có cert DigiCert *.fpt.net, HTTP bị 302 → HTTPS nên ưu tiên HTTPS.
    // 2026-12-11 (DATDGD): từ mạng khác, cùng host lại trả cert TỰ KÝ ("Default Company Ltd") → JVM báo
    // PKIX path building failed; khi đó HTTP vẫn đăng nhập được. → thử HTTPS trước, lỗi chứng chỉ thì tự
    // chuyển sang HTTP (nhớ cho các lần gọi sau), không tắt kiểm tra chứng chỉ.
    public static final String BASE = "https://ptracking-stag.fpt.net/pts";
    public static final String BASE_HTTP = "http://ptracking-stag.fpt.net/pts";
    private volatile String base = BASE;
    public static final com.fasterxml.jackson.databind.ObjectMapper MAPPER = new com.fasterxml.jackson.databind.ObjectMapper();

    private final Duration timeout;
    private final ConcurrentHashMap<String, String> sessions = new ConcurrentHashMap<>();

    public PtsApiSupport(AutodataProperties props) {
        this.timeout = Duration.ofSeconds(Math.max(30, props.getApi().getTimeoutSeconds()));
    }

    /** PTS là máy chủ nội bộ (172.20.18.252) — gọi thẳng, KHÔNG đi qua proxy công ty (proxy chỉ chuyển hướng sang https/503). */
    private HttpClient.Builder clientBuilder() {
        return HttpClient.newBuilder().connectTimeout(timeout).proxy(new java.net.ProxySelector() {
            @Override public java.util.List<java.net.Proxy> select(URI uri) { return java.util.List.of(java.net.Proxy.NO_PROXY); }
            @Override public void connectFailed(URI uri, java.net.SocketAddress sa, java.io.IOException ioe) { }
        });
    }

    private static boolean isCertError(Throwable e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            if (t instanceof javax.net.ssl.SSLException) return true;
            String m = String.valueOf(t.getMessage());
            if (m.contains("PKIX") || m.contains("certificate_unknown")) return true;
        }
        return false;
    }

    /** Đăng nhập (hoặc tái dùng session đã cache) cho 1 tài khoản PTS — trả về chuỗi Cookie để gọi tiếp. */
    public String login(String username) {
        String cached = sessions.get(username);
        if (cached != null) return cached;
        try {
            return doLogin(username);
        } catch (GeneratorException e) {
            if (base.equals(BASE) && isCertError(e)) {
                base = BASE_HTTP; // xem ghi chú ở BASE
                return doLogin(username);
            }
            throw e;
        }
    }

    private String doLogin(String username) {
        try {
            HttpClient client = clientBuilder()
                .followRedirects(HttpClient.Redirect.NEVER).build();
            HttpRequest req = HttpRequest.newBuilder(URI.create(base + "/RunToRice/SignInToRice?username=" + username))
                .timeout(timeout).header("User-Agent", "Mozilla/5.0").GET().build();
            HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
            if (resp.statusCode() != 302 && resp.statusCode() != 200) {
                throw new GeneratorException("Đăng nhập PTS thất bại cho '" + username + "' (HTTP " + resp.statusCode() + "): "
                    + truncate(resp.body(), 300));
            }
            List<String> setCookies = resp.headers().allValues("set-cookie");
            if (setCookies.isEmpty()) {
                throw new GeneratorException("Đăng nhập PTS cho '" + username + "' không trả Set-Cookie nào.");
            }
            String cookieHeader = String.join("; ", setCookies.stream()
                .map(sc -> sc.split(";", 2)[0].trim())
                .toList());
            sessions.put(username, cookieHeader);
            return cookieHeader;
        } catch (GeneratorException e) {
            throw e;
        } catch (Exception e) {
            throw new GeneratorException("Đăng nhập PTS lỗi: " + e.getMessage(), e);
        }
    }

    /** Bỏ session cache của 1 tài khoản (dùng khi call() phát hiện bị redirect về login — cookie đã hết hạn). */
    public void invalidate(String username) {
        sessions.remove(username);
    }

    /** path tương đối, vd "survey/GetAllSurveyFilter" hoặc "Survey/GetSurveyById". */
    public Result call(String method, String path, String cookieHeader, Object body) {
        String p = path.startsWith("/") ? path.substring(1) : path;
        if (p.contains("..") || p.startsWith("http")) throw new GeneratorException("Path PTS không hợp lệ: " + path);
        String url = base + "/" + p;
        try {
            HttpClient client = clientBuilder()
                .followRedirects(HttpClient.Redirect.NEVER).build();
            HttpRequest.Builder rb = HttpRequest.newBuilder(URI.create(url)).timeout(timeout)
                .header("User-Agent", "Mozilla/5.0")
                .header("Accept", "application/json, text/plain, */*")
                .header("X-Requested-With", "XMLHttpRequest")
                .header("Cookie", cookieHeader);
            if ("POST".equals(method) || "PUT".equals(method)) {
                rb.header("Content-Type", "application/json")
                  .method(method, HttpRequest.BodyPublishers.ofString(MAPPER.writeValueAsString(body)));
            } else {
                rb.GET();
            }
            HttpResponse<String> resp = client.send(rb.build(), HttpResponse.BodyHandlers.ofString());
            String raw = resp.body() == null ? "" : resp.body();
            JsonNode json;
            try { json = MAPPER.readTree(raw.isBlank() ? "null" : raw); }
            catch (Exception e) { json = MAPPER.getNodeFactory().textNode(truncate(raw, 2000)); }
            return new Result(url, resp.statusCode(), json);
        } catch (GeneratorException e) {
            throw e;
        } catch (Exception e) {
            throw new GeneratorException(method + " " + url + " lỗi: " + e.getMessage(), e);
        }
    }

    /** POST multipart 1 file (field "FileRequest") — vd ảnh phương án thi công khi cập nhật kết quả. */
    public Result uploadFile(String path, String cookieHeader, String fileName, String contentType, byte[] bytes) {
        String url = base + "/" + (path.startsWith("/") ? path.substring(1) : path);
        String boundary = "----AutoDataPTS" + UUID.randomUUID();
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            out.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"FileRequest\"; filename=\""
                + fileName + "\"\r\nContent-Type: " + contentType + "\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            out.write(bytes);
            out.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
            HttpClient client = clientBuilder()
                .followRedirects(HttpClient.Redirect.NEVER).build();
            HttpRequest req = HttpRequest.newBuilder(URI.create(url)).timeout(timeout)
                .header("User-Agent", "Mozilla/5.0")
                .header("Accept", "application/json, text/plain, */*")
                .header("Cookie", cookieHeader)
                .header("Content-Type", "multipart/form-data; boundary=" + boundary)
                .POST(HttpRequest.BodyPublishers.ofByteArray(out.toByteArray())).build();
            HttpResponse<String> resp = client.send(req, HttpResponse.BodyHandlers.ofString());
            String raw = resp.body() == null ? "" : resp.body();
            JsonNode json;
            try { json = MAPPER.readTree(raw.isBlank() ? "null" : raw); }
            catch (Exception e) { json = MAPPER.getNodeFactory().textNode(truncate(raw, 2000)); }
            return new Result(url, resp.statusCode(), json);
        } catch (Exception e) {
            throw new GeneratorException("POST " + url + " (upload) lỗi: " + e.getMessage(), e);
        }
    }

    private static String truncate(String s, int n) {
        return s == null ? "" : s.length() > n ? s.substring(0, n) + "…" : s;
    }

    /** PTS bọc response {@code {data, messages, succeeded, statusCode}} — không phải {success} như LL. */
    public record Result(String url, int status, JsonNode json) {
        public boolean ok() {
            return status / 100 == 2 && !(json != null && json.has("succeeded") && !json.path("succeeded").asBoolean(true));
        }
    }
}
