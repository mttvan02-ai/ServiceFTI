package com.fpt.autodata.generator.impl.service.ll.survey;

import com.fpt.autodata.generator.impl.service.ll.shared.LlSmApiSupport;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Bước 2 — tạo phiếu "Yêu cầu khảo sát" LL (màn /sm/v2/ll/surveys/create/:workId).
 *
 * <p>Reverse-engineer 2026-11-30 từ bundle sm/v2 (chunk index.IfJb6yjK, hàm handleSave):
 * <ol>
 *   <li>{@code GET registrations/by-work-id/{workId}/integrated-info} → serviceTypeCode,
 *       saleMan, priorityWork, oppId, refCode (thông tin BMS của work bước 1).</li>
 *   <li>{@code POST registration-addresses/bulk} body {workId, saleMan, priorityWork(map 1→3,2→2,else 1),
 *       bmsOpportunity, bmsRefCode, regionCode, emails[], serviceTypeId, isConnectHA.. (Cloud connect),
 *       note, domesticAddresses[], internationalAddresses[], dcAddresses[]} → data.registrationCode.</li>
 * </ol>
 * Một dòng domesticAddresses: {regionCode, branchCode, provinceId, wardId, street, address,
 * building, contactName, contactPhone, contactEmail, isMainAddress, mainAddressNote,
 * isNeedSolution, surveyPlanDate(YYYY-MM-DD), deployPlanDate, channelTypeCode(number),
 * hirePartnerCode, bandwidth, internationalBandwidth}.</p>
 */
@Component
public class LlCreateSurveyRequestGenerator implements Generator {

    private final LlSmApiSupport api;

    public LlCreateSurveyRequestGenerator(LlSmApiSupport api) { this.api = api; }

    @Override public String type()        { return "ll.create-survey-request"; }
    @Override public String displayName() { return "LL · Tạo phiếu yêu cầu khảo sát (bước 2)"; }
    @Override public String category()    { return "LL"; }
    @Override public String description() {
        return "GET registrations/by-work-id/{workId}/integrated-info → POST registration-addresses/bulk.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM token (của Sale)").required(),
            ParamSpec.text("workId").label("workId (từ bước 1)").required(), // text: kiểu number bị UI render thành thanh trượt
            ParamSpec.text("regionCode").label("Vùng (HN | HCM)").required(),
            ParamSpec.text("emails").label("Email nắm thông tin (; ngăn cách)").required(),
            ParamSpec.text("domesticAddresses").label("Địa chỉ Trong nước (JSON array)"),
            ParamSpec.text("internationalAddresses").label("Địa chỉ Quốc tế (JSON array)"),
            ParamSpec.text("dcAddresses").label("Địa chỉ Trong DC (JSON array)"),
            ParamSpec.text("cloudConnect").label("Cloud connect — khối CSP (JSON object, chỉ 11017)")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String token = Params.requireString(p, "smToken");
        int workId = Params.optInt(p, "workId", 0);
        if (workId <= 0) throw new GeneratorException("Thiếu workId hợp lệ (tạo ở bước 1).");
        // 3 loại địa chỉ (SPA: an={domestic:"5901",international:"5902",dc:"5903"}) gửi 3 mảng riêng.
        List<Map<String, Object>> addresses = parseAddresses(p.get("domesticAddresses"), "domesticAddresses");
        List<Map<String, Object>> intlAddresses = parseAddresses(p.get("internationalAddresses"), "internationalAddresses");
        List<Map<String, Object>> dcAddresses = parseAddresses(p.get("dcAddresses"), "dcAddresses");
        if (addresses.isEmpty() && intlAddresses.isEmpty() && dcAddresses.isEmpty()) throw new GeneratorException("Vui lòng thêm ít nhất 1 địa chỉ khảo sát vào danh sách.");
        List<String> emails = Arrays.stream(Params.requireString(p, "emails").split("[;,]"))
            .map(String::trim).filter(s -> !s.isEmpty()).toList();
        List<String> log = new ArrayList<>();

