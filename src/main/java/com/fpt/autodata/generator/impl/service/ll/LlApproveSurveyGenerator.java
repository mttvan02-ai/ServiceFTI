package com.fpt.autodata.generator.impl.service.ll;

import com.fasterxml.jackson.databind.JsonNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.springframework.stereotype.Component;

import java.io.InputStream;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Bước 3 — duyệt phiếu khảo sát LL tới "Thành công" (màn /sm/v2/ll/surveys/:id).
 *
 * <p>Body bắt từ request thật 2026-11-30 (HNDK002149 / survey 44148, user chỉ quy trình):
 * <ol>
 *   <li>{@code PUT surveys/{registrationAddressId}/service-info} {portInterfaceCode, connectorStandardCode,
 *       cableRequestCode, cableTypeRefId[, cableTypeInternationalCode]} — bắt buộc trước Giám sát.</li>
 *   <li>{@code POST surveys/{id}/subscription} {subscriptionCode:"611"(Hạ tầng FTI), surveyDate, surveyFinalDate, ...}.</li>
 *   <li>{@code POST surveys/construction-plan-images} multipart "File" → {fileId, fileName} (≥1 ảnh bắt buộc).</li>
 *   <li>{@code POST surveys/{id}/access} {accessCode:"607"(FTI), statusCode:"204", constructionPlans:[{ring, switchOlt, portInfo, approveDate, images}]}.</li>
 *   <li>{@code POST surveys/{id}/core} {statusCode:"204", deliveryCustomerDate, returnDate, constructionPlans:[{images}]}.</li>
 *   <li>{@code PUT surveys/{id}/final-status} {finalStatusCode:"204", ftiTechFollow}.</li>
 * </ol>
 * Bước nào phiếu đã có (subscriptionId/accessId/coreId, portInterfaceCode, finalStatusCode=204) thì bỏ qua.
 */
@Component
public class LlApproveSurveyGenerator implements Generator {

    static final String SUCCESS = "204";
    private static final DateTimeFormatter DT = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss");

    private final LlSmApiSupport api;

    public LlApproveSurveyGenerator(LlSmApiSupport api) { this.api = api; }

    @Override public String type()        { return "ll.approve-survey"; }
    @Override public String displayName() { return "LL · Duyệt phiếu khảo sát (bước 3)"; }
    @Override public String category()    { return "LL-FLOW"; }
    @Override public String description() {
        return "Thông tin dịch vụ → Giám sát (Thuê bao/Access/Core) → Kết quả cuối cùng = Thành công.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM token (tài khoản duyệt)").required(),
            ParamSpec.text("surveyCode").label("Mã phiếu ĐK (vd HNDK002149) hoặc id khảo sát").required(),
            ParamSpec.text("ftiTechFollow").label("NV kỹ thuật FTI follow").required(),
            ParamSpec.text("portInterfaceCode").label("Port Interface").defaultValue("1711"),
            ParamSpec.text("cableRequestCode").label("Yêu cầu cáp").defaultValue("6001"),
            ParamSpec.text("connectorStandardCode").label("Chuẩn đấu nối").defaultValue("6101"),
            ParamSpec.text("cableTypeRefId").label("Loại cáp (id)").defaultValue("62"),
            ParamSpec.text("cableTypeInternationalCode").label("Loại cáp quốc tế (địa chỉ Quốc tế)"),
            ParamSpec.text("subscriptionCode").label("Đơn vị KS thuê bao").defaultValue("611"),
            ParamSpec.text("accessCode").label("Đơn vị KS Access").defaultValue("607"),
            ParamSpec.text("ring").label("Ring").defaultValue("Cacti"),
            ParamSpec.text("switchOlt").label("Switch/OLT").defaultValue("1"),
            ParamSpec.text("portInfo").label("Port").defaultValue("1000"),
            ParamSpec.text("stopAfter").label("Dừng sau bước (service-info | supervision) — trống = chạy hết")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String token = Params.requireString(p, "smToken");
        String code = Params.requireString(p, "surveyCode").trim().toUpperCase();
        String follow = Params.requireString(p, "ftiTechFollow").trim();
        List<String> log = new ArrayList<>();

        List<Integer> ids = resolveSurveyIds(code, token, log);
        if (ids.isEmpty()) throw new GeneratorException("Không tìm thấy khảo sát nào cho " + code);

