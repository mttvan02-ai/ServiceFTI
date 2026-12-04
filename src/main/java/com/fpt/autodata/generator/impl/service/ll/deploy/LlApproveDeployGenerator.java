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

    public LlApproveDeployGenerator(LlSmApiSupport api) { this.api = api; }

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
            try {
                r.put("status", approveOne(addrCode, dCode, token, blockId, stopAfter, img, log, r));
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
        if (FINAL_SUCCESS.equals(dep.path("finalStatusCode").asText())) return "Thành công (đã có từ trước — bỏ qua)";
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
        if (!DONE.equals(dep.path("subscriptionStatusCode").asText())) {
            Map<String, Object> b = new LinkedHashMap<>();
            if (HA_TANG_FTI.equals(sub)) {
                b.put("subscriptionCode", sub);
                b.put("deploymentDate", now);
                b.put("note", null);
                b.put("estimatedFinishDate", tomorrow);
            } else if (ISP_KHAC.equals(sub)) {
                if (dep.path("partnerId").isMissingNode() || dep.path("partnerId").isNull())
                    throw new GeneratorException("Phiếu ISP Khác chưa có đối tác (deploy.partnerId) — kiểm tra Đối tác ở phiếu khảo sát.");
                b.put("subscriptionCode", sub);
                b.put("deploymentDate", now);
                b.put("note", null);
                b.put("appointmentDate", now);
                b.put("estimatedFinishDate", now);
                b.put("statusCode", DONE);
                b.put("partnerId", dep.path("partnerId").asLong());
                b.put("offnetName", dep.path("offnetName").isNull() ? null : dep.path("offnetName").asText(null));
                b.put("expectedDate", now);
                b.put("appointmentHourCode", null);
                b.put("isCustomerConfirmed", false);
                b.put("isDeployPts", false);
            } else if (PTS_UNITS.contains(sub)) {
                return "Dừng: đơn vị triển khai thuê bao " + sub + " (TIN/PNC) đi qua Partner Tracking — kết quả do PTS trả về, tool không tự chốt.";
            } else {
                throw new GeneratorException("Chưa hỗ trợ đơn vị triển khai thuê bao '" + sub + "'.");
            }
            mustOk(api.call("POST", "deploys/" + id + "/subscription", token, b), "Triển khai thuê bao");
            log.add(dCode + ": Triển khai thuê bao (" + sub + ") OK");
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
