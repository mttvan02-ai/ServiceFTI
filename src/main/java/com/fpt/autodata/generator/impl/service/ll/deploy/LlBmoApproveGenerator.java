package com.fpt.autodata.generator.impl.service.ll.deploy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import com.fpt.autodata.generator.impl.service.ll.shared.LlSmApiSupport;
import org.springframework.stereotype.Component;

import java.io.InputStream;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Duyệt phiếu YC thuê kênh Offnet trên BMO (SM v2 › Đối tác Offnet (BMO) (LL), {@code /sm/v2/bmo/requests/:id}).
 *
 * <p>HĐ có địa chỉ OFFNET → sau khi CM duyệt HĐ/PL, SM tự sinh 1 phiếu BMO "Tạo mới" (PYCTM…) theo HĐ, mỗi địa chỉ
 * OFFNET là 1 dòng {@code details[]} (mã triển khai HNLL…). Chuỗi API bắt từ UI thật 2026-12-11 (PYCTM00442, DuyVM4):
 * <ol>
 *   <li>approvalStep 2 "Chờ SCS cập nhật": mỗi detail {@code PUT registrations/{id}/scs-detail} (Nhà cung cấp, giá mua…)
 *       rồi {@code POST registrations/{id}/approve-by-scs} (body rỗng) → step 4.</li>
 *   <li>step 4 "Chờ TP/PP SCS duyệt": {@code POST registrations/{id}/approve-by-scs} → step 6.</li>
 *   <li>step 6 "Chờ SCS đóng phiếu": mỗi detail upload {@code POST registrations/attachments} + {@code PUT
 *       registrations/{id}/acceptance-detail} (nghiệm thu — biên bản bắt buộc); rồi {@code POST registrations/{id}/approve}
 *       {description, attachmentsClose} (≥1 file bắt buộc) → step 7 "Hoàn tất".</li>
 * </ol>
 * Nghiệm thu mã OFFNET không qua FPT (6102) làm phiếu triển khai SM tự "Thành công"; OFFNET qua FPT (6101) vẫn phải
 * triển khai thuê bao ISP Khác trên SM (ll.approve-deploy).
 */
@Component
public class LlBmoApproveGenerator implements Generator {

    static final int STEP_SCS_UPDATE = 2, STEP_SCS_MANAGER = 4, STEP_SCS_CLOSE = 6, STEP_DONE = 7;
    static final String B = LlSmApiSupport.BMO_BASE;

    private final LlSmApiSupport api;

    public LlBmoApproveGenerator(LlSmApiSupport api) { this.api = api; }

    @Override public String type()        { return "ll.bmo-approve"; }
    @Override public String displayName() { return "LL · Duyệt BMO (Offnet) theo HĐ"; }
    @Override public String category()    { return "LL-FLOW"; }
    @Override public String description() {
        return "Phiếu YC thuê kênh Offnet (BMO) của HĐ: SCS cập nhật → TP/PP SCS duyệt → nghiệm thu từng mã → đóng phiếu (Hoàn tất).";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM token (acct SCS duyệt BMO, vd DuyVM4)").required(),
            ParamSpec.text("contractNo").label("Số HĐ (vd HNLC01966) hoặc số phiếu BMO (PYCTM…)").required(),
            ParamSpec.text("supplierId").label("Nhà cung cấp (supplierId) — trống = giữ nếu đã có, không thì 405").defaultValue("405"),
            ParamSpec.text("settingBuyPrice").label("Giá mua — chi phí cài đặt (VND)").defaultValue("50000"),
            ParamSpec.text("buyPriceMonth").label("Giá mua — cước tháng (VND)").defaultValue("500000")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String token = Params.requireString(p, "smToken");
        String code = Params.requireString(p, "contractNo").trim().toUpperCase();
        if (code.matches(".+-\\d{3}")) code = code.substring(0, code.lastIndexOf('-'));
        long supplierId = Long.parseLong(Params.optString(p, "supplierId", "405").trim().isEmpty() ? "405" : Params.optString(p, "supplierId", "405").trim());
        long setPrice = Long.parseLong(Params.optString(p, "settingBuyPrice", "50000").trim());
        long monthPrice = Long.parseLong(Params.optString(p, "buyPriceMonth", "500000").trim());
        List<String> log = new ArrayList<>();

        List<JsonNode> regs = findRegistrations(code, token);
        if (regs.isEmpty()) throw new GeneratorException("Không có phiếu BMO nào cho " + code
            + " (HĐ không có địa chỉ OFFNET, hoặc CM chưa duyệt HĐ/PL).");
        byte[] img = loadDummyPng();
        List<Map<String, Object>> out = new ArrayList<>();
        for (JsonNode row : regs) {
            long id = row.path("id").asLong();
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("id", id);
            r.put("registrationNumber", row.path("registrationNumber").asText());
            r.put("contract", row.path("contract").asText());
            r.put("type", row.path("suggestCodeText").asText());
            try {
                r.put("status", approveOne(id, row.path("registrationNumber").asText(), token, supplierId, setPrice, monthPrice, img, log, r));
            } catch (RuntimeException e) {
                r.put("status", "LỖI: " + e.getMessage());
                log.add(row.path("registrationNumber").asText() + ": " + e.getMessage());
            }
            out.add(r);
        }
        return GenerationResult.builder(type())
            .put("registrations", out)
            .put("total", out.size())
            .put("done", out.stream().filter(m -> String.valueOf(m.get("status")).startsWith("Hoàn tất")).count())
            .log(log)
            .durationMs(System.currentTimeMillis() - t0)
            .build();
    }

