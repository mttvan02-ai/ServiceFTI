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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Bước 2 (bản cập nhật) — thêm địa chỉ khảo sát mới vào MỘT PHIẾU ĐÃ TỒN TẠI, không cần tạo
 * Công việc khảo sát (Bước 1) lần nữa.
 *
 * <p>BMS chặn cứng ở 2 lớp đã xác nhận sống 2026-12-02:
 * <ul>
 *   <li>{@code POST works} (Bước 1) cho dịch vụ đã có work: {@code 400 VALIDATION_ERROR
 *       "Dịch vụ của cơ hội đã được tạo công việc."} — 1 dịch vụ/cơ hội chỉ 1 work, vĩnh viễn.</li>
 *   <li>{@code POST registration-addresses/bulk} (tạo MỚI, dùng lại workId cũ) cho work đã có
 *       phiếu: {@code 400 SURVEY_WORK_ID_ALREADY_EXISTS "mã công việc này đã tồn tại"}.</li>
 * </ul>
 * Reverse-engineer 2026-12-02 từ chunk thật của trang {@code /ll/surveys/bms/:workId} (route lazy
 * import {@code index.CcT70VMx.js} từ main bundle {@code index.kn8amSz4.js}): trang này tái dùng
 * CHUNG 1 form cho cả tạo mới lẫn sửa phiếu đã có (toggle bằng {@code isEditMode}/{@code o} =
 * registrationCode có sẵn hay không) — {@code handleSave: () => o ? update(o) : create()}. Hàm
 * build body cập nhật ({@code bo(rows, registrationCode)}, hàm ẩn danh trong chunk) cho thấy PUT
 * dùng payload KIỂU DELTA, không gửi lại các dòng cũ:
 * <pre>{@code
 * PUT /sm/v2/ll/api/v1/registration-addresses/bulk
 * { registrationCode, deletedAddressIds: [],
 *   updatedDomesticAddresses: [], updatedInternationalAddresses: [], updatedDcAddresses: [],
 *   newDomesticAddresses: [...], newInternationalAddresses: [...], newDcAddresses: [...] }
 * }</pre>
 * Mỗi dòng trong {@code new*Addresses} có đúng shape như {@code ll.create-survey-request} (xem đó
 * để biết field). KHÔNG cần workId/saleMan/priorityWork/serviceTypeId — endpoint cập nhật chỉ cần
 * registrationCode của phiếu đã có + danh sách delta.</p>
 */
@Component
public class LlAddSurveyAddressGenerator implements Generator {

    private final LlSmApiSupport api;

    public LlAddSurveyAddressGenerator(LlSmApiSupport api) { this.api = api; }

    @Override public String type()        { return "ll.add-survey-address"; }
    @Override public String displayName() { return "LL · Thêm địa chỉ khảo sát vào phiếu đã có (Bước 2 — cập nhật)"; }
    @Override public String category()    { return "LL"; }
    @Override public String description() {
        return "PUT registration-addresses/bulk (delta) — thêm địa chỉ mới vào phiếu khảo sát ĐÃ TỒN TẠI, " +
               "không cần tạo lại Công việc khảo sát (BMS chỉ cho 1 work/dịch vụ/cơ hội).";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM token (của Sale)").required(),
            ParamSpec.text("registrationCode").label("Mã phiếu khảo sát đã có (vd HNDK002176-0004)").required(),
            ParamSpec.text("domesticAddresses").label("Địa chỉ Trong nước MỚI (JSON array)"),
            ParamSpec.text("internationalAddresses").label("Địa chỉ Quốc tế MỚI (JSON array)"),
            ParamSpec.text("dcAddresses").label("Địa chỉ Trong DC MỚI (JSON array)")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String token = Params.requireString(p, "smToken");
        String registrationCode = Params.requireString(p, "registrationCode").trim();
        List<Map<String, Object>> addresses = parseAddresses(p.get("domesticAddresses"), "domesticAddresses");
        List<Map<String, Object>> intlAddresses = parseAddresses(p.get("internationalAddresses"), "internationalAddresses");
        List<Map<String, Object>> dcAddresses = parseAddresses(p.get("dcAddresses"), "dcAddresses");
        if (addresses.isEmpty() && intlAddresses.isEmpty() && dcAddresses.isEmpty()) {
            throw new GeneratorException("Vui lòng thêm ít nhất 1 địa chỉ khảo sát mới vào danh sách.");
        }
        List<String> log = new ArrayList<>();

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("registrationCode", registrationCode);
        body.put("deletedAddressIds", List.of());
        body.put("updatedDomesticAddresses", List.of());
        body.put("updatedInternationalAddresses", List.of());
        body.put("updatedDcAddresses", List.of());
        body.put("newDomesticAddresses", addresses);
        body.put("newInternationalAddresses", intlAddresses);
        body.put("newDcAddresses", dcAddresses);

        LlSmApiSupport.Result r = api.call("PUT", "registration-addresses/bulk", token, body);
        log.add("PUT registration-addresses/bulk → HTTP " + r.status() + " " + truncate(String.valueOf(r.json()), 800));
        if (!r.ok()) {
            throw new GeneratorException("Cập nhật phiếu khảo sát thất bại (HTTP " + r.status() + "): " + truncate(String.valueOf(r.json()), 800));
        }
        JsonNode d = r.json().path("data");
        GenerationResult.Builder b = GenerationResult.builder(type())
            .put("registrationCode", registrationCode)
            .put("addedDomestic", addresses.size())
            .put("addedInternational", intlAddresses.size())
            .put("addedDc", dcAddresses.size())
            .put("request", body)
            .log(log)
            .durationMs(System.currentTimeMillis() - t0);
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

    private static String truncate(String s, int n) {
        return s == null ? "" : s.length() > n ? s.substring(0, n) + "…" : s;
    }
}