        byte[] img = loadDummyPng();
        String today = LocalDate.now().toString();
        List<Map<String, Object>> results = new ArrayList<>();
        for (int id : ids) {
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("surveyId", id);
            try {
                JsonNode d = mustOk(api.call("GET", "surveys/" + id, token, null), "GET surveys/" + id).path("data");
                JsonNode sv = d.path("survey");
                JsonNode addr = d.path("registrationAddress");
                r.put("surveyCode", sv.path("code").asText());
                r.put("registrationCode", d.path("registration").path("code").asText());
                if (SUCCESS.equals(sv.path("finalStatusCode").asText())) {
                    r.put("status", "Đã Thành công từ trước — bỏ qua");
                    results.add(r);
                    continue;
                }
                // 1. Thông tin dịch vụ
                if (addr.path("portInterfaceCode").asText("").isBlank()) {
                    Map<String, Object> si = new LinkedHashMap<>();
                    si.put("portInterfaceCode", opt(p, "portInterfaceCode", "1711"));
                    si.put("connectorStandardCode", opt(p, "connectorStandardCode", "6101"));
                    si.put("cableRequestCode", opt(p, "cableRequestCode", "6001"));
                    si.put("cableTypeRefId", Integer.parseInt(opt(p, "cableTypeRefId", "62")));
                    if ("5902".equals(addr.path("deploymentAddressTypeCode").asText())) {
                        si.put("cableTypeInternationalCode", intlCable(p, token));
                    }
                    mustOk(api.call("PUT", "surveys/" + addr.path("id").asInt() + "/service-info", token, si), "service-info");
                    log.add(id + ": service-info OK");
                }
                String stopAfter = Params.optString(p, "stopAfter", "");
                if ("service-info".equals(stopAfter)) { r.put("status", "Dừng sau Thông tin dịch vụ"); results.add(r); continue; }
                // 2a. Thuê bao
                if (sv.path("subscriptionId").asLong(0) <= 0) { // BMS trả 0 (không phải null) khi chưa tạo
                    Map<String, Object> b = new LinkedHashMap<>();
                    b.put("subscriptionCode", opt(p, "subscriptionCode", "611"));
                    b.put("note", null);
                    b.put("surveyRecommendedDate", null);
                    b.put("surveyAppointmentDate", null);
                    b.put("surveyFinalDate", LocalDateTime.now().format(DT));
                    b.put("surveyDate", today);
                    mustOk(api.call("POST", "surveys/" + id + "/subscription", token, b), "subscription");
                    log.add(id + ": thuê bao OK");
                }
                // 2b. Access
                if (sv.path("accessId").asLong(0) <= 0) { // BMS trả 0 (không phải null) khi chưa tạo
                    Map<String, Object> plan = new LinkedHashMap<>();
                    plan.put("popPlus", null);
                    plan.put("ring", opt(p, "ring", "Cacti"));
                    plan.put("switchOlt", opt(p, "switchOlt", "1"));
                    plan.put("portInfo", opt(p, "portInfo", "1000"));
                    plan.put("expectedCost", null);
                    plan.put("approveDate", today);
                    plan.put("images", List.of(upload(img, token)));
                    Map<String, Object> b = dates(today);
                    b.put("accessCode", opt(p, "accessCode", "607"));
                    b.put("constructionPlans", List.of(plan));
                    mustOk(api.call("POST", "surveys/" + id + "/access", token, b), "access");
                    log.add(id + ": access OK");
                }
                // 2c. Core
                if (sv.path("coreId").asLong(0) <= 0) { // BMS trả 0 (không phải null) khi chưa tạo
                    Map<String, Object> b = dates(today);
                    b.put("mPopSdhNode", null);
                    b.put("interfaceCode", null);
                    b.put("deliveryCustomerDate", today);
                    b.put("returnDate", today);
                    b.put("constructionPlans", List.of(Map.of("images", List.of(upload(img, token)))));
                    mustOk(api.call("POST", "surveys/" + id + "/core", token, b), "core");
                    log.add(id + ": core OK");
                }
                if ("supervision".equals(stopAfter)) { r.put("status", "Dừng sau Giám sát (chưa chốt kết quả)"); results.add(r); continue; }
                // 3. Kết quả khảo sát cuối cùng
                Map<String, Object> fs = new LinkedHashMap<>();
                fs.put("finalStatusCode", SUCCESS);
                fs.put("ftiTechFollow", follow);
                LlSmApiSupport.Result fr = api.call("PUT", "surveys/" + id + "/final-status", token, fs);
                // Một số loại (vd FTTH OFFNET) bắt buộc "Bản vẽ/phương án thi công" → topology = JSON-string {fileId,fileName}
                // (bắt request thật HNDK002155 / 44154). Chỉ gửi khi BMS đòi.
                if ("TOPOLOGY_REQUIRED".equals(fr.json() == null ? "" : fr.json().path("code").asText())) {
                    fs.put("topology", LlSmApiSupport.MAPPER.writeValueAsString(upload(img, token)));
                    fr = api.call("PUT", "surveys/" + id + "/final-status", token, fs);
                    log.add(id + ": gửi kèm bản vẽ/phương án thi công (topology)");
                }
                mustOk(fr, "final-status");
                JsonNode after = api.call("GET", "surveys/" + id, token, null).json().path("data").path("survey");
                r.put("status", after.path("finalStatusName").asText("?"));
                log.add(id + ": final-status → " + r.get("status"));
            } catch (Exception e) {
                r.put("status", "LỖI: " + e.getMessage());
                log.add(id + ": " + e.getMessage());
            }
            results.add(r);
        }
        return GenerationResult.builder(type())
            .put("surveys", results)
            .log(log)
            .durationMs(System.currentTimeMillis() - t0)
            .build();
    }

    private List<Integer> resolveSurveyIds(String code, String token, List<String> log) {
        if (code.matches("\\d+")) return List.of(Integer.parseInt(code));
        JsonNode r = mustOk(api.call("GET", "surveys?searchText=" + java.net.URLEncoder.encode(code, java.nio.charset.StandardCharsets.UTF_8)
            + "&pageNumber=1&pageSize=50", token, null), "tìm khảo sát").path("data");
        JsonNode items = r.isArray() ? r : r.path("items");
        List<Integer> ids = new ArrayList<>();
        for (JsonNode it : items) {
            String rc = it.path("registrationCode").asText("").toUpperCase();
            if (rc.equals(code) || rc.startsWith(code + "-")) ids.add(it.path("id").asInt());
        }
        log.add("Tìm " + code + " → " + ids.size() + " khảo sát " + ids);
        return ids;
    }

    private static Map<String, Object> dates(String today) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("surveyRecommendedDate", today);
        b.put("surveyAppointmentDate", today);
        b.put("surveyFinalDate", today);
        b.put("reasonCode", null);
        b.put("statusCode", SUCCESS);
        b.put("reasonNotOkCode", null);
        b.put("note", null);
        return b;
    }

    private Map<String, Object> upload(byte[] img, String token) {
        JsonNode d = mustOk(api.uploadFile("surveys/construction-plan-images", token, "File", "dummy.png", "image/png", img),
            "upload ảnh phương án").path("data");
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("fileId", d.path("fileId").asText());
        m.put("fileName", d.path("fileName").asText("dummy.png"));
        return m;
    }

    private String intlCable(Map<String, Object> p, String token) {
        String v = Params.optString(p, "cableTypeInternationalCode", "");
        if (v != null && !v.isBlank()) return v.trim();
        JsonNode l = api.call("GET", "lookups/cable-international-types", token, null).json().path("data");
        return l.isArray() && l.size() > 0 ? l.get(0).path("code").asText() : null;
    }

    private static String opt(Map<String, Object> p, String k, String def) {
        String v = Params.optString(p, k, def);
        return v == null || v.isBlank() ? def : v.trim();
    }

    private static JsonNode mustOk(LlSmApiSupport.Result r, String what) {
        if (!r.ok()) {
            String j = String.valueOf(r.json());
            throw new GeneratorException(what + " thất bại (HTTP " + r.status() + "): " + (j.length() > 500 ? j.substring(0, 500) + "…" : j));
        }
        return r.json();
    }

    private static byte[] loadDummyPng() {
        try (InputStream in = LlApproveSurveyGenerator.class.getClassLoader().getResourceAsStream("file/dummy.png")) {
            if (in == null) throw new GeneratorException("Thiếu resource file/dummy.png");
            return in.readAllBytes();
        } catch (GeneratorException e) {
            throw e;
        } catch (Exception e) {
            throw new GeneratorException("Đọc dummy.png lỗi: " + e.getMessage(), e);
        }
    }
}