    private String approveOne(long id, String no, String token, long supplierId, long setPrice, long monthPrice,
                              byte[] img, List<String> log, Map<String, Object> r) {
        JsonNode reg = get(id, token);
        int step = reg.path("approvalStep").asInt();
        r.put("stepBefore", reg.path("approvalStepText").asText());
        List<String> codes = new ArrayList<>();
        reg.path("details").forEach(d -> codes.add(d.path("contractChild").asText()));
        r.put("details", codes);
        if (step == STEP_DONE) return "Hoàn tất (đã có từ trước — bỏ qua)";

        if (step == STEP_SCS_UPDATE) {
            for (JsonNode d : reg.path("details")) {
                mustOk(api.call(B, "PUT", "registrations/" + id + "/scs-detail", token,
                    Map.of("details", List.of(scsDetail(d, supplierId, setPrice, monthPrice)))),
                    "SCS cập nhật mã " + d.path("contractChild").asText());
            }
            log.add(no + ": SCS cập nhật " + codes.size() + " mã triển khai (NCC " + supplierId + ", giá mua " + setPrice + "/" + monthPrice + ")");
            mustOk(api.call(B, "POST", "registrations/" + id + "/approve-by-scs", token, null), "SCS duyệt");
            log.add(no + ": SCS duyệt OK");
            reg = get(id, token);
            step = reg.path("approvalStep").asInt();
        }
        if (step == STEP_SCS_MANAGER) {
            mustOk(api.call(B, "POST", "registrations/" + id + "/approve-by-scs", token, null), "TP/PP SCS duyệt");
            log.add(no + ": TP/PP SCS duyệt OK");
            reg = get(id, token);
            step = reg.path("approvalStep").asInt();
        }
        if (step == STEP_SCS_CLOSE) {
            // Nghiệm thu mã 6102 làm phiếu SM tự "Thành công" → sau đó SM KHOÁ sửa Gói dịch vụ. Chặn nếu phiếu nào còn thiếu gói
            // (HNTK009541/9535/9525 bị vậy — user báo 2026-12-11). Điền gói trước bằng ll.approve-deploy (B5 tự làm).
            List<String> miss = missingPackage(String.valueOf(r.get("contract")), codes, token);
            if (!miss.isEmpty())
                return "Dừng trước nghiệm thu: phiếu triển khai thiếu Gói dịch vụ " + miss
                    + " — điền gói trước (Duyệt triển khai B5), nghiệm thu xong SM không cho sửa.";
            for (JsonNode d : reg.path("details")) {
                String child = d.path("contractChild").asText();
                if (!d.path("acceptanceDate").isNull() && !d.path("acceptanceDate").asText("").isBlank()) continue;
                Map<String, Object> b = new LinkedHashMap<>();
                b.put("detailId", d.path("id").asLong());
                b.put("acceptanceDate", LocalDate.now().toString());
                b.put("acceptanceRecord", fileJson(upload(token, img)));
                b.put("channelCode", "KT-" + child);
                b.put("contractNo", "HDT-" + child);
                mustOk(api.call(B, "PUT", "registrations/" + id + "/acceptance-detail", token, b), "Nghiệm thu mã " + child);
                log.add(no + ": Nghiệm thu " + child + " OK");
            }
            Map<String, Object> close = new LinkedHashMap<>();
            close.put("description", "Đóng phiếu (AutocreateDATA)");
            close.put("attachmentsClose", fileJson(upload(token, img)));
            mustOk(api.call(B, "POST", "registrations/" + id + "/approve", token, close), "Đóng phiếu");
            log.add(no + ": Đóng phiếu OK");
            reg = get(id, token);
            step = reg.path("approvalStep").asInt();
        }
        return step == STEP_DONE ? "Hoàn tất"
            : "Dừng ở bước \"" + reg.path("approvalStepText").asText() + "\" (approvalStep " + step + ") — tool chưa xử lý bước này";
    }

