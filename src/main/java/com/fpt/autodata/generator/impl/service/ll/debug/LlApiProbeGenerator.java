package com.fpt.autodata.generator.impl.service.ll.debug;

import com.fpt.autodata.config.AutodataProperties;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import com.fpt.autodata.generator.impl.auth.CasTgtCache;
import com.fpt.autodata.generator.impl.auth.GetLlSessionApiGenerator;
import com.fpt.autodata.generator.impl.auth.GetTokenApiGenerator;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Service LL (Kênh truyền) — generator đầu tiên của {@code impl/service/ll/}.
 *
 * <p>LL chưa có payload tạo YCHD được capture (xem memory/api-contracts.md §LL),
 * nên generator này là công cụ DÒ API: tự login LL (TGT → signincas → cookie)
 * rồi gọi 1 endpoint LL bất kỳ và trả nguyên status/header/body. Dùng nó để
 * xác nhận endpoint + response thật trước khi viết các generator {@code ll.*}
 * nghiệp vụ (theo nguyên tắc "không đoán payload" trong memory/architecture.md).</p>
 *
 * Flow:
 *   1. Chưa có TGT cho username → gọi {@code auth.get-token-api} (cache TGT).
 *   2. {@code auth.get-ll-session-api} → cookieHeader của app /ll.
 *   3. GET/POST {@code https://ftms-stag.fpt.net<path>} kèm Cookie.
 */
@Component
public class LlApiProbeGenerator implements Generator {

    private static final String BASE     = "https://ftms-stag.fpt.net";
    private static final int    MAX_BODY = 20_000;

    private final Duration                 timeout;
    private final CasTgtCache              tgtCache;
    private final GetTokenApiGenerator     tokenApi;
    private final GetLlSessionApiGenerator llSession;

    public LlApiProbeGenerator(AutodataProperties props, CasTgtCache tgtCache,
                               GetTokenApiGenerator tokenApi, GetLlSessionApiGenerator llSession) {
        this.timeout   = Duration.ofSeconds(props.getApi().getTimeoutSeconds());
        this.tgtCache  = tgtCache;
        this.tokenApi  = tokenApi;
        this.llSession = llSession;
    }

    @Override public String type()        { return "ll.api-probe"; }
    @Override public String displayName() { return "LL · Gọi thử API (session cookie /ll)"; }
    @Override public String category()    { return "LL"; }
    @Override public String description() {
        return "Tự login LL (TGT → /ll/account/signincas) rồi gọi 1 endpoint LL, trả status + body. " +
               "Dùng để dò/xác nhận API LL trước khi build generator nghiệp vụ.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.text("username").required()
                .label("Username / Email")
                .defaultValue("thitlh@fpt.com"),
            ParamSpec.password("password").required()
                .label("Password / OTP")
                .defaultValue("ISC22QC"),
            ParamSpec.enumOf("method", List.of("GET", "POST"))
                .label("Method")
                .defaultValue("GET"),
            ParamSpec.text("path").required()
                .label("Path (bắt đầu bằng /ll)")
                .defaultValue("/ll")
                .placeholder("vd: /ll/Dashboard/..."),
            ParamSpec.text("body")
                .label("Body JSON (chỉ dùng với POST)")
                .placeholder("{\"key\":\"value\"}")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String username = Params.requireString(p, "username");
        String password = Params.requireString(p, "password");
        String method   = Params.optString(p, "method", "GET").toUpperCase();
        String path     = Params.requireString(p, "path").trim();
        String body     = Params.optString(p, "body", "");
        if (!path.startsWith("/ll")) {
            throw new GeneratorException("Path phải bắt đầu bằng /ll (vd /ll/Dashboard/...).");
        }

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();

        // Step 1: đảm bảo có TGT trong cache (GetLlSessionApiGenerator cần nó).
        if (!tgtCache.hasCached(username)) {
            tokenApi.generate(Map.of("username", username, "password", password));
            log.add("TGT: login CAS mới cho " + username);
        } else {
            log.add("TGT: dùng lại cache cho " + username);
        }

        // Step 2: session cookie LL.
        String cookieHeader;
        try {
            cookieHeader = sessionCookie(username, password);
        } catch (GeneratorException e) {
            // TGT cache có thể đã hết hạn → login lại 1 lần.
            log.add("Session LL lỗi (" + e.getMessage() + ") → login lại CAS");
            tgtCache.invalidate(username);
            tokenApi.generate(Map.of("username", username, "password", password));
            cookieHeader = sessionCookie(username, password);
        }
        log.add("Session LL OK");

        // Step 3: gọi endpoint LL.
        HttpClient client = HttpClient.newBuilder()
            .connectTimeout(timeout)
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();
        HttpRequest.Builder rb = HttpRequest.newBuilder()
            .uri(URI.create(BASE + path))
            .timeout(timeout)
            .header("User-Agent", "Mozilla/5.0")
            .header("Accept", "application/json, text/plain, */*")
            .header("X-Requested-With", "XMLHttpRequest")
            .header("Cookie", cookieHeader);
        if ("POST".equals(method)) {
            rb.header("Content-Type", "application/json")
              .POST(HttpRequest.BodyPublishers.ofString(body.isBlank() ? "{}" : body));
        } else {
            rb.GET();
        }

        HttpResponse<String> resp;
        try {
            resp = client.send(rb.build(), HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            throw new GeneratorException("Gọi " + method + " " + path + " lỗi: " + e.getMessage(), e);
        }

        String respBody = resp.body() == null ? "" : resp.body();
        boolean truncated = respBody.length() > MAX_BODY;
        String location = resp.headers().firstValue("location").orElse(null);
        log.add(method + " " + path + " → HTTP " + resp.statusCode()
            + (location != null ? " (location: " + location + ")" : ""));
        if (location != null && location.toLowerCase().contains("login")) {
            log.add("⚠ Bị redirect về login — session không được chấp nhận cho path này.");
        }

        Map<String, Object> data = new LinkedHashMap<>();
        data.put("request", method + " " + BASE + path);
        data.put("status", resp.statusCode());
        // GenerationResult dùng Map.copyOf → KHÔNG được put null.
        resp.headers().firstValue("content-type").ifPresent(ct -> data.put("contentType", ct));
        if (location != null) data.put("location", location);
        data.put("bodyLength", respBody.length());
        data.put("truncated", truncated);
        data.put("body", truncated ? respBody.substring(0, MAX_BODY) : respBody);

        return GenerationResult.builder(type())
            .data(data)
            .log(log)
            .durationMs(System.currentTimeMillis() - t0)
            .build();
    }

    private String sessionCookie(String username, String password) {
        GenerationResult r = llSession.generate(Map.of("username", username, "password", password));
        Object c = r.getData().get("cookieHeader");
        if (c == null || c.toString().isBlank()) {
            throw new GeneratorException("auth.get-ll-session-api không trả cookieHeader.");
        }
        return c.toString();
    }
}
