package com.fpt.autodata.generator.impl.service.ll.deploy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import com.fpt.autodata.generator.impl.service.ll.shared.LlSmApiSupport;
import com.fpt.autodata.generator.impl.service.ll.shared.PtsApiSupport;
import org.springframework.stereotype.Component;

import java.io.InputStream;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Bước 5 — duyệt triển khai LL tới "Thành công" (màn /sm/v2/ll/deploys/:registrationAddressCode/:deployCode).
 *
 * <p>Sau khi CM duyệt HĐ/PL, BMS tự sinh phiếu triển khai (mỗi địa chỉ 1 phiếu, đơn vị đã gán sẵn:
 * {@code deploy.subscriptionCode/accessCode/coreCode}). Chuỗi API bắt từ UI thật 2026-12-04 (HNTK009438, 11010 ONNET):
 * <ol>
 *   <li>Tab Triển khai thuê bao — {@code POST deploys/{id}/subscription}
 *       Hạ tầng FTI (511): {subscriptionCode, deploymentDate, note, estimatedFinishDate};
 *       ISP Khác (504): thêm appointmentDate, statusCode "104", partnerId, offnetName, expectedDate, isCustomerConfirmed, isDeployPts.</li>
 *   <li>Tab Triển khai Access — {@code POST deploys/access/check-images} (multipart) →
 *       {@code POST deploys/{id}/access} {accessCode, statusCode:"104", blockId:999999 (Tổ FTI), checkImages:"[{FileId,FileName}]"}.</li>
 *   <li>Tab Thông số cấu hình — {@code POST deploys/{id}/core} {statusCode:"101"} ("Tạo mới") rồi {@code PUT deploys/{id}/core} {statusCode:"104"}.</li>
 *   <li>Tab Thông số FTI — {@code PUT deploys/{id}/fti-config}.</li>
 *   <li>Tab Vật tư FTI — {@code PUT deploys/{id}/fti-materials}.</li>
 *   <li>Kết quả triển khai cuối cùng — {@code POST deploys/final-result-images} (multipart) →
 *       {@code PUT deploys/{id}/final-status} {finalStatusCode:"1", isAcceptance:true, acceptanceDate, acceptanceImages}.</li>
 * </ol>
 * Tab hiển thị theo loại kênh/dịch vụ (chunk {@code deployMonitoringTabs} của SM): SD-WAN (11020–11023) và OFFNET
 * ISP Khác (6101/6102) KHÔNG có Access + Thông số cấu hình. Thuê bao TIN/PNC (502/503/509) đi qua Partner Tracking —
 * kết quả do PTS trả về, tool dừng lại báo rõ.
 */
@Component
public class LlApproveDeployGenerator implements Generator {

    static final String DONE = "104";
    static final String FINAL_SUCCESS = "1";
    static final String HA_TANG_FTI = "511";
    static final String ISP_KHAC = "504";
    static final Set<String> PTS_UNITS = Set.of("502", "503", "509");
    static final Set<Integer> SDWAN = Set.of(11020, 11021, 11022, 11023);
    static final Set<String> OFFNET = Set.of("6101", "6102");
    /** "Tổ triển khai" của đơn vị Access FTI (508) — UI hardcode 1 lựa chọn {value:999999,label:"FTI"}. */
    static final int FTI_BLOCK_ID = 999999;
    /** Đơn vị khảo sát (survey, 6xx) → đơn vị triển khai (deploy, 5xx) — enum SM: survey {TIN 602, PNC 603, ISP_KHAC 604,
     *  INF 605, FTI 607, FTEL_IDC 609, HA_TANG_FTI 611}; deploy-partners {TIN 502, PNC 503, ISP Khác 504, INF 506, FTI 508,
     *  FTEL IDC 510, Hạ tầng FTI 511}. Phiếu mới sinh chưa có subscriptionCode/accessCode → UI lấy theo kết quả khảo sát. */
    static final Map<String, String> SURVEY_TO_DEPLOY_UNIT = Map.of(
        "602", "502", "603", "503", "604", "504", "605", "506", "607", "508", "609", "510", "611", "511");
    private static final DateTimeFormatter DT = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss");

    private final LlSmApiSupport api;
    private final PtsApiSupport pts;

    public LlApproveDeployGenerator(LlSmApiSupport api, PtsApiSupport pts) { this.api = api; this.pts = pts; }

    @Override public String type()        { return "ll.approve-deploy"; }
    @Override public String displayName() { return "LL · Duyệt triển khai (bước 5)"; }
    @Override public String category()    { return "LL-FLOW"; }
    @Override public String description() {
        return "Giám sát triển khai (Thuê bao/Access/Cấu hình/FTI/Vật tư) → Kết quả triển khai cuối cùng = Thành công.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM token (tài khoản kỹ thuật duyệt triển khai)").required(),
            ParamSpec.text("deployCode").label("Mã triển khai (HNTK…), mã địa chỉ (HNDK…-0001-001), mã phiếu ĐK (HNDK…) hoặc số HĐ/PL").required(),
            ParamSpec.text("subServiceConfigCode").label("Gói dịch vụ (code) — trống = gói mặc định (isDefault) của loại dịch vụ"),
            ParamSpec.text("blockId").label("Tổ triển khai Access (FTI = 999999)").defaultValue(String.valueOf(FTI_BLOCK_ID)),
            ParamSpec.text("stopAfter").label("Dừng sau bước (subscription | access | core | fti | materials) — trống = chạy tới Kết quả cuối cùng")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String token = Params.requireString(p, "smToken");
        String code = Params.requireString(p, "deployCode").trim().toUpperCase();
        String stopAfter = Params.optString(p, "stopAfter", "").trim().toLowerCase();
        int blockId = Integer.parseInt(Params.optString(p, "blockId", String.valueOf(FTI_BLOCK_ID)).trim());
        List<String> log = new ArrayList<>();