    /** Body 1 phần tử của PUT scs-detail — giữ giá trị sẵn có, chỉ điền chỗ trống (giống form UI). */
    /** Phiếu triển khai SM (chưa Thành công) của các mã HNLL trong phiếu BMO mà loại dịch vụ bắt buộc Gói dịch vụ nhưng còn trống. */
    private List<String> missingPackage(String contract, List<String> children, String token) {
        List<String> miss = new ArrayList<>();
        LlSmApiSupport.Result lr = api.call("GET", "deploys?search=" + contract + "&pageNumber=1&pageSize=100", token, null);
        if (!lr.ok()) return miss; // không đọc được SM → không chặn (giữ hành vi cũ)
        for (JsonNode x : lr.json().path("data").path("items")) {
            if (!contract.equals(x.path("contractNo").asText()) || !children.contains(x.path("appendixContractNo").asText())) continue;
            if ("1".equals(x.path("finalStatusCode").asText())) continue;
            LlSmApiSupport.Result dr = api.call("GET", "deploys/" + x.path("registrationAddressCode").asText() + "/" + x.path("deployCode").asText(), token, null);
            if (!dr.ok()) continue;
            JsonNode d = dr.json().path("data");
            String pkg = d.path("serviceConfigAddress").path("subServiceConfigCode").asText("");
            if (LlApproveDeployGenerator.NEED_SERVICE_PACKAGE.contains(d.path("registration").path("serviceTypeId").asInt())
                && (pkg.isBlank() || "null".equals(pkg))) miss.add(x.path("deployCode").asText());
        }
        return miss;
    }

    private static Map<String, Object> scsDetail(JsonNode d, long supplierId, long setPrice, long monthPrice) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", d.path("id").asLong());
        m.put("suggestDate", d.path("suggestDate").isNull() ? java.time.Instant.now().toString() : d.path("suggestDate").asText());
        m.put("bandwidth", d.path("bandwidth").isNumber() ? d.path("bandwidth").numberValue() : null);
        m.put("internationalBandwidth", d.path("internationalBandwidth").isNumber() ? d.path("internationalBandwidth").numberValue() : null);
        m.put("serviceType", d.path("serviceType").asInt());
        m.put("serviceTypeName", d.path("serviceTypeName").asText());
        m.put("supplierId", d.path("supplierId").isNumber() ? d.path("supplierId").asLong() : supplierId);
        String end = d.path("endPoint").asText("");
        m.put("endPoint", end.isBlank() || "null".equals(end) ? d.path("firstPoint").asText() : end);
        m.put("customerContact", d.path("customerContact").asText());
        m.put("payType", d.path("payType").isNumber() ? d.path("payType").asInt() : 3);
        m.put("prepaidMonths", d.path("prepaidMonths").isNumber() ? d.path("prepaidMonths").asInt() : null);
        m.put("settingBuyPrice", d.path("settingBuyPrice").asLong(0) > 0 ? d.path("settingBuyPrice").asLong() : setPrice);
        m.put("buyPriceMonth", d.path("buyPriceMonth").asLong(0) > 0 ? d.path("buyPriceMonth").asLong() : monthPrice);
        m.put("technicalImage", textOr(d, "technicalImage", "[]"));
        m.put("attachments", textOr(d, "attachments", "[]"));
        return m;
    }

    private static String textOr(JsonNode n, String k, String def) {
        String v = n.path(k).asText("");
        return v.isBlank() || "null".equals(v) ? def : v;
    }

    private JsonNode get(long id, String token) {
        return mustOk(api.call(B, "GET", "registrations/" + id, token, null), "GET phiếu BMO " + id).path("data");
    }

    /** Duyệt danh sách phiếu BMO (mới nhất trước) — khớp số HĐ hoặc số phiếu; bỏ phiếu đã huỷ. */
    private List<JsonNode> findRegistrations(String code, String token) {
        List<JsonNode> out = new ArrayList<>();
        for (int page = 1; page <= 10 && out.isEmpty(); page++) {
            JsonNode d = mustOk(api.call(B, "GET", "registrations?pageNumber=" + page + "&pageSize=100", token, null),
                "GET danh sách phiếu BMO").path("data");
            JsonNode rows = d.isArray() ? d : d.path("items");
            if (!rows.isArray() || rows.isEmpty()) break;
            for (JsonNode x : rows)
                if (code.equals(x.path("contract").asText()) || code.equals(x.path("registrationNumber").asText())) out.add(x);
            if (rows.size() < 100) break;
        }
        return out;
    }

    private JsonNode upload(String token, byte[] img) {
        LlSmApiSupport.Result r = api.uploadFile(B, "registrations/attachments", token, "files", "bbnt.png", "image/png", img);
        JsonNode d = mustOk(r, "Tải file BMO").path("data");
        return d.isArray() ? d.path(0) : d;
    }

    private static String fileJson(JsonNode f) {
        return "[{\"FileId\":\"" + f.path("fileId").asText() + "\",\"FileName\":\"" + f.path("fileName").asText("bbnt.png") + "\"}]";
    }

    private static JsonNode mustOk(LlSmApiSupport.Result r, String what) {
        if (!r.ok()) {
            String err = r.json() == null ? "" : r.json().toString();
            throw new GeneratorException(what + " lỗi HTTP " + r.status() + ": " + (err.length() > 400 ? err.substring(0, 400) : err));
        }
        return r.json();
    }

    private static byte[] loadDummyPng() {
        try (InputStream in = LlBmoApproveGenerator.class.getClassLoader().getResourceAsStream("file/dummy.png")) {
            if (in == null) throw new GeneratorException("Thiếu resource file/dummy.png");
            return in.readAllBytes();
        } catch (java.io.IOException e) {
            throw new GeneratorException("Đọc dummy.png lỗi: " + e.getMessage(), e);
        }
    }
}
