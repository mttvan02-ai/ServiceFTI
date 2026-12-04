package com.fpt.autodata.generator.impl.service.ll.registration;

import com.fpt.autodata.generator.impl.service.ll.shared.LlSmApiSupport;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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
 * LL — "Bước 4 — Tạo hợp đồng / phụ lục" thật: lưu cước chi tiết theo từng địa chỉ triển khai
 * (màn React {@code /ll/bms/charge-details}, reverse-engineer 2026-12-03 từ bundle
 * {@code sm/v2/assets/index.BTIij5X3.js} — chunk lazy-load của route {@code /ll/bms/charge-details}).
 *
 * <p>Đọc (chưa cần generator riêng, dùng lại {@code ll.api-get} với path
 * {@code bms-charge-details?refCode=<CH>_<registrationId>&serviceGroupId=11000&serviceTypeId=<id>}):
 * trả {@code {contractValue, paymentTypeCode, paymentTypeName, readOnly, rows:[{rowNumber, totalRows,
 * refCode, refKey, serviceGroupId/Name, serviceTypeId/Name, registrationCode, address, isExist,
 * bandwidth, internationalBandwidth}]}} — mỗi {@code row} là 1 địa chỉ đã khảo sát (từ
 * {@code registration/integrated-service-deploy-link}) chờ nhập cước.</p>
 *
 * <p>Ghi — {@code POST bms-charge-details} body (khớp hàm minified {@code Nt} trong bundle):</p>
 * <pre>{@code
 * {
 *   "refCode": "<CH>_<registrationId>", "serviceTypeId": .., "serviceGroupId": 11000,
 *   "isIntergratedService": false,
 *   "chargeCurrentDetails": [
 *     { "paymentTypeCode": "3901|3902", "totalAmt": .., "registrationCode": "..",
 *       "initialFee": .., "totalMonth": .., "bandwidth": .., "internationalBandwidth": .. }
 *   ]
 * }
 * }</pre>
 *
 * <p>{@code paymentTypeCode}: {@code 3901}="Trả trước" (field {@code totalMonth} = số tháng trả
 * trước bắt buộc), {@code 3902}="Trả hàng tháng"/"trả sau" ({@code totalMonth} luôn 0). Validate
 * CLIENT-SIDE (không chắc server có lặp lại): tổng {@code (totalAmt+initialFee)} của TẤT CẢ dòng
 * phải khớp {@code contractValue} của registration (trừ khi {@code isIntergratedService=true}) —
 * đây là lý do UI "Bước 4" chia đều cước 1 lần/cước tháng người dùng nhập cho N địa chỉ được tick,
 * thay vì bắt nhập tay từng dòng.</p>
 */
@Component
public class LlSaveChargeDetailsGenerator implements Generator {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private final LlSmApiSupport api;

    public LlSaveChargeDetailsGenerator(LlSmApiSupport api) { this.api = api; }

    @Override public String type()        { return "ll.save-charge-details"; }
    @Override public String displayName() { return "LL · Lưu cước chi tiết (Bước 4 — Tạo hợp đồng/PL)"; }
    @Override public String category()    { return "LL"; }
    @Override public String description() {
        return "POST sm/v2/ll/api/v1/bms-charge-details — nhập cước (phí khởi tạo/cước trả trước"
            + " hoặc hàng tháng) cho từng địa chỉ triển khai đã khảo sát, sinh hợp đồng/phụ lục LL.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM token (auth.get-sm-token-api)").required(),
            ParamSpec.text("refCode").label("RefCode (CH..._registrationId)").required(),
            ParamSpec.text("serviceGroupId").label("Service Group Id").defaultValue("11000").required(),
            ParamSpec.text("serviceTypeId").label("Service Type Id").required(),
            ParamSpec.bool("isIntegratedService").label("isIntergratedService").defaultValue(false),
            ParamSpec.enumOf("paymentTypeCode", List.of("3901", "3902"))
                .label("Hình thức cước (3901 Trả trước / 3902 Trả hàng tháng)").defaultValue("3902"),
            ParamSpec.text("chargeCurrentDetailsJson").label("chargeCurrentDetails (JSON array)").required()
                .hint("mỗi phần tử: registrationCode, initialFee, totalAmt, totalMonth, bandwidth, internationalBandwidth")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String token = Params.requireString(p, "smToken");
        String refCode = Params.requireString(p, "refCode").trim();
        long serviceGroupId = parseLong(Params.optString(p, "serviceGroupId", "11000"));
        long serviceTypeId = parseLong(Params.requireString(p, "serviceTypeId"));
        boolean isIntegratedService = Boolean.TRUE.equals(p.get("isIntegratedService"))
            || "true".equalsIgnoreCase(String.valueOf(p.get("isIntegratedService")));
        String paymentTypeCode = Params.optString(p, "paymentTypeCode", "3902");

        JsonNode detailsNode;
        try {
            detailsNode = MAPPER.readTree(Params.requireString(p, "chargeCurrentDetailsJson"));
        } catch (Exception e) {
            throw new GeneratorException("chargeCurrentDetailsJson không phải JSON hợp lệ: " + e.getMessage(), e);
        }
        if (!detailsNode.isArray() || detailsNode.isEmpty()) {
            throw new GeneratorException("chargeCurrentDetailsJson phải là 1 mảng, >= 1 phần tử.");
        }

        List<Map<String, Object>> chargeCurrentDetails = new ArrayList<>();
        for (JsonNode row : detailsNode) {
            Map<String, Object> d = new LinkedHashMap<>();
            d.put("paymentTypeCode", paymentTypeCode);
            d.put("totalAmt", row.path("totalAmt").asLong(0));
            d.put("registrationCode", row.path("registrationCode").asText(""));
            d.put("initialFee", row.path("initialFee").asLong(0));
            d.put("totalMonth", row.path("totalMonth").asInt(0));
            if (row.hasNonNull("bandwidth")) d.put("bandwidth", row.get("bandwidth").asInt());
            if (row.hasNonNull("internationalBandwidth")) d.put("internationalBandwidth", row.get("internationalBandwidth").asInt());
            chargeCurrentDetails.add(d);
        }

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("refCode", refCode);
        body.put("serviceTypeId", serviceTypeId);
        body.put("serviceGroupId", serviceGroupId);
        body.put("isIntergratedService", isIntegratedService);
        body.put("chargeCurrentDetails", chargeCurrentDetails);

        LlSmApiSupport.Result r = api.call("POST", "bms-charge-details", token, body);
        if (!r.ok()) {
            throw new GeneratorException("POST " + r.url() + " → HTTP " + r.status() + ": " + r.json());
        }

        GenerationResult.Builder b = GenerationResult.builder(type())
            .put("url", r.url())
            .put("status", r.status())
            .put("requestBody", body)
            .durationMs(System.currentTimeMillis() - t0);
        Object data = r.dataAsJava();
        if (data != null) b.put("data", data);
        return b.build();
    }

    private static long parseLong(String s) {
        try { return Long.parseLong(s.trim()); }
        catch (Exception e) { throw new GeneratorException("Giá trị số không hợp lệ: " + s); }
    }
}