        List<JsonNode> rows = findDeploys(code, token);
        // Số PL bên CM (vd HNLC01907-001) không có trên SM (SM giữ appendixContractNo riêng, vd HNLL38265)
        // → thử lại theo số HĐ (bỏ hậu tố -NNN); SM list có contractNo khớp CM.
        if (rows.isEmpty() && code.matches(".+-\\d{3}")) {
            String hd = code.substring(0, code.lastIndexOf('-'));
            rows = findDeploys(hd, token);
            if (!rows.isEmpty()) log.add("Không có phiếu theo số PL " + code + " → dùng số HĐ " + hd + " (" + rows.size() + " phiếu)");
        }
        if (rows.isEmpty()) throw new GeneratorException("Không tìm thấy phiếu triển khai nào khớp " + code
            + " (đã CM duyệt HĐ/PL chưa? BMS chỉ sinh phiếu triển khai sau khi HĐ/PL ở trạng thái 4).");
        byte[] img = loadDummyPng();
        List<Map<String, Object>> results = new ArrayList<>();
        for (JsonNode row : rows) {
            String addrCode = row.path("registrationAddressCode").asText();
            String dCode = row.path("deployCode").asText();
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("deployCode", dCode);
            r.put("registrationAddressCode", addrCode);
            r.put("channelType", row.path("channelTypeName").asText());
            r.put("_contract", row.path("contractNo").asText());
            r.put("_child", row.path("appendixContractNo").asText());
            try {
                r.put("_pkg", Params.optString(p, "subServiceConfigCode", "").trim()); // gói user chọn ở UI (đọc trong ensureServicePackage)
                r.put("status", approveOne(addrCode, dCode, token, blockId, stopAfter, img, log, r));
                r.remove("_pkg");
                r.remove("_contract");
                r.remove("_child");
            } catch (RuntimeException e) {
                r.put("status", "LỖI: " + e.getMessage());
                log.add(dCode + ": " + e.getMessage());
            }
            results.add(r);
        }
        return GenerationResult.builder(type())
            .put("deploys", results)
            .put("total", results.size())
            .put("success", results.stream().filter(m -> String.valueOf(m.get("status")).startsWith("Thành công")).count())
            .log(log)
            .durationMs(System.currentTimeMillis() - t0)
            .build();
    }

    /** Loại dịch vụ mà màn triển khai SM bắt buộc chọn "Gói dịch vụ" (llLookup.enum Jt, bundle 2026-12-08). */
    static final java.util.Set<Integer> NEED_SERVICE_PACKAGE =
        java.util.Set.of(11001, 11004, 11005, 11010, 11011, 11012, 11013, 11014, 11017, 11019);

    private void ensureServicePackage(String addrCode, JsonNode d, int svc, String token, List<String> log, Map<String, Object> r) {
        if (!NEED_SERVICE_PACKAGE.contains(svc)) return;
        String cur = d.path("serviceConfigAddress").path("subServiceConfigCode").asText("");
        if (!cur.isBlank() && !"null".equals(cur)) { r.put("servicePackage", cur); return; }
        JsonNode list = mustOk(api.call("GET", "lookups/sub-service-configs?parentCode=" + svc, token, null), "lookups/sub-service-configs").path("data");
        if (!list.isArray() || list.isEmpty()) throw new GeneratorException("Loại dịch vụ " + svc + " bắt buộc Gói dịch vụ nhưng danh sách gói trống.");
        JsonNode pick = list.get(0);
        for (JsonNode x : list) if (x.path("isDefault").asBoolean(false)) { pick = x; break; }
        // SM có loại đánh dấu 2 gói isDefault (vd 11012: GIA NIX + NIX Only) → ưu tiên gói trùng mã loại dịch vụ.
        for (JsonNode x : list) if (String.valueOf(svc).equals(x.path("code").asText())) { pick = x; break; }
        String want = String.valueOf(r.getOrDefault("_pkg", ""));
        if (!want.isBlank()) {
            JsonNode chosen = null;
            for (JsonNode x : list) if (want.equals(x.path("code").asText())) { chosen = x; break; }
            if (chosen == null) throw new GeneratorException("Gói dịch vụ " + want + " không thuộc loại dịch vụ " + svc + ".");
            pick = chosen;
        }
        JsonNode reg = d.path("registration");
        JsonNode ad = d.path("registrationAddress");
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("registrationId", reg.path("id").asLong());
        b.put("subServiceConfigCode", pick.path("code").asLong());
        b.put("portInterfaceCode", textOrNull(reg, "portInterfaceCode"));
        b.put("cableRequestCode", textOrNull(reg, "cableRequestCode"));
        b.put("cableTypeRefId", reg.path("cableTypeRefId").isNumber() ? reg.path("cableTypeRefId").asLong() : null);
        b.put("connectorStandardCode", textOrNull(reg, "connectorStandardCode"));
        b.put("cableTypeInternationalCode", textOrNull(ad, "cableTypeInternationalCode"));
        b.put("idcDevicePort", textOrNull(ad, "idcDevicePort"));
        LlSmApiSupport.Result sr = api.call("PUT", "deploys/" + addrCode + "/service", token, b);
        // SM chỉ cho sửa gói khi phiếu "chưa phân công"; FE KHÔNG bắt chọn gói trước "Đề nghị triển khai" (verify UI 2026-12-11,
        // HNTK009522) → phiếu đã gửi PTS/thao tác tay mà thiếu gói thì không cứu được: cảnh báo rồi duyệt tiếp, không dừng.
        if (!sr.ok() && sr.json() != null && sr.json().path("code").asText("").contains("DEPLOY_NOT_ELIGIBLE_FOR_SERVICE_UPDATE")) {
            r.put("servicePackage", "(trống — SM khoá sửa)");
            log.add(addrCode + ": ⚠ Gói dịch vụ trống nhưng phiếu đã phân công → SM không cho cập nhật, duyệt tiếp các bước còn lại");
            return;
        }
        mustOk(sr, "Cập nhật thông tin dịch vụ triển khai (Gói dịch vụ)");
        r.put("servicePackage", pick.path("name").asText());
        log.add(addrCode + ": Gói dịch vụ = " + pick.path("name").asText() + " (" + pick.path("code").asText() + ")");
    }

    private static String textOrNull(JsonNode n, String k) {
        JsonNode v = n.path(k);
        return v.isMissingNode() || v.isNull() || v.asText().isBlank() ? null : v.asText();
    }

    private String approveOne(String addrCode, String dCode, String token, int blockId, String stopAfter,
                              byte[] img, List<String> log, Map<String, Object> r) {
        JsonNode d = mustOk(api.call("GET", "deploys/" + addrCode + "/" + dCode, token, null), "GET deploy " + dCode).path("data");
        JsonNode dep = d.path("deploy");
        JsonNode addr = d.path("registrationAddress");
        int svc = d.path("registration").path("serviceTypeId").asInt();
        String channel = addr.path("channelTypeCode").asText();
        long id = dep.path("id").asLong();
        r.put("deployId", id);
        r.put("serviceTypeId", svc);
        if (FINAL_SUCCESS.equals(dep.path("finalStatusCode").asText())) {
            // Phiếu chạy bằng bản cũ: đã Thành công nhưng thiếu Gói dịch vụ → bổ sung.
            if (NEED_SERVICE_PACKAGE.contains(svc) && d.path("serviceConfigAddress").path("subServiceConfigCode").asText("").isBlank()) {
                try {
                    ensureServicePackage(addrCode, d, svc, token, log, r);
                    return "Thành công (đã có từ trước — đã bổ sung Gói dịch vụ " + r.get("servicePackage") + ")";
                } catch (Exception e) {
                    return "Thành công (đã có từ trước) — ⚠ THIẾU Gói dịch vụ, bổ sung lỗi: " + e.getMessage();
                }
            }
            return "Thành công (đã có từ trước — bỏ qua)";
        }
        boolean noAccessCore = SDWAN.contains(svc) || OFFNET.contains(channel);
        String now = LocalDateTime.now().format(DT);
        String tomorrow = LocalDate.now().plusDays(1).atStartOfDay().format(DT);

        JsonNode survey = null;
        if (dep.path("subscriptionCode").asText("").isEmpty() || (!noAccessCore && dep.path("accessCode").asText("").isEmpty())) {
            LlSmApiSupport.Result sr = api.call("GET", "surveys/by-registration-address/" + addr.path("id").asLong(), token, null);
            if (sr.ok()) survey = sr.json().path("data");
        }
        // 1. Triển khai thuê bao
        String sub = unit(dep, survey, "subscriptionCode");
        r.put("unit", sub);
        r.put("channelType", channel);
        // 0. Thông tin dịch vụ triển khai — "Gói dịch vụ" BẮT BUỘC với một số loại (user báo 2026-12-08, HNTK009492
        //    serviceType 11004 để trống). Reverse-engineer bundle SM index.DL29HJt-.js: form hiện ô subServiceConfigCode
        //    khi serviceTypeId ∈ llLookup.enum "Jt"; lưu = PUT deploys/{registrationAddressCode}/service
        //    {registrationId, subServiceConfigCode, portInterfaceCode, cableRequestCode, cableTypeRefId, connectorStandardCode,
        //    cableTypeInternationalCode, idcDevicePort}; danh sách gói = GET lookups/sub-service-configs?parentCode={serviceTypeId}.
        ensureServicePackage(addrCode, d, svc, token, log, r); // chạy TRƯỚC mọi bước: SM chỉ cho sửa khi phiếu chưa phân công
        // Tạm chưa hỗ trợ (báo rõ; chỉ điền Gói dịch vụ ở trên, không thao tác gì khác): ISP Khác/OFFNET cần nghiệm thu PL trên BMO trước;
        // SD-WAN gói 11020–11023 đề nghị triển khai đi qua partner optimal-assign (chưa tự động được).
        // OFFNET / ISP Khác: phải xong phiếu BMO (ll.bmo-approve) trước. 6102 (không qua FPT): BMO nghiệm thu mã → SM tự
        // "Thành công" (đã xử lý ở nhánh FINAL_SUCCESS trên). 6101 (qua FPT) / ISP Khác: lấy Nhà cung cấp từ BMO làm đối tác
        // triển khai thuê bao ISP Khác (504) — user 2026-12-11.
        JsonNode bmoDetail = null;
        if (OFFNET.contains(channel) || ISP_KHAC.equals(sub)) {
            bmoDetail = bmoDetail(String.valueOf(r.get("_contract")), String.valueOf(r.get("_child")), token);
            if (bmoDetail == null)
                return "Chờ BMO: chưa thấy phiếu BMO Hoàn tất cho " + r.get("_contract") + " / " + r.get("_child") + " — chạy Duyệt BMO trước.";
            if ("6102".equals(channel))
                return "Chờ BMO: BMO đã Hoàn tất nhưng phiếu chưa tự Thành công (kênh 6102) — kiểm tra nghiệm thu mã " + r.get("_child") + " trên BMO.";
            if (sub.isEmpty()) sub = ISP_KHAC;
            r.put("unit", sub);
        }
        if (SDWAN.contains(svc))
            return "Chưa hỗ trợ: SD-WAN gói (" + svc + ") — đề nghị triển khai đi qua đối tác optimal-assign, tool tạm chưa hỗ trợ.";
        if (!DONE.equals(dep.path("subscriptionStatusCode").asText())) {
            Map<String, Object> b = new LinkedHashMap<>();
            if (HA_TANG_FTI.equals(sub)) {
                b.put("subscriptionCode", sub);
                b.put("deploymentDate", now);
                b.put("note", null);
                b.put("estimatedFinishDate", tomorrow);
            } else if (ISP_KHAC.equals(sub)) {
                boolean hasPartner = dep.path("partnerId").isNumber();
                if (!hasPartner && (bmoDetail == null || !bmoDetail.path("supplierId").isNumber()))
                    throw new GeneratorException("Phiếu ISP Khác chưa có đối tác (deploy.partnerId) và BMO không có Nhà cung cấp.");
                b.put("subscriptionCode", sub);
                b.put("deploymentDate", now);
                b.put("note", null);
                b.put("appointmentDate", now);
                b.put("estimatedFinishDate", now);
                b.put("statusCode", DONE);
                b.put("partnerId", hasPartner ? dep.path("partnerId").asLong() : bmoDetail.path("supplierId").asLong());
                b.put("offnetName", hasPartner ? (dep.path("offnetName").isNull() ? null : dep.path("offnetName").asText(null))
                    : bmoDetail.path("supplierName").asText(null));
                b.put("expectedDate", now);
                b.put("appointmentHourCode", null);
                b.put("isCustomerConfirmed", false);
                b.put("isDeployPts", false);
            } else if (("502".equals(sub) || "503".equals(sub)) && !SDWAN.contains(svc)) {
                String err = runTinPncViaPts(id, sub, dep, d.path("registration"), addrCode, dCode, token, log);
                if (err != null) return err;
                b = null; // thuê bao đã Hoàn tất (PTS trả về SM) → đi tiếp Access/Cấu hình/FTI/Vật tư
            } else if (SDWAN.contains(svc) || "509".equals(sub) || PTS_UNITS.contains(sub)) {
                return proposeToPartner(id, svc, sub, dep, token, log, dCode);
            } else {
                throw new GeneratorException("Chưa hỗ trợ đơn vị triển khai thuê bao '" + sub + "'.");
            }
            if (b != null) {
                mustOk(api.call("POST", "deploys/" + id + "/subscription", token, b), "Triển khai thuê bao");
                log.add(dCode + ": Triển khai thuê bao (" + sub + ") OK");
            }
        }
        if ("subscription".equals(stopAfter)) return "Dừng sau Triển khai thuê bao";

        if (!noAccessCore) {
            // 2. Triển khai Access
            String acc = unit(dep, survey, "accessCode");
            if (!acc.isEmpty() && !DONE.equals(dep.path("accessStatusCode").asText())) {
                JsonNode f = upload("deploys/access/check-images", token, img);
                String images = "[{\"FileId\":\"" + f.path("fileId").asText() + "\",\"FileName\":\"" + f.path("fileName").asText("dummy.png") + "\"}]";
                Map<String, Object> b = new LinkedHashMap<>();
                b.put("statusCode", DONE);
                b.put("blockId", blockId);
                b.put("checkImages", images);
                b.put("estimatedFinishDate", null);
                JsonNode accessId = dep.path("accessId");
                if (accessId.isNumber()) {
                    mustOk(api.call("PUT", "deploys/" + id + "/access/" + accessId.asLong(), token, b), "Cập nhật triển khai access");
                } else {
                    Map<String, Object> c = new LinkedHashMap<>();
                    c.put("accessCode", acc);
                    c.putAll(b);
                    mustOk(api.call("POST", "deploys/" + id + "/access", token, c), "Triển khai access");
                }
                log.add(dCode + ": Triển khai Access (" + acc + ") OK");
            }
            if ("access".equals(stopAfter)) return "Dừng sau Triển khai Access";
            // 3. Thông số cấu hình (Kết quả cấu hình/Đấu kênh)
            if (!DONE.equals(dep.path("coreStatusCode").asText())) {
                if (!dep.path("coreId").isNumber())
                    mustOk(api.call("POST", "deploys/" + id + "/core", token, Map.of("statusCode", "101")), "Tạo mới thông số cấu hình");
                mustOk(api.call("PUT", "deploys/" + id + "/core", token, Map.of("statusCode", DONE)), "Lưu thông số cấu hình");
                log.add(dCode + ": Thông số cấu hình = Thành công");
            }
            if ("core".equals(stopAfter)) return "Dừng sau Thông số cấu hình";
        }

        // 4. Thông số FTI — mặc định như UI (yd() của SM): Kênh X-Connect = Có (luôn); KH mượn/thuê Router = Có với các loại
        //    dịch vụ trong RENT_ROUTER_SERVICES; Kênh quốc tế = Có nếu địa chỉ triển khai Quốc tế. API không bắt buộc các trường
        //    này (gửi "No" vẫn 200) nhưng UI bắt nhập Đối tác/CID/Thiết bị/User-pass → tool điền cho giống làm tay.
        boolean international = "5902".equals(addr.path("deploymentAddressTypeCode").asText());
        mustOk(api.call("PUT", "deploys/" + id + "/fti-config", token, ftiConfig(svc, international, firstPartner(token))), "Lưu thông số FTI");
        log.add(dCode + ": Thông số FTI OK");
        if ("fti".equals(stopAfter)) return "Dừng sau Thông số FTI";
        // 5. Vật tư FTI — không chọn vật tư.
        mustOk(api.call("PUT", "deploys/" + id + "/fti-materials", token, ftiMaterials()), "Lưu vật tư FTI");
        log.add(dCode + ": Vật tư FTI OK");
        if ("materials".equals(stopAfter)) return "Dừng sau Vật tư FTI";

        // 6. Kết quả triển khai cuối cùng
        JsonNode f = upload("deploys/final-result-images", token, img);
        Map<String, Object> fin = new LinkedHashMap<>();
        fin.put("finalStatusCode", FINAL_SUCCESS);
        fin.put("priority", null);
        fin.put("isAcceptance", true);
        fin.put("acceptanceDate", LocalDate.now().toString());
        fin.put("reasonLateCode", null);
        fin.put("acceptanceImages", "[{\"fileId\":\"" + f.path("fileId").asText() + "\",\"fileName\":\"" + f.path("fileName").asText("dummy.png") + "\"}]");
        fin.put("temporaryReason", "");
        mustOk(api.call("PUT", "deploys/" + id + "/final-status", token, fin), "Kết quả triển khai cuối cùng");
        JsonNode after = mustOk(api.call("GET", "deploys/" + addrCode + "/" + dCode, token, null), "GET deploy sau duyệt").path("data").path("deploy");
        log.add(dCode + ": Kết quả triển khai cuối cùng = " + after.path("finalStatusName").asText());
        return FINAL_SUCCESS.equals(after.path("finalStatusCode").asText())
            ? "Thành công" : "Đã gửi kết quả cuối nhưng trạng thái = " + after.path("finalStatusName").asText();
    }

    /** Dòng mã triển khai (details[]) của phiếu BMO đã Hoàn tất cho HĐ; null nếu chưa có / chưa Hoàn tất. */
    private JsonNode bmoDetail(String contract, String child, String token) {
        for (int page = 1; page <= 10; page++) {
            LlSmApiSupport.Result lr = api.call(LlSmApiSupport.BMO_BASE, "GET", "registrations?pageNumber=" + page + "&pageSize=100", token, null);
            if (!lr.ok()) return null;
            JsonNode rows = lr.json().path("data").path("items");
            if (!rows.isArray() || rows.isEmpty()) return null;
            for (JsonNode x : rows) {
                if (!contract.equals(x.path("contract").asText()) || x.path("approvalStep").asInt() != LlBmoApproveGenerator.STEP_DONE) continue;
                LlSmApiSupport.Result dr = api.call(LlSmApiSupport.BMO_BASE, "GET", "registrations/" + x.path("id").asLong(), token, null);
                if (!dr.ok()) continue;
                for (JsonNode d : dr.json().path("data").path("details"))
                    if (child.equals(d.path("contractChild").asText())) return d;
            }
            if (rows.size() < 100) return null;
        }
        return null;
    }

    /** Đơn vị đã gán trên phiếu triển khai; trống thì suy từ đơn vị khảo sát tương ứng. */
    private static String unit(JsonNode dep, JsonNode survey, String field) {
        String v = dep.path(field).asText("");
        if (!v.isEmpty() || survey == null) return v;
        return SURVEY_TO_DEPLOY_UNIT.getOrDefault(survey.path(field).asText(""), "");
    }

    /** Dịch vụ mà UI bật sẵn "KH mượn/thuê Router" (hằng gd của SM). */
    static final Set<Integer> RENT_ROUTER_SERVICES = Set.of(11010, 11011, 11012, 11013, 11014, 11016, 11018, 11019, 11020, 11021, 11022, 11023);

    /** Đối tác đầu tiên của dropdown "Tên đối tác" (lookups/survey-partners) → [id, name]. */
    private String[] firstPartner(String token) {
        JsonNode list = mustOk(api.call("GET", "lookups/survey-partners?search=&pageSize=1", token, null), "lookups/survey-partners").path("data");
        if (!list.isArray() || list.isEmpty()) throw new GeneratorException("lookups/survey-partners rỗng — không có đối tác cho Thông số FTI.");
        return new String[]{list.get(0).path("id").asText(), list.get(0).path("name").asText()};
    }

    private static Map<String, Object> ftiConfig(int svc, boolean international, String[] partner) {
        boolean router = RENT_ROUTER_SERVICES.contains(svc);
        Map<String, Object> b = new LinkedHashMap<>();
        yesNo(b, "isInternationalLine", international);
        b.put("internationalPartner", international ? partner[0] : null);
        b.put("internationalPartnerText", international ? partner[1] : null);
        b.put("internationalCid", international ? "CID-AUTO-INTER" : null);
        yesNo(b, "isOffNet", false);
        b.put("offNetPartner", null);
        b.put("offNetPartnerText", null);
        b.put("offNetCid", null);
        yesNo(b, "isCrossNetLine", true);
        b.put("crossNetPartner", partner[0]);
        b.put("crossNetPartnerText", partner[1]);
        b.put("crossNetCid", "CID-AUTO-001");
        for (String k : new String[]{"technicianSupport", "technicianSupportText", "portToCustomer", "portToCustomerText",
            "pathCord", "pathCordText", "transmissionDevice", "transmissionDeviceText"}) b.put(k, null);
        yesNo(b, "isCustomerRentRouter", router);
        b.put("routerCustomerRent", router ? "821" : null);          // Thiết bị = Cisco
        b.put("routerCustomerRentText", router ? "Cisco" : null);
        b.put("routerUserPass", router ? "admin/auto" : null);
        yesNo(b, "isSpecialService", false);
        b.put("specialServices", List.of());
        b.put("specialServicesText", null);
        b.put("note", "");
        b.put("logicDiagramImages", List.of());
        return b;
    }

    private static void yesNo(Map<String, Object> b, String k, boolean v) {
        b.put(k, v);
        b.put(k + "Text", v ? "Yes" : "No");
    }

    private static Map<String, Object> ftiMaterials() {
        Map<String, Object> b = new LinkedHashMap<>();
        for (String k : new String[]{"router", "networkCard", "module", "cable", "videoConference", "ipPhone", "camera", "wifi",
            "videoConferenceAccessories", "switch", "enatelPower"}) {
            Map<String, Object> v = new LinkedHashMap<>();
            v.put("codeId", null);
            v.put("quantity", 0);
            b.put(k, v);
        }
        return b;
    }

    /**
     * "Đề nghị triển khai" cho thuê bao TIN/PNC — bắt từ bundle SM (useGetDeployStatuses + index):
     * <ul>
     *   <li>SD-WAN gói 11020–11023 hoặc đơn vị TIN_PNC 509 → {@code POST deploys/{id}/subscription/inside}
     *       {note, devices:[{id,description,quantity}]} (thiết bị lấy từ {@code deploys/inside/equipments}); SM trả appointmentUrl
     *       (trang "Tích hẹn triển khai" bên partner).</li>
     *   <li>TIN 502 / PNC 503 → {@code POST deploys/{id}/subscription} {subscriptionCode, appointmentDate, estimatedFinishDate}
     *       — gửi yêu cầu triển khai sang PTS.</li>
     * </ul>
     * Sau bước này kết quả do TIN/PNC trả về qua PTS → tool dừng, báo rõ.
     */
    private String proposeToPartner(long id, int svc, String sub, JsonNode dep, String token, List<String> log, String dCode) {
        if (!dep.path("subscriptionStatusCode").isNull() && !dep.path("subscriptionStatusCode").asText("").isEmpty())
            return "Đã Đề nghị triển khai từ trước (trạng thái thuê bao " + dep.path("subscriptionStatusCode").asText()
                + ") — chờ TIN/PNC trả kết quả qua PTS.";
        if (SDWAN.contains(svc) || "509".equals(sub)) {
            JsonNode eq = mustOk(api.call("GET", "deploys/inside/equipments", token, null), "GET thiết bị triển khai").path("data");
            if (!eq.isArray() || eq.isEmpty()) throw new GeneratorException("Không có thiết bị triển khai (deploys/inside/equipments rỗng).");
            Map<String, Object> dev = new LinkedHashMap<>();
            dev.put("id", eq.get(0).path("id").asLong());
            dev.put("description", eq.get(0).path("description").asText(null));
            dev.put("quantity", 1);
            Map<String, Object> b = new LinkedHashMap<>();
            b.put("note", "Auto test — đề nghị triển khai qua tool");
            b.put("devices", List.of(dev));
            JsonNode r = mustOk(api.call("POST", "deploys/" + id + "/subscription/inside", token, b), "Đề nghị triển khai (TIN/PNC SD-WAN)").path("data");
            String url = r.path("appointmentUrl").asText("");
            log.add(dCode + ": Đề nghị triển khai TIN/PNC OK" + (url.isEmpty() ? "" : " — " + url));
            return "Đã Đề nghị triển khai (TIN/PNC, thiết bị " + dev.get("description") + ") — chờ TIN/PNC trả kết quả qua PTS"
                + (url.isEmpty() ? "." : ". Link tích hẹn: " + url);
        }
        // SM bắt hẹn > hiện tại. +2 phút từng bị từ chối "Ngày - Giờ hẹn triển khai phải lớn hơn ngày giờ hiện tại"
        // (HNTK009499, 2026-12-09) → lấy đầu giờ kế tiếp + 1 tiếng cho dư. Không chờ tới giờ hẹn: PTS cho đóng phiếu trước giờ hẹn.
        LocalDateTime appt = LocalDateTime.now().withMinute(0).withSecond(0).withNano(0).plusHours(2);
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("subscriptionCode", sub);
        b.put("appointmentDate", appt.format(DT));
        b.put("estimatedFinishDate", appt.plusDays(1).format(DT));
        mustOk(api.call("POST", "deploys/" + id + "/subscription", token, b), "Gửi yêu cầu triển khai sang PTS");
        log.add(dCode + ": Gửi yêu cầu triển khai sang PTS (" + sub + ") OK");
        return "Đã gửi yêu cầu triển khai sang PTS (" + ("502".equals(sub) ? "TIN" : "PNC") + ", hẹn " + appt.format(DT)
            + ") — chờ PTS trả kết quả.";
    }

    /**
     * TIN (502) / PNC (503): SM "Gửi yêu cầu triển khai sang PTS" → bên PTS (http://ptracking-stag.fpt.net/pts, JS
     * partnermiddle/Deploy/Index.js) làm Tiếp nhận (201→202, UpdateDeployRequirementAcceptedInside) → Phân công
     * (202→203, UpdateDeployAssignmentEmployee) → Cập nhật kết quả (203→205 Đã xử lý hoàn tất, UpdateDeployResult).
     * PTS đẩy kết quả về SM → thuê bao SM = 104. Inside/TKBT tạo phiếu thi công trễ vài giây sau mỗi bước → thử lại.
     * Tài khoản PTS: TIN = HuyenNHK, PNC = vanmtt3 (cùng quy ước bước khảo sát). Trả null khi thuê bao SM đã Hoàn tất.
     */
    private String runTinPncViaPts(long id, String sub, JsonNode dep, JsonNode reg, String addrCode, String dCode, String token, List<String> log) {
        String st = dep.path("subscriptionStatusCode").asText("");
        if (st.isEmpty() || "null".equals(st)) proposeToPartner(id, 0, sub, dep, token, log, dCode);
        String ptsUser = "502".equals(sub) ? "HuyenNHK" : "vanmtt3";
        String cookies = pts.login(ptsUser);
        JsonNode pd = null;
        for (int i = 0; i < 12 && pd == null; i++) { // phiếu PTS sinh sau khi SM gửi yêu cầu
            pd = findPtsDeploy(reg, dep, cookies);
            if (pd == null) sleep(5000);
        }
        if (pd == null) return "Dừng: đã gửi yêu cầu sang PTS nhưng chưa thấy phiếu triển khai trên PTS (" + ptsUser + ").";
        long ptsId = pd.path("id").asLong();
        String ptsCode = pd.path("code").asText();
        for (int round = 0; round < 10; round++) {
            JsonNode d = ptsDeployById(ptsId, cookies);
            String s = d.path("statusCode").asText();
            String ssc = d.path("serviceSupportCode").asText("10");
            int loc = d.path("refLocationId").asInt();
            try {
                if ("201".equals(s)) {
                    Map<String, Object> b = new LinkedHashMap<>();
                    b.put("statusCode", "202"); b.put("deployId", ptsId); b.put("ObjID", d.path("appendixContractId").asLong());
                    b.put("LLAddressID", ptsId); b.put("DeptID", 0); b.put("SubDeptID", 300); b.put("ServiceSupportCode", ssc);
                    if (!d.path("cusType").isNull() && !d.path("cusType").isMissingNode()) b.put("CusType", d.path("cusType"));
                    b.put("ContractNo", d.path("appendixContractNo").asText()); b.put("CustomerName", txt(d, "customerName"));
                    b.put("CustomerPhone", txt(d, "contactPhone")); b.put("ServiceGroupId", d.path("serviceGroupId"));
                    b.put("ServiceGroupName", txt(d, "serviceGroupName")); b.put("ServiceTypeId", d.path("serviceTypeId"));
                    b.put("ServiceTypeName", txt(d, "serviceTypeName")); b.put("DeploymentAddress", txt(d, "address"));
                    b.put("OwnerName", txt(d, "contactName")); b.put("Street", txt(d, "street")); b.put("WardId", d.path("wardId"));
                    b.put("DistrictId", d.path("districtId")); b.put("RefLocationId", loc);
                    ptsOk(pts.call("POST", "deploy/UpdateDeployRequirementAcceptedInside", cookies, b), "PTS Tiếp nhận phiếu triển khai");
                    log.add(dCode + ": PTS " + ptsCode + " tiếp nhận OK");
                } else if ("202".equals(s)) {
                    Map<String, Object> sup = ptsSupporter(ptsOk(pts.call("GET", "Parapiora/GetEmployee/" + loc, cookies, null), "PTS GetEmployee").path("data"), ptsUser);
                    Map<String, Object> b = new LinkedHashMap<>();
                    b.put("deployId", ptsId); b.put("statusCode", "203");
                    b.put("dataSupporterJson", PtsApiSupport.MAPPER.writeValueAsString(List.of(sup)));
                    b.put("ServiceSupportCode", ssc); b.put("appendixContractId", d.path("appendixContractId").asLong()); b.put("locationId", loc);
                    ptsOk(pts.call("POST", "deploy/UpdateDeployAssignmentEmployee", cookies, b), "PTS Phân công");
                    log.add(dCode + ": PTS " + ptsCode + " phân công OK (" + sup.get("accountinside") + ")");
                } else if ("203".equals(s)) {
                    JsonNode main = PtsApiSupport.MAPPER.readTree(d.path("dataSupporterJson").asText("[]")).path(0);
                    String now = LocalDateTime.now().format(DT);
                    Map<String, Object> det = new LinkedHashMap<>();
                    det.put("infrascable", Map.of("code", "", "value", "", "note", ""));
                    det.put("causelatetime", Map.of("code", 0, "value", ""));
                    det.put("causeunsuccessful", Map.of("code", "0", "value", ""));
                    det.put("constructdesign", Map.of("code", "", "value", "", "length", 0, "unit", ""));
                    det.put("note", "Auto test");
                    Map<String, Object> b = new LinkedHashMap<>();
                    b.put("DeploymentDate", now); b.put("FinishedDate", now);
                    b.put("dataDetailJson", PtsApiSupport.MAPPER.writeValueAsString(det));
                    b.put("DeployId", ptsId); b.put("AppendixContractId", d.path("appendixContractId").asLong());
                    b.put("EmployeeName", main.path("accountinside").asText()); b.put("DeptID", main.path("partnercode"));
                    b.put("StatusCode", "205"); b.put("ServiceSupportCode", ssc); b.put("TravelledDistance", 1);
                    b.put("EmployeeTravelledDistances", List.of(Map.of("AccountEmail", main.path("accountemail").asText(), "TravelledDistance", 1)));
                    b.put("ServicePriceId", 1); b.put("ContractNo", d.path("appendixContractNo").asText());
                    ptsOk(pts.call("POST", "deploy/UpdateDeployResult", cookies, b), "PTS Cập nhật kết quả");
                    log.add(dCode + ": PTS " + ptsCode + " cập nhật kết quả = Đã xử lý hoàn tất OK");
                } else if ("205".equals(s)) {
                    break;
                } else {
                    return "Dừng: phiếu PTS " + ptsCode + " ở trạng thái " + s + " " + d.path("statusCodeName").asText();
                }
            } catch (GeneratorException e) {
                log.add(dCode + ": PTS " + ptsCode + " (" + s + ") chưa được, thử lại: " + e.getMessage());
                sleep(10000);
            } catch (java.io.IOException e) {
                throw new GeneratorException("PTS JSON: " + e.getMessage());
            }
        }
        // PTS đẩy kết quả về SM bất đồng bộ: thường 10–30 giây; chờ tối đa 3 phút, SM nhận là thoát ngay.
        for (int i = 0; i < 18; i++) {
            JsonNode dd = mustOk(api.call("GET", "deploys/" + addrCode + "/" + dCode, token, null), "GET deploy " + dCode).path("data").path("deploy");
            if (DONE.equals(dd.path("subscriptionStatusCode").asText())) {
                log.add(dCode + ": SM nhận kết quả thuê bao từ PTS (" + ptsCode + ") = Hoàn tất");
                return null;
            }
            sleep(10000);
        }
        return "Dừng: PTS " + ptsCode + " đã Hoàn tất nhưng sau 3 phút SM vẫn chưa nhận kết quả (lỗi đồng bộ PTS → SM)"
            + " — chạy lại Bước 5 sau, hoặc báo team PTS/SM kiểm tra phiếu này.";
    }

    private JsonNode findPtsDeploy(JsonNode reg, JsonNode smDep, String cookies) {
        java.time.format.DateTimeFormatter f = java.time.format.DateTimeFormatter.ofPattern("MM/dd/yyyy"); // PTS lọc theo MM/dd/yyyy
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("draw", 1); b.put("pageNumber", 1); b.put("pageSize", 50); b.put("Search", ""); b.put("isRejected", 0);
        b.put("category", ""); b.put("tags", ""); b.put("checkins", ""); b.put("assignedBy", "");
        b.put("createdDateFrom", LocalDate.now().minusDays(7).format(f)); b.put("createdDateTo", LocalDate.now().plusDays(1).format(f));
        b.put("listRefServiceGroupId", ""); b.put("listBranchId", ""); b.put("listRefServiceTypeId", "");
        JsonNode rows = ptsOk(pts.call("POST", "deploy/GetAllDeployOrFilter", cookies, b), "PTS GetAllDeployOrFilter").path("data");
        // Số HĐ/PL nằm ở data.registration (deploy không có) — PTS lưu appendixContractNo = PL bên SM (vd HNLL38272)
        String appNo = reg.path("appendixContractNo").asText(smDep.path("appendixContractNo").asText(""));
        String hd = reg.path("contractNo").asText(smDep.path("contractNo").asText(""));
        for (JsonNode r : rows) {
            if (!appNo.isEmpty() && appNo.equals(r.path("appendixContractNo").asText())) return r;
        }
        for (JsonNode r : rows) { // fallback: cùng HĐ, phiếu còn đang chờ
            if (!hd.isEmpty() && hd.equals(r.path("contractNo").asText()) && !"205".equals(r.path("statusCode").asText())) return r;
        }
        return null;
    }

    private JsonNode ptsDeployById(long ptsId, String cookies) {
        JsonNode d = ptsOk(pts.call("POST", "deploy/GetDeployOrFilterById", cookies, Map.of("deployId", ptsId, "serviceSupportCode", "10")),
            "PTS GetDeployOrFilterById").path("data");
        return d.isArray() ? d.path(0) : d;
    }

    private static Map<String, Object> ptsSupporter(JsonNode emp, String ptsUser) {
        JsonNode partner = null, block = null, employee = null;
        outer:
        for (JsonNode p : emp.path("partners")) for (JsonNode bl : emp.path("blocks")) {
            if (bl.path("partnerId").asInt() != p.path("partner").asInt()) continue;
            for (JsonNode e : emp.path("employees"))
                if (e.path("partnerId").asInt() == p.path("partner").asInt() && e.path("blockId").asInt() == bl.path("id").asInt()) {
                    partner = p; block = bl; employee = e; break outer;
                }
        }
        if (employee == null) outer2:
        for (JsonNode p : emp.path("partners")) for (JsonNode bl : emp.path("blocks")) {
            if (bl.path("partnerId").asInt() != p.path("partner").asInt()) continue;
            for (JsonNode e : emp.path("employees"))
                if (e.path("partnerId").asInt() == p.path("partner").asInt()) { partner = p; block = bl; employee = e; break outer2; }
        }
        if (employee == null) throw new GeneratorException("PTS: không có nhân sự nào để phân công");
        Map<String, Object> s = new LinkedHashMap<>();
        s.put("partnerid", partner.path("partner").asInt()); s.put("partnercode", partner.path("code").asInt());
        s.put("partnername", partner.path("supporter").asText()); s.put("partnerownertype", partner.path("ownerType").asInt());
        s.put("blockid", block.path("id").asInt()); s.put("blockname", block.path("subName").asText());
        s.put("accountid", employee.path("codeEmployee").asText()); s.put("accountinside", employee.path("insideAccount").asText());
        s.put("accountemail", employee.path("email").asText()); s.put("emptypecode", "802");
        s.put("createdat", LocalDateTime.now().format(DT)); s.put("createdby", ptsUser);
        return s;
    }

    private static JsonNode ptsOk(PtsApiSupport.Result r, String what) {
        JsonNode j = r.json();
        if (!r.ok() || j == null || (j.has("result") && !j.path("result").path("succeeded").asBoolean(true)))
            throw new GeneratorException(what + " lỗi HTTP " + r.status() + ": " + (j == null ? "" : j.path("messages").toString()));
        return j;
    }

    private static String txt(JsonNode n, String f) { return n.path(f).isNull() ? null : n.path(f).asText(null); }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); throw new GeneratorException("Bị ngắt"); }
    }

    /** Tìm phiếu triển khai: duyệt danh sách (mới nhất trước), khớp mã triển khai / mã địa chỉ / tiền tố mã phiếu ĐK / số HĐ / số PL. */
    private List<JsonNode> findDeploys(String code, String token) {
        List<JsonNode> out = new ArrayList<>();
        for (int page = 1; page <= 10; page++) {
            JsonNode d = mustOk(api.call("GET", "deploys?pageNumber=" + page + "&pageSize=100", token, null), "GET deploys").path("data");
            JsonNode rows = d.isArray() ? d : d.has("items") ? d.path("items") : d.path("data");
            if (!rows.isArray() || rows.isEmpty()) break;
            for (JsonNode x : rows) {
                String addr = x.path("registrationAddressCode").asText();
                if (code.equals(x.path("deployCode").asText()) || addr.equals(code) || addr.startsWith(code + "-")
                    || code.equals(x.path("contractNo").asText()) || code.equals(x.path("appendixContractNo").asText())) out.add(x);
            }
            if (!out.isEmpty() && rows.size() < 100) break;
            if (!out.isEmpty() && code.contains("TK")) break;
        }
        return out;
    }

    private JsonNode upload(String path, String token, byte[] img) {
        LlSmApiSupport.Result r = api.uploadFile(path, token, "File", "dummy.png", "image/png", img);
        if (!r.ok()) r = api.uploadFile(path, token, "file", "dummy.png", "image/png", img);
        return mustOk(r, "Tải ảnh " + path).path("data");
    }

    private static JsonNode mustOk(LlSmApiSupport.Result r, String what) {
        if (!r.ok()) {
            String err = r.json() == null ? "" : r.json().toString();
            throw new GeneratorException(what + " lỗi HTTP " + r.status() + ": " + (err.length() > 400 ? err.substring(0, 400) : err));
        }
        return r.json();
    }

    private static byte[] loadDummyPng() {
        try (InputStream in = LlApproveDeployGenerator.class.getClassLoader().getResourceAsStream("file/dummy.png")) {
            if (in == null) throw new GeneratorException("Thiếu resource file/dummy.png");
            return in.readAllBytes();
        } catch (java.io.IOException e) {
            throw new GeneratorException("Đọc dummy.png lỗi: " + e.getMessage(), e);
        }
    }
}
