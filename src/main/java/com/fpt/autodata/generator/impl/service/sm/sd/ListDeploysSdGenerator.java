package com.fpt.autodata.generator.impl.service.sm.sd;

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
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Lookup deployCodes của SM SD từ search keyword (thường là opportunityCode).
 * Dùng để map từ regCode/CMR → deployCode (CH...-KT##) trước khi gọi complete-deploy.
 */
@Component
public class ListDeploysSdGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 20;

    @Override public String type()        { return "sm.sd.list-deploys"; }
    @Override public String displayName() { return "Tìm phiếu triển khai SM theo keyword (opportunityCode/contractCode)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "GET /sm/v2/sd/api/deploys?search={keyword} → trả về list deployCodes (CH...-KT##).";
    }
    @Override public String signature() { return "GET /sm/v2/sd/api/deploys"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required(),
                ParamSpec.text("search").label("Từ khóa search").required()
                        .placeholder("SGCP01957").hint("ưu tiên contractCode (số HĐ); opportunityCode cũng OK"),
                ParamSpec.number("serviceType").label("Lọc theo serviceType (-1=tất cả)").defaultValue(-1),
                ParamSpec.number("pageSize").label("Số dòng mỗi trang").defaultValue(50),
                ParamSpec.number("retryCount").label("Số lần retry nếu 0 kết quả (SM sync delay)").defaultValue(6),
                ParamSpec.number("retryDelayMs").label("Delay giữa các retry (ms)").defaultValue(5000)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken = Params.requireString(p, "smToken");
        String search  = Params.requireString(p, "search");
        int serviceType = (int) Params.optInt(p, "serviceType", -1);
        int pageSize    = (int) Params.optInt(p, "pageSize", 50);
        int retryCount  = (int) Params.optInt(p, "retryCount", 6);
        int retryDelayMs = (int) Params.optInt(p, "retryDelayMs", 5000);

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        // URL simple match UI (confirmed 2026-12-05): gửi thêm fromDate/toDate/statusFilter
        // có thể khiến API filter nhầm (nhất là ngay sau khi CM duyệt, deploy mới vừa sync).
        // Chỉ dùng search + pageNumber + pageSize + timeSort khi lookup theo contractCode.
        String url = SM_SD_BASE + "/deploys"
                + "?pageNumber=1&pageSize=" + pageSize
                + "&search=" + search
                + "&timeSort=desc";
        if (serviceType > 0) url += "&serviceType=" + serviceType;
        // Retry nếu trả về 0 — deploy mới có thể chưa kịp sync từ BMS/CM sang SM
        List<String> deployCodes = new ArrayList<>();
        List<Map<String, Object>> items = new ArrayList<>();
        JsonNode list = null;
        for (int attempt = 1; attempt <= Math.max(1, retryCount); attempt++) {
            if (attempt > 1) {
                trace(log, "SM chưa có deploy, chờ " + retryDelayMs + "ms thử lại (" + attempt + "/" + retryCount + ")…");
                try { Thread.sleep(retryDelayMs); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
            }
            trace(log, "GET " + url + (attempt > 1 ? " (attempt " + attempt + ")" : ""));
            JsonNode resp = getJson(client, url, smToken, log);
            if (resp == null || !resp.path("success").asBoolean(false))
                throw new GeneratorException("List deploys lỗi: " + (resp != null ? resp.path("error").toString() : "null"));
            list = resp.path("data").path("items");
            if (list != null && list.isArray() && list.size() > 0) break;
        }
        if (list.isArray()) {
            for (JsonNode it : list) {
                String code = it.path("deployCode").asText("");
                if (code != null && !code.isBlank()) {
                    deployCodes.add(code);
                    Map<String, Object> row = new java.util.LinkedHashMap<>();
                    row.put("deployCode", code);
                    row.put("serviceType", it.path("serviceType").asInt(0));
                    row.put("serviceGroup", it.path("serviceGroup").asInt(0));
                    row.put("status", it.path("status").asInt(0));
                    row.put("deployResult", it.path("deployResult").asInt(0));
                    row.put("contractCode", it.path("contractCode").asText(""));
                    row.put("subContractCode", it.path("subContractCode").asText(""));
                    items.add(row);
                }
            }
        }
        trace(log, "found " + deployCodes.size() + " deploys");

        return GenerationResult.builder(type())
                .put("search", search).put("count", deployCodes.size())
                .put("deployCodes", deployCodes).put("items", items)
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    private JsonNode getJson(HttpClient client, String url, String token, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + token).GET().build();
        try {
            HttpResponse<String> r = client.send(req, HttpResponse.BodyHandlers.ofString());
            int sc = r.statusCode();
            trace(log, "-> " + sc);
            if (sc / 100 != 2) throw new GeneratorException("GET HTTP " + sc + ": " + r.body());
            return MAPPER.readTree(r.body());
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("GET lỗi: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e); }
    }

    private void trace(List<String> log, String line) { log.add("[" + LocalDateTime.now().format(TS) + "] " + line); }
}
