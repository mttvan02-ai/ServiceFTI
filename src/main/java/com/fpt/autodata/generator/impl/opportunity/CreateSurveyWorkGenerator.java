package com.fpt.autodata.generator.impl.opportunity;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fpt.autodata.config.AutodataProperties;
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
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Tạo "Yêu cầu khảo sát" cho 1 dịch vụ của cơ hội = BMS Work type 4 (Survey).
 *
 * <p>Reverse-engineer 2026-11-30 từ bundle bmsv2 (chunk work-status.enum,
 * MapToCreateRequest + form "Tạo công việc"): {@code POST /api/works} body =
 * createWorkCommand {name, opportunityId, type, serviceTypeId, serviceGroupId,
 * serviceId, servicePackId, idOfServiceTypeInPack, deadline, priority,
 * executiveName, description, attachedFileIds}. Response mang {@code workId} +
 * {@code redirectUrl} = form khảo sát của tool dịch vụ (SM: /sm/v2/sd/surveys/create?workId=,
 * LL: app /ll) — bước nhập thông tin chi tiết riêng của dịch vụ.</p>
 *
 * <p>Danh sách dịch vụ khảo sát được: {@code GET /api/works/opportunity-service?oppId=}
 * → data.surveys[]. Người thực hiện (type Survey): {@code GET /api/opportunities/{id}/members}
 * lọc position 1|2. Token = token BMS của SALE (người tạo công việc).</p>
 */
@Component
public class CreateSurveyWorkGenerator implements Generator {

    private static final int TYPE_SURVEY = 4;
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final AutodataProperties properties;

    public CreateSurveyWorkGenerator(AutodataProperties properties) {
        this.properties = properties;
    }

    @Override public String type()        { return "opportunity.create-survey-work"; }
    @Override public String displayName() { return "Tạo Yêu cầu khảo sát (BMS Work type 4)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "POST /api/works type=4 cho 1 dịch vụ của cơ hội → workId + link form khảo sát của tool dịch vụ.";
    }
    @Override public String signature() { return "POST {api.baseUrl}/works"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("bearerToken").label("Bearer token BMS (của Sale)").required(),
            ParamSpec.text("opportunityId").label("Mã cơ hội").required().placeholder("CH00086717"),
            ParamSpec.number("serviceId").label("serviceId (works/opportunity-service)").required(),
            ParamSpec.number("serviceTypeId").label("serviceTypeId").required(),
            ParamSpec.number("serviceGroupId").label("serviceGroupId").required(),
            ParamSpec.number("servicePackId").label("servicePackId (nếu gói)"),
            ParamSpec.number("idOfServiceTypeInPack").label("idOfServiceTypeInPack (nếu gói)"),
            ParamSpec.text("name").label("Tên công việc").required(),
            ParamSpec.text("deadline").label("Thời hạn (yyyy-MM-dd)").placeholder("2026-12-07"),
            ParamSpec.enumOf("priority", List.of("1", "2", "3")).label("Độ ưu tiên (1 Cao · 2 TB · 3 Thấp)")
                .defaultValue("2"),
            ParamSpec.text("executiveName").label("Người thực hiện (username)").required(),
            ParamSpec.text("description").label("Mô tả").required()
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String token   = Params.requireString(p, "bearerToken");
        String baseUrl = properties.getApi().getBaseUrl().replaceAll("/$", "");
        String deadline = Params.optString(p, "deadline", LocalDate.now().plusDays(7).toString()).trim();
        if (deadline.length() == 10) deadline += "T23:59:59"; // form gửi "YYYY-MM-DDTHH:mm:ss"

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("name", Params.requireString(p, "name").trim());
        body.put("opportunityId", Params.requireString(p, "opportunityId").trim());
        body.put("type", TYPE_SURVEY);
        body.put("serviceTypeId", Params.optInt(p, "serviceTypeId", 0));
        body.put("serviceGroupId", Params.optInt(p, "serviceGroupId", 0));
        body.put("serviceId", Params.optInt(p, "serviceId", 0));
        int packId = Params.optInt(p, "servicePackId", 0);
        int inPack = Params.optInt(p, "idOfServiceTypeInPack", 0);
        if (packId > 0) body.put("servicePackId", packId);
        if (inPack > 0) body.put("idOfServiceTypeInPack", inPack);
        body.put("deadline", deadline);
        body.put("priority", Params.optInt(p, "priority", 2));
        body.put("executiveName", Params.requireString(p, "executiveName").trim());
        body.put("description", Params.requireString(p, "description").trim());
        body.put("attachedFileIds", List.of());
        if ((int) body.get("serviceId") <= 0) throw new GeneratorException("Thiếu serviceId của dịch vụ.");

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        String url = baseUrl + "/works";
        HttpResponse<String> resp;
        String json;
        try {
            json = MAPPER.writeValueAsString(body);
            log.add("POST " + url + " " + json);
            HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(properties.getApi().getTimeoutSeconds())).build();
            resp = client.send(HttpRequest.newBuilder()
                    .uri(URI.create(url))
                    .timeout(Duration.ofSeconds(properties.getApi().getTimeoutSeconds()))
                    .header("Accept", "application/json, text/plain, */*")
                    .header("Authorization", "Bearer " + token)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(json))
                    .build(), HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            throw new GeneratorException("POST /works lỗi: " + e.getMessage(), e);
        }
        log.add("-> HTTP " + resp.statusCode() + " " + truncate(resp.body(), 1000));
        JsonNode root;
        try { root = MAPPER.readTree(resp.body() == null || resp.body().isBlank() ? "{}" : resp.body()); }
        catch (Exception e) { root = MAPPER.createObjectNode(); }
        if (resp.statusCode() / 100 != 2 || root.path("success").asBoolean(true) == false) {
            throw new GeneratorException("BMS từ chối tạo yêu cầu khảo sát (HTTP " + resp.statusCode() + "): "
                + truncate(resp.body(), 800));
        }

        JsonNode d = root.has("data") ? root.path("data") : root;
        GenerationResult.Builder b = GenerationResult.builder(type())
            .put("opportunityId", body.get("opportunityId"))
            .put("serviceId", body.get("serviceId"))
            .put("request", body)
            .log(log)
            .durationMs(System.currentTimeMillis() - t0);
        if (d.isObject()) {
            if (d.hasNonNull("workId")) b.put("workId", d.path("workId").asText());
            if (d.hasNonNull("redirectUrl")) b.put("redirectUrl", d.path("redirectUrl").asText().trim());
        } else if (!d.isMissingNode() && !d.isNull()) {
            b.put("workId", d.asText());
        }
        b.put("rawResponse", truncate(resp.body(), 2000));
        return b.build();
    }

    private static String truncate(String s, int n) {
        if (s == null) return "";
        return s.length() > n ? s.substring(0, n) + "…" : s;
    }
}
