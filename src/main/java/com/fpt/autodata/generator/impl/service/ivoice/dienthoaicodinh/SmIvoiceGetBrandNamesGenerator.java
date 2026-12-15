package com.fpt.autodata.generator.impl.service.ivoice.dienthoaicodinh;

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
 * Lấy danh sách BrandName từ SM v2 để populate dropdown trên UI.
 *
 * Captured live 2026-12-15:
 *   GET /sm/v2/ivoice/api/brand-names?pageNumber=1&pageSize=100
 *
 * Response mẫu:
 *   { "data": { "items": [ { "id": 303, "name": "QCBRAND015", "callDirections": [...] } ] } }
 *
 * Dùng SM Bearer token (auth.get-sm-token-api).
 * Kết quả đưa vào UI để user chọn BrandName thay vì nhập ID thủ công.
 */
@Component
public class SmIvoiceGetBrandNamesGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int TIMEOUT_SECONDS = 20;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    @Override public String type()        { return "ivoice.sm-get-brand-names"; }
    @Override public String displayName() { return "Lấy danh sách BrandName (SM v2)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "GET /sm/v2/ivoice/api/brand-names — liệt kê BrandName khả dụng để book số Voice BrandName. " +
               "Trả về id + name + callDirections của từng BrandName.";
    }
    @Override public String signature() {
        return "GET " + SM_BASE + "/ivoice/api/brand-names?pageNumber=1&pageSize=100";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.number("pageSize").label("Số lượng / trang").defaultValue(100)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken = Params.requireString(p, "smToken");
        int pageSize   = (int) Params.optInt(p, "pageSize", 100);

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();

        String url = SM_BASE + "/ivoice/api/brand-names?pageNumber=1&pageSize=" + pageSize;
        trace(log, "GET " + url);

        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/sm/v2/")
                .GET().build();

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

        JsonNode root = parseQuietly(response.body());
        if (root == null) throw new GeneratorException("SM API trả về non-JSON: " + response.body());

        JsonNode data = root.path("data");
        // API có thể trả data trực tiếp là array hoặc {items:[...]}
        JsonNode items;
        int total;
        if (data.isArray()) {
            items = data;
            total = data.size();
        } else {
            items = data.path("items").isMissingNode() ? data : data.path("items");
            total = data.path("total").asInt(items.isArray() ? items.size() : 0);
        }
        if (!items.isArray()) {
            // Try root level
            items = root.isArray() ? root : MAPPER.createArrayNode();
            total = items.size();
        }

        trace(log, "Tìm thấy " + total + " BrandName");
        if (items.isArray() && items.size() > 0) {
            System.out.println("[DEBUG brand-names] item[0]=" + items.get(0));
            // Log toDate field values để debug filter: tìm brand có toDate=null hoặc sai
            for (JsonNode b : items) {
                String toDate = b.path("toDate").asText("NULL");
                String brandName = b.path("brandName").asText("?");
                int id = b.path("id").asInt(0);
                // Log brands có toDate=NULL hoặc id=310 (VanMTT32808)
                if (b.path("toDate").isNull() || b.path("toDate").isMissingNode() || id == 310) {
                    System.out.println("[DEBUG brand-names] id=" + id + " name=" + brandName + " toDate=" + toDate
                        + " fromDate=" + b.path("fromDate").asText("NULL")
                        + " approvalUnit=" + b.path("approvalUnit").asText("NULL"));
                }
            }
        }

        return GenerationResult.builder(type())
                .put("brandNames", items)
                .put("total", total)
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