        LlSmApiSupport.Result info = api.call("GET", "registrations/by-work-id/" + workId + "/integrated-info", token, null);
        log.add("GET integrated-info → HTTP " + info.status());
        if (!info.ok()) {
            throw new GeneratorException("Không đọc được thông tin work " + workId + " từ BMS (HTTP " + info.status() + "): " + info.json());
        }
        JsonNode g = info.json().path("data");
        String serviceTypeCode = g.path("serviceTypeCode").asText(null);
        if (serviceTypeCode == null || serviceTypeCode.isBlank()) {
            throw new GeneratorException("Chưa lấy được Loại dịch vụ của workId " + workId + " từ BMS: " + g);
        }
        int pw = g.path("priorityWork").asInt(0);

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("workId", workId);
        body.put("saleMan", g.path("saleMan").isMissingNode() || g.path("saleMan").isNull() ? null : g.path("saleMan").asText());
        body.put("priorityWork", pw == 1 ? 3 : pw == 2 ? 2 : 1); // SPA: It=e=>e===1?3:e===2?2:1
        body.put("bmsOpportunity", g.path("oppId").isNull() || g.path("oppId").isMissingNode() ? null : g.path("oppId").asText());
        body.put("bmsRefCode", g.path("refCode").isNull() || g.path("refCode").isMissingNode() ? null : g.path("refCode").asText());
        body.put("regionCode", Params.requireString(p, "regionCode").trim());
        body.put("emails", emails);
        body.put("serviceTypeId", Integer.parseInt(serviceTypeCode));
        // Cloud connect (11017): khối CSP ở header (SPA: y?Y.xxx??null:null) — loại khác gửi null.
        Map<String, Object> cc = parseObject(p.get("cloudConnect"));
        boolean isCc = "11017".equals(serviceTypeCode.trim());
        for (String k : List.of("isConnectHA", "directionConnectionCSPCode", "regionConnectionCSPCode",
                "portConnection", "connectionCSPTypeCode", "note")) {
            Object v = isCc ? cc.get(k) : null;
            body.put(k, v instanceof String str && str.isBlank() ? null : v);
        }
        body.put("domesticAddresses", addresses);
        body.put("internationalAddresses", intlAddresses);
        body.put("dcAddresses", dcAddresses);

        LlSmApiSupport.Result r = api.call("POST", "registration-addresses/bulk", token, body);
        log.add("POST registration-addresses/bulk → HTTP " + r.status() + " " + truncate(String.valueOf(r.json()), 800));
        if (!r.ok()) {
            throw new GeneratorException("Tạo phiếu khảo sát thất bại (HTTP " + r.status() + "): " + truncate(String.valueOf(r.json()), 800));
        }
        JsonNode d = r.json().path("data");
        GenerationResult.Builder b = GenerationResult.builder(type())
            .put("workId", workId)
            .put("serviceTypeId", body.get("serviceTypeId"))
            .put("request", body)
            .log(log)
            .durationMs(System.currentTimeMillis() - t0);
        if (d.hasNonNull("registrationCode")) b.put("registrationCode", d.path("registrationCode").asText());
        if (!d.isMissingNode() && !d.isNull()) b.put("response", LlSmApiSupport.MAPPER.convertValue(d, Object.class));
        return b.build();
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> parseAddresses(Object raw, String name) {
        if (raw == null || raw.toString().isBlank()) return List.of();
        if (raw instanceof List<?> l) return (List<Map<String, Object>>) l;
        try {
            return LlSmApiSupport.MAPPER.readValue(raw.toString(), new TypeReference<List<Map<String, Object>>>() {});
        } catch (Exception e) {
            throw new GeneratorException(name + " không phải JSON array hợp lệ: " + e.getMessage());
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> parseObject(Object raw) {
        if (raw == null || raw.toString().isBlank()) return Map.of();
        if (raw instanceof Map<?, ?> m) return (Map<String, Object>) m;
        try {
            return LlSmApiSupport.MAPPER.readValue(raw.toString(), new TypeReference<Map<String, Object>>() {});
        } catch (Exception e) {
            throw new GeneratorException("cloudConnect không phải JSON object hợp lệ: " + e.getMessage());
        }
    }

    private static String truncate(String s, int n) {
        return s == null ? "" : s.length() > n ? s.substring(0, n) + "…" : s;
    }
}
