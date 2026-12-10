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
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Lấy danh sách tồn triển khai số cố định IVOICE (Chưa thi công).
 *
 * POST /sm/v2/ivoice/api/deploy/get-backlog-deploy
 * → trả về list các phiếu triển khai chưa hoàn tất (trạng thái "Chưa thi công").
 */
@Component
public class SmIvoiceGetBacklogDeployGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final int    TIMEOUT  = 20;
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Override public String type()        { return "ivoice.deploy.list-backlog"; }
    @Override public String displayName() { return "Danh sách tồn triển khai số cố định (IVOICE)"; }
    @Override public String category()    { return "IVOICE"; }
    @Override public String description() {
        return "POST /sm/v2/ivoice/api/deploy/get-backlog-deploy — danh sách phiếu triển khai chưa thi công.";
    }
    @Override public String signature() {
        return "POST /sm/v2/ivoice/api/deploy/get-backlog-deploy";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.text("fromDate").label("Từ ngày (yyyy-MM-dd)")
                        .defaultValue(LocalDate.now().minusDays(30).toString()),
                ParamSpec.text("toDate").label("Đến ngày (yyyy-MM-dd)")
                        .defaultValue(LocalDate.now().toString()),
                ParamSpec.number("page").label("Trang").defaultValue(1),
                ParamSpec.number("pageSize").label("Page size").defaultValue(50)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken  = Params.requireString(p, "smToken");
        String fromDate = Params.optString(p, "fromDate", LocalDate.now().minusDays(30).toString());
        String toDate   = Params.optString(p, "toDate", LocalDate.now().toString());
        int page        = (int) Params.optInt(p, "page", 1);
        int pageSize    = (int) Params.optInt(p, "pageSize", 50);

        long t0 = System.currentTimeMillis();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT)).build();

        String url = SM_BASE + "/ivoice/api/deploy/get-backlog-deploy";
        String body = String.format(
                "{\"page\":%d,\"pageSize\":%d,\"fromDate\":\"%s\",\"toDate\":\"%s\"}",
                page, pageSize, fromDate, toDate);

        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT))
                .header("Accept", "application/json, text/plain, */*")
                .header("Accept-Language", "vi")
                .header("Authorization", "Bearer " + smToken)
                .header("Content-Type", "application/json")
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();

        HttpResponse<String> resp;
        try { resp = client.send(req, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { throw new GeneratorException("Không kết nối được SM: " + e.getMessage(), e); }

        if (resp.statusCode() / 100 != 2)
            throw new GeneratorException("SM trả HTTP " + resp.statusCode() + ": " + resp.body(),
                    HttpStatus.BAD_GATEWAY, null);

        try {
            JsonNode root = MAPPER.readTree(resp.body());
            JsonNode data = root.path("data");
            List<Map<String, Object>> deploys = new ArrayList<>();
            JsonNode items = data.isArray() ? data : data.path("data");
            if (!items.isArray()) items = data.path("items");

            if (items.isArray()) {
                for (JsonNode item : items) {
                    // Field names confirmed from live API response 2026-12-10:
                    // regDetailID (uppercase D), contract, phoneNumber, saleName, ftiStatus, regDetailCode
                    long regId = firstLong(item, "regDetailID", "regDetailId", "regId", "id");
                    String contract = firstText(item, "contract", "contractNo", "contractNumber");
                    String phone = firstText(item, "phoneNumber", "phone");
                    String saleman = firstText(item, "saleName", "salesMan", "saleman");
                    int regType = item.path("registrationType").asInt(1);
                    // ftiStatus is the display text; status is numeric (0=Chưa, 1=Đang, 2=Xong)
                    String ftiStatus = item.path("ftiStatus").asText("");
                    int status = item.path("status").asInt(0);
                    String statusText = !ftiStatus.isBlank() ? ftiStatus : switch (status) {
                        case 1 -> "Đang thi công"; case 2 -> "Thành công"; case 3 -> "Thất bại"; default -> "Chưa thi công";
                    };
                    // regDetailCode = "CH00087088-2" (mã cơ hội-TK)
                    String regDetailCode = firstText(item, "regDetailCode", "oppCode", "regCode");
                    deploys.add(Map.of(
                            "regId",            regId,
                            "oppCode",          regDetailCode,
                            "contractNo",       contract,
                            "phoneNumber",      phone,
                            "saleman",          saleman,
                            "deployStatus",     statusText,
                            "deployStatusRaw",  status,
                            "registrationType", regType
                    ));
                }
            }

            int total = data.path("total").asInt(data.path("totalCount").asInt(deploys.size()));
            return GenerationResult.builder(type())
                    .put("deploys", deploys)
                    .put("total", total)
                    .put("page", page)
                    .put("pageSize", pageSize)
                    .put("rawData", root)
                    .durationMs(System.currentTimeMillis() - t0)
                    .build();
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("Parse response lỗi: " + e.getMessage(), e); }
    }

    private long firstLong(JsonNode node, String... keys) {
        for (String k : keys) { long v = node.path(k).asLong(-1); if (v > 0) return v; }
        return 0;
    }

    private String firstText(JsonNode node, String... keys) {
        for (String k : keys) {
            String v = node.path(k).asText("");
            if (v != null && !v.isBlank() && !v.equals("null")) return v;
        }
        return "";
    }
}
