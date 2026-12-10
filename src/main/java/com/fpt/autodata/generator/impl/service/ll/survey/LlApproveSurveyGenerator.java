package com.fpt.autodata.generator.impl.service.ll.survey;

import com.fpt.autodata.generator.impl.service.ll.shared.LlSmApiSupport;
import com.fpt.autodata.generator.impl.service.ll.shared.PtsApiSupport;
import com.fasterxml.jackson.databind.JsonNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import com.fpt.autodata.generator.impl.auth.GetSmTokenApiGenerator;
import com.fpt.autodata.generator.impl.auth.GetTokenApiGenerator;
import org.springframework.stereotype.Component;

import java.io.InputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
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
 *
 * <p>Thuê bao TIN/PNC (subscriptionCode 602/603, BR04-06): đi qua endpoint riêng thay vì
 * {@code subscription} thường — {@code POST surveys/{id}/subscription/ptracking}
 * {subscriptionCode, surveyAppointmentDate} — "gửi yêu cầu khảo sát thuê bao" sang hệ thống
 * Partner Tracking System (ptracking-stag.fpt.net), bắt request thật 2026-12-01. Yêu cầu token
 * của tài khoản Kỹ thuật/duyệt (vd chuyennt5) — tài khoản Sale bị 403 AUTH_403. Access/Core vẫn
 * chạy bình thường (không bị ẩn như ISP Khác), nhưng Kết quả khảo sát cuối cùng do PTS trả về,
 * tool KHÔNG tự chốt "Thành công" được — dừng lại sau khi đã gửi yêu cầu.</p>
 */
@Component
public class LlApproveSurveyGenerator implements Generator {

    static final String SUCCESS = "204";
    static final String FAIL = "205";
    private static final DateTimeFormatter DT = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss");
    private static final DateTimeFormatter PTS_DATE = DateTimeFormatter.ofPattern("MM/dd/yyyy");

    // Chốt 2026-12-03: ISP Khác (604) walkthrough thật của user trên BMS thật — 2 tài khoản vai
    // trò khác nhau, KHÔNG dùng chung accToken của param "smToken" (vốn mặc định linhntm50, tài
    // khoản role "FTI-TEC STAFF" hẹp — chỉ đủ quyền chốt Kết quả cuối cùng, không đủ quyền tạo/sửa
    // Thuê bao+Đối tác): chuyennt5 (role admin rộng, hardcode — cùng quy ước HuyenNHK/vanmtt3 của
    // PTS) tạo Thuê bao + thêm Đối tác, sau đó token "smToken" gốc (NV duyệt) mới chốt final-status.
    private static final String ISP_KHAC_TECH_USERNAME = "chuyennt5@fpt.com";
    private static final String ISP_KHAC_TECH_PASSWORD = "ISC22QC";
    /** "Tình trạng khảo sát" của ĐỐI TÁC (field riêng, không phải finalStatusCode 202-205 của survey). */
    private static final String PARTNER_STATUS_SUCCESS = "5802";
    /** Hình thức thuê đối tác (hirePartnerCode, set ở Bước 2 khi tạo địa chỉ OFFNET) yêu cầu "Tập
     *  điểm" lúc nhập thông tin kỹ thuật ở Bước 3 — reverse-engineer từ source JS thật (hằng số
     *  {@code Oe=[3504,3508]} trong chunk surveyMonitoring). Hình thức khác thì ẩn/bỏ qua field này. */
    private static final java.util.Set<String> HIRE_PARTNER_NEEDS_GROUP_POINT = java.util.Set.of("3504", "3508");

    private final LlSmApiSupport api;
    private final PtsApiSupport pts;
    private final GetTokenApiGenerator getTokenApi;
    private final GetSmTokenApiGenerator getSmTokenApi;
    private String ispKhacTechTokenCache; // cache trong 1 lần generate() — tránh login lại mỗi survey.

    public LlApproveSurveyGenerator(LlSmApiSupport api, PtsApiSupport pts,
                                     GetTokenApiGenerator getTokenApi, GetSmTokenApiGenerator getSmTokenApi) {
        this.api = api;
        this.pts = pts;
        this.getTokenApi = getTokenApi;
        this.getSmTokenApi = getSmTokenApi;
    }

    /** Đăng nhập chuyennt5 (role Kỹ thuật, hardcode) để tạo Thuê bao + Đối tác ISP Khác — cache trong
     *  phạm vi 1 lần generate() vì login tốn vài giây và có thể lặp qua nhiều khảo sát. */
    private String loginAsIspKhacTech() {
        if (ispKhacTechTokenCache != null) return ispKhacTechTokenCache;
        Map<String, Object> cred = Map.of("username", ISP_KHAC_TECH_USERNAME, "password", ISP_KHAC_TECH_PASSWORD);
        // Backend giữ 1 phiên TGT duy nhất; đăng nhập chồng nhau (tra cứu cơ hội, Bước 3...) hoặc lần đầu sau khi
        // khởi động có thể trả "Không lấy được CAS ticket" → thử lại tối đa 4 lần (seed lại TGT mỗi lần).
        RuntimeException last = null;
        for (int attempt = 1; attempt <= 4; attempt++) {
            try {
                getTokenApi.generate(cred); // seed TGT cache (BMS login) — SM token cần TGT này.
                GenerationResult sm = getSmTokenApi.generate(cred);
                Object tok = sm.getData().get("accessToken");
                if (tok == null) throw new GeneratorException("Không lấy được SM token cho " + ISP_KHAC_TECH_USERNAME + " (ISP Khác).");
                ispKhacTechTokenCache = tok.toString();
                return ispKhacTechTokenCache;
            } catch (RuntimeException e) {
                last = e;
                try { Thread.sleep(4000L); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
            }
        }
        throw last != null ? last : new GeneratorException("Không đăng nhập được " + ISP_KHAC_TECH_USERNAME);
    }

    /** "Thông tin đối tác" — partnerId do UI chọn, CHO PHÉP NHIỀU (cách nhau dấu phẩy, vd "12,15"); nếu không truyền thì
     *  tự tra {@code lookups/survey-partners} và lấy đối tác đầu tiên làm mặc định. */
    private List<Long> resolvePartnerIds(Map<String, Object> p, String token) {
        String given = Params.optString(p, "partnerId", "");
        List<Long> ids = new java.util.ArrayList<>();
        for (String s : given.split(",")) {
            s = s.trim();
            if (s.isEmpty()) continue;
            try { long v = Long.parseLong(s); if (!ids.contains(v)) ids.add(v); } catch (NumberFormatException ignored) { /* bỏ qua */ }
        }
        if (!ids.isEmpty()) return ids;
        JsonNode list = mustOk(api.call("GET", "lookups/survey-partners?search=&pageSize=1", token, null), "lookups/survey-partners").path("data");
        if (!list.isArray() || list.isEmpty()) throw new GeneratorException("Không có Đối tác nào trong lookups/survey-partners để mặc định chọn.");
        return List.of(list.get(0).path("id").asLong());
    }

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
            ParamSpec.text("technicalName").label("Tên kỹ thuật (bắt buộc khi Đơn vị KS thuê bao = ISP Khác)").defaultValue("Nguyen Van Ky Thuat"),
            ParamSpec.text("technicalPhoneNumber").label("Số điện thoại kỹ thuật (bắt buộc khi ISP Khác)").defaultValue("0900000000"),
            ParamSpec.text("partnerId").label("Đối tác (OFFNET) — id, nhiều đối tác cách nhau dấu phẩy; để trống thì tự lấy đối tác đầu tiên"),
            ParamSpec.text("groupPoint").label("Tập điểm (chỉ áp dụng khi Hình thức đối tác là 3504/3508)").defaultValue("TD-AUTO-TEST"),
            ParamSpec.text("accessCode").label("Đơn vị KS Access").defaultValue("607"),
            ParamSpec.text("ring").label("Ring").defaultValue("Cacti"),
            ParamSpec.text("switchOlt").label("Switch/OLT").defaultValue("1"),
            ParamSpec.text("portInfo").label("Port").defaultValue("1000"),
            ParamSpec.text("bookPortLat").label("SD-WAN gói: vĩ độ tìm tập điểm Book port (trống = tâm HN/HCM)"),
            ParamSpec.text("bookPortLng").label("SD-WAN gói: kinh độ tìm tập điểm Book port"),
            ParamSpec.text("bookPortTypeCore").label("SD-WAN gói: Loại core (1 Cặp core / 2 Một core)").defaultValue("2"),
            ParamSpec.text("bookPortIndoor").label("SD-WAN gói: Chiều dài Indoor (m)"),
            ParamSpec.text("bookPortOutdoor").label("SD-WAN gói: Chiều dài Outdoor (m)"),
            ParamSpec.text("stopAfter").label("Dừng sau bước (service-info | supervision | fail) — trống = chạy hết, fail = chốt Không thành công"),
            ParamSpec.text("failReasonCode").label("Mã nguyên nhân Không thành công (khi Chạy tới = fail)").defaultValue("902")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        String token = Params.requireString(p, "smToken");
        String code = Params.requireString(p, "surveyCode").trim().toUpperCase();
        String follow = Params.requireString(p, "ftiTechFollow").trim();
        List<String> log = new ArrayList<>();
        ispKhacTechTokenCache = null; // token chuyennt5 chỉ cache trong 1 lần generate() (tránh dùng token hết hạn của lần trước)

        List<Integer> ids = resolveSurveyIds(code, token, log);
        if (ids.isEmpty()) throw new GeneratorException("Không tìm thấy khảo sát nào cho " + code);

        byte[] img = loadDummyPng();
        String today = LocalDate.now().toString();
        List<Map<String, Object>> results = new ArrayList<>();
        List<Integer> work = new ArrayList<>(ids);
        // subscriptionCode=ROTATE ("5 phương án"): các phiếu ONNET của cùng mã lần lượt nhận Hạ tầng FTI → TIN → PNC
        // (theo thứ tự id tăng dần = thứ tự địa chỉ tạo ở Bước 2); OFFNET vẫn tự ép ISP Khác (604).
        boolean rotate = "ROTATE".equalsIgnoreCase(opt(p, "subscriptionCode", "611"));
        if (rotate) java.util.Collections.sort(work);
        String[] rotateUnits = {"611", "602", "603"};
        int onnetSeq = 0;
        Map<Integer, String> rotAssigned = new java.util.HashMap<>();
        java.util.Set<Integer> retried = new java.util.HashSet<>();
        for (int wi = 0; wi < work.size(); wi++) {
            int id = work.get(wi);
            Map<String, Object> r = new LinkedHashMap<>();
            r.put("surveyId", id);
            try {
                JsonNode d = mustOk(api.call("GET", "surveys/" + id, token, null), "GET surveys/" + id).path("data");
                JsonNode sv = d.path("survey");
                JsonNode addr = d.path("registrationAddress");
                r.put("surveyCode", sv.path("code").asText());
                r.put("registrationCode", d.path("registration").path("code").asText());
                int chT = addr.path("channelTypeCode").asInt(0);
                String rotUnit = null;
                if (rotate && chT == 6100) {
                    if (!rotAssigned.containsKey(id)) rotAssigned.put(id, rotateUnits[onnetSeq++ % rotateUnits.length]);
                    rotUnit = rotAssigned.get(id);
                }
                r.put("channelType", chT);
                if (SUCCESS.equals(sv.path("finalStatusCode").asText())) {
                    r.put("status", "Đã Thành công từ trước — bỏ qua");
                    if (missingServiceInfo(addr)) { // vd phiếu Quốc tế chạy bằng bản cũ: chốt rồi mà thiếu Cáp/Chuẩn đấu nối
                        try {
                            putServiceInfo(addr, p, token);
                            r.put("status", "Đã Thành công từ trước — đã bổ sung Thông tin dịch vụ");
                            log.add(id + ": bổ sung service-info cho phiếu đã Thành công OK");
                        } catch (Exception e) {
                            r.put("missing", List.of("Thông tin dịch vụ (port/cáp/chuẩn đấu nối)"));
                            r.put("status", "⚠ Đã Thành công từ trước nhưng THIẾU Thông tin dịch vụ — bổ sung lỗi: " + e.getMessage());
                        }
                    }
                    results.add(r);
                    continue;
                }
                String subCode = rotate ? (rotUnit != null ? rotUnit : "604") : opt(p, "subscriptionCode", "611");
                // Phiếu OFFNET - ISP Khác (channelTypeCode 6101 qua hạ tầng FPT / 6102 không qua) trên UI chỉ có
                // đơn vị "ISP Khác" (604). Gọi API thiếu subscriptionCode trước đây làm phiếu OFFNET bị duyệt như
                // ONNET (Hạ tầng FTI + Access + Core) mà không lỗi — tự ép 604 cho đúng luồng UI.
                int channelType = addr.path("channelTypeCode").asInt(0);
                if ((channelType == 6101 || channelType == 6102) && !"604".equals(subCode)) {
                    log.add(id + ": phiếu OFFNET ISP Khác (channelType " + channelType + ") → dùng đơn vị Thuê bao ISP Khác (604) thay cho " + subCode);
                    subCode = "604";
                }
                r.put("unit", subCode); // ghi SAU khi ép 604 cho OFFNET (trước đây nhãn UI hiện nhầm "Hạ tầng FTI")
                boolean partnerSub = "602".equals(subCode) || "603".equals(subCode); // TIN / PNC — khảo sát thuê bao do Partner Tracking System xử lý
                // ISP Khác (604, OFFNET): xác nhận live 2026-12-03 từ phiếu thật (vd HCMDK004569-0003,
                // id 43927) — accessCode/coreCode/accessId/coreId/accessStatusCode/coreStatusCode đều
                // null/0, isPartnerOffnet=1. BMS KHÔNG tạo Access/Core cho loại này — chỉ Thuê bao rồi
                // chốt thẳng Kết quả cuối cùng.
                boolean skipAccessCore = "604".equals(subCode);
                // 1. Thông tin dịch vụ — fix 2026-12-08 (HNDK002223-0004/0005): địa chỉ Quốc tế/Trong DC đã có
                // Port Interface từ Bước 2 → điều kiện cũ "chưa có port" làm bỏ qua cả Cáp/Chuẩn đấu nối/Loại cáp
                // mà phiếu vẫn chốt Thành công. Giờ gửi khi THIẾU BẤT KỲ trường nào; port đã có thì giữ nguyên.
                if (missingServiceInfo(addr)) {
                    putServiceInfo(addr, p, token);
                    log.add(id + ": service-info OK");
                }
                String stopAfter = Params.optString(p, "stopAfter", "");
                boolean fail = "fail".equals(stopAfter);
                if ("service-info".equals(stopAfter)) { r.put("status", "Dừng sau Thông tin dịch vụ"); results.add(r); continue; }
                // SD-WAN gói (11020–11023): UI KHÔNG có "Giám sát khảo sát" mà chỉ có "Book port" (bundle SM:
                // serviceType Sdwan40/70/120/200 → nút Book port thay Giám sát). Trước đây tool gọi Thuê bao/Access/
                // Core/final-status → phiếu "Thành công" nhưng khối BOOK PORT trống. Giờ đi đúng luồng UI.
                int serviceTypeId = d.path("registration").path("serviceTypeId").asInt(0);
                if (serviceTypeId >= 11020 && serviceTypeId <= 11023) {
                    bookPort(id, addr, p, token, log);
                    JsonNode after = api.call("GET", "surveys/" + id, token, null).json().path("data").path("survey");
                    r.put("status", after.path("finalStatusName").asText("?") + " (đã Book port)");
                    results.add(r);
                    continue;
                }
                // 2a. Thuê bao — TIN/PNC đi qua endpoint riêng "gửi yêu cầu sang Partner Tracking
                // System" (bắt request thật 2026-12-01: POST surveys/{id}/subscription/ptracking
                // {subscriptionCode, surveyAppointmentDate}, gọi bằng tài khoản Kỹ thuật/duyệt —
                // tài khoản Sale bị 403). Hạ tầng FTI (611) vẫn theo endpoint subscription cũ.
                long subscriptionId = sv.path("subscriptionId").asLong(0);
                if (subscriptionId <= 0) { // BMS trả 0 (không phải null) khi chưa tạo
                    if (partnerSub) {
                        // PTS (TIN/PNC) bắt buộc địa chỉ có Khu vực (refLocationId > 0). Địa chỉ "Trong DC" / chưa gán chi nhánh
                        // có refLocationId = 0 → PTS trả "Khu vực lớn hơn 0". Báo rõ thay vì để lỗi khó hiểu.
                        if (addr.path("refLocationId").asInt(0) <= 0) {
                            throw new GeneratorException("Địa chỉ khảo sát '" + addr.path("address").asText("") + "' không có Khu vực (refLocationId=0, "
                                + "thường là địa chỉ Trong DC) nên không gửi được sang Partner Tracking của TIN/PNC — hãy chọn Đơn vị thuê bao = Hạ tầng FTI cho phiếu này.");
                        }
                        Map<String, Object> b = new LinkedHashMap<>();
                        b.put("subscriptionCode", subCode);
                        b.put("surveyAppointmentDate", LocalDateTime.now().plusDays(1).format(DT));
                        mustOk(api.call("POST", "surveys/" + id + "/subscription/ptracking", token, b), "subscription/ptracking");
                        log.add(id + ": đã gửi yêu cầu khảo sát thuê bao sang Partner Tracking System ("
                            + ("602".equals(subCode) ? "TIN" : "PNC") + ")");
                    } else if (skipAccessCore) {
                        // ISP Khác, bước 1 — walkthrough thật của user 2026-12-03: tài khoản
                        // chuyennt5 (Kỹ thuật) tạo Thuê bao với thông tin kỹ thuật, CHƯA chốt kết quả
                        // (statusCode để trống — "cập nhật thông tin kỹ thuật rồi bấm lưu").
                        String techToken = loginAsIspKhacTech();
                        boolean needsGroupPoint = HIRE_PARTNER_NEEDS_GROUP_POINT.contains(addr.path("hirePartnerCode").asText(""));
                        // Giống UI (bắt 2026-12-04, survey 44325/44327): "Cập nhật thông tin kỹ thuật" gọi
                        // POST surveys/{id}/subscription/technical-contact — lưu Tên/SĐT kỹ thuật (+ Tập điểm).
                        // Trước đây tool POST subscription full body → màn Giám sát KHÔNG hiện Tên/SĐT kỹ thuật.
                        Map<String, Object> tc = new LinkedHashMap<>();
                        tc.put("subscriptionId", null);
                        tc.put("technicalName", opt(p, "technicalName", "Nguyen Van Ky Thuat"));
                        tc.put("technicalPhoneNumber", opt(p, "technicalPhoneNumber", "0900000000"));
                        tc.put("groupPoint", needsGroupPoint ? opt(p, "groupPoint", "TD-AUTO-TEST") : null);
                        JsonNode tcData = mustOk(api.call("POST", "surveys/" + id + "/subscription/technical-contact", techToken, tc), "subscription/technical-contact (chuyennt5, ISP Khác)").path("data");
                        subscriptionId = tcData.isNumber() ? tcData.asLong() : tcData.path("subscriptionId").asLong(tcData.path("id").asLong(0));
                        if (subscriptionId <= 0) subscriptionId = mustOk(api.call("GET", "surveys/" + id, token, null), "GET surveys/" + id)
                            .path("data").path("survey").path("subscriptionId").asLong(0);
                        if (subscriptionId <= 0) throw new GeneratorException("technical-contact OK nhưng chưa có subscriptionId cho survey " + id);
                        log.add(id + ": chuyennt5 cập nhật thông tin kỹ thuật + lưu Thuê bao OK (subscriptionId=" + subscriptionId + ")");
                    } else {
                        Map<String, Object> b = new LinkedHashMap<>();
                        b.put("subscriptionCode", subCode);
                        b.put("note", null);
                        b.put("surveyRecommendedDate", null);
                        b.put("surveyAppointmentDate", null);
                        b.put("surveyFinalDate", LocalDateTime.now().format(DT));
                        b.put("surveyDate", today);
                        mustOk(api.call("POST", "surveys/" + id + "/subscription", token, b), "subscription");
                        log.add(id + ": thuê bao OK");
                    }
                }
                if (skipAccessCore) {
                    // ISP Khác, bước 2 — walkthrough thật: vẫn tài khoản chuyennt5, bấm "+ Thêm mới"
                    // Thông tin đối tác (PUT subscription/{id} với partners[]+statusCode) — verify
                    // sống 2026-12-03 trên survey 44267: PUT này gắn đối tác + Thuê bao = Thành công,
                    // SAU ĐÓ final-status (bước dưới, chạy bằng token "smToken" gốc = NV duyệt, vd
                    // linhntm50) mới KHÔNG còn bị chặn SURVEY_DETAIL_NOT_ASSIGNED nữa.
                    String techToken = loginAsIspKhacTech();
                    List<Long> partnerIds = resolvePartnerIds(p, techToken);
                    boolean needsGroupPoint = HIRE_PARTNER_NEEDS_GROUP_POINT.contains(addr.path("hirePartnerCode").asText(""));
                    Map<String, Object> b = new LinkedHashMap<>();
                    b.put("statusCode", fail ? FAIL : SUCCESS);
                    b.put("reasonCode", null);
                    b.put("reasonNotOkCode", fail ? opt(p, "failReasonCode", "902") : null);
                    b.put("technicalName", opt(p, "technicalName", "Nguyen Van Ky Thuat"));
                    b.put("technicalPhoneNumber", opt(p, "technicalPhoneNumber", "0900000000"));
                    b.put("groupPoint", needsGroupPoint ? opt(p, "groupPoint", "TD-AUTO-TEST") : null);
                    b.put("ticket", null);
                    // UI gửi Điểm đầu = địa chỉ khảo sát, Hình thức thuê = hirePartnerCode của địa chỉ (Bước 2),
                    // Ngày đề nghị / Ngày hẹn khảo sát (UI bắt buộc "Ngày hẹn khảo sát *") — trước đây tool gửi null.
                    b.put("firstPoint", addr.path("address").asText(null));
                    b.put("finalPoint", null);
                    b.put("note", null);
                    b.put("surveyRecommendedDate", LocalDateTime.now().format(DT));
                    b.put("surveyAppointmentDate", LocalDateTime.now().format(DT));
                    b.put("surveyFinalDate", LocalDateTime.now().format(DT));
                    b.put("surveyDate", null);
                    String hire = addr.path("hirePartnerCode").asText("");
                    b.put("partnerHire", hire.isBlank() ? null : hire);
                    // UNCONFIRMED live cho nhánh fail: trạng thái đối tác "Không thành công" (5803) —
                    // chỉ verify sống nhánh Thành công (5802) trên survey 44267, xem Javadoc lớp này.
                    List<Map<String, Object>> partnerRows = new java.util.ArrayList<>();
                    for (long pid : partnerIds) partnerRows.add(Map.of("partnerId", pid, "statusCode", fail ? "5803" : PARTNER_STATUS_SUCCESS));
                    b.put("partners", partnerRows);
                    mustOk(api.call("PUT", "surveys/" + id + "/subscription/" + subscriptionId, techToken, b), "subscription update (thêm đối tác, ISP Khác)");
                    log.add(id + ": chuyennt5 thêm thông tin đối tác (partnerId=" + partnerIds + "), kết quả Thuê bao = "
                        + (fail ? "Không thành công" : "Thành công") + " OK");
                }
                // 2b. Access (bỏ qua với ISP Khác — BMS không tạo Access/Core cho loại này)
                if (!skipAccessCore && sv.path("accessId").asLong(0) <= 0) { // BMS trả 0 (không phải null) khi chưa tạo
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
                // 2c. Core (bỏ qua với ISP Khác)
                if (!skipAccessCore && sv.path("coreId").asLong(0) <= 0) { // BMS trả 0 (không phải null) khi chưa tạo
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
                // TIN/PNC: chốt 2026-12-02 — "Chạy tới" = Hết-Thành công → tool tự "đóng vai" nhân sự
                // PTS luôn (Tiếp nhận → Phân công → Cập nhật kết quả = Thành công bên PTS), SAU ĐÓ vẫn
                // chốt tiếp "Kết quả khảo sát cuối cùng" bên BMS = Thành công (không dừng lại ở PTS
                // như trước — user yêu cầu 2026-12-02 phải thấy kết quả cuối cùng trên BMS luôn).
                // "Chạy tới" = Hết-Không thành công → không ép PTS thành công, chốt thẳng BMS = Không
                // thành công (bỏ qua approveViaPts vì không hợp lý vừa báo PTS thành công vừa báo BMS
                // thất bại).
                if (partnerSub && !fail) {
                    // Chốt 2026-12-02: tài khoản PTS mặc định theo loại thuê bao, KHÔNG cho chỉnh
                    // sửa — TIN (602) dùng HuyenNHK, PNC (603) dùng vanmtt3 (2 tài khoản PTS thật
                    // khác nhau, mỗi tài khoản chỉ thấy đúng phiếu của loại thuê bao tương ứng).
                    String ptsUser = "602".equals(subCode) ? "HuyenNHK" : "vanmtt3";
                    String ptsStatus = approveViaPts(id, r.get("registrationCode").toString(), ptsUser, token, log);
                    log.add(id + ": " + ptsStatus);
                }
                // 3. Kết quả khảo sát cuối cùng — "fail" = chốt Không thành công (205), bắt request
                // thật cho thấy BMS đòi thêm failReasonCode (vd 901/902/903) khi finalStatusCode=205,
                // nếu không trả lỗi UNHANDLED_EXCEPTION "Vui lòng chọn nguyên nhân không thành công".
                Map<String, Object> fs = new LinkedHashMap<>();
                fs.put("finalStatusCode", fail ? FAIL : SUCCESS);
                fs.put("ftiTechFollow", follow);
                if (fail) fs.put("failReasonCode", opt(p, "failReasonCode", "902"));
                LlSmApiSupport.Result fr = api.call("PUT", "surveys/" + id + "/final-status", token, fs);
                // Một số loại (vd FTTH OFFNET) bắt buộc "Bản vẽ/phương án thi công" → topology = JSON-string {fileId,fileName}
                // (bắt request thật HNDK002155 / 44154). Chỉ gửi khi BMS đòi.
                if ("TOPOLOGY_REQUIRED".equals(fr.json() == null ? "" : fr.json().path("code").asText())) {
                    fs.put("topology", LlSmApiSupport.MAPPER.writeValueAsString(upload(img, token)));
                    fr = api.call("PUT", "surveys/" + id + "/final-status", token, fs);
                    log.add(id + ": gửi kèm bản vẽ/phương án thi công (topology)");
                }
                // ISP Khác OFFNET "không qua hạ tầng FPT" (6102): xác nhận live 2026-12-03 — BMS tự
                // chốt finalStatusCode ngay khi PUT subscription đạt statusCode=204 (không cần PUT
                // final-status riêng), khác với "qua hạ tầng FPT" (6101) vẫn cần bước này. PUT
                // final-status ở đây vẫn luôn thử (để không phải rẽ nhánh theo 6101/6102) — nếu BMS
                // đã tự chốt từ trước thì trả SURVEY_ALREADY_FINALIZED, coi là thành công luôn.
                boolean alreadyFinalized = "SURVEY_ALREADY_FINALIZED".equals(fr.json() == null ? "" : fr.json().path("code").asText());
                if (!alreadyFinalized) mustOk(fr, "final-status");
                JsonNode afterAll = api.call("GET", "surveys/" + id, token, null).json().path("data");
                JsonNode after = afterAll.path("survey");
                r.put("status", after.path("finalStatusName").asText("?"));
                log.add(id + ": final-status" + (alreadyFinalized ? " (BMS đã tự chốt sẵn)" : "") + " → " + r.get("status"));
                // Kiểm tra lại dữ liệu thật trên phiếu — thiếu thì báo ⚠ (UI không được tính là xong).
                List<String> missing = new java.util.ArrayList<>();
                if (missingServiceInfo(afterAll.path("registrationAddress"))) missing.add("Thông tin dịch vụ (port/cáp/chuẩn đấu nối)");
                if (after.path("subscriptionId").asLong(0) <= 0) missing.add("Thuê bao");
                if (!skipAccessCore && !partnerSub && after.path("accessId").asLong(0) <= 0) missing.add("Access");
                if (!skipAccessCore && !partnerSub && after.path("coreId").asLong(0) <= 0) missing.add("Core");
                if (!missing.isEmpty()) {
                    r.put("missing", missing);
                    r.put("status", "⚠ " + r.get("status") + " nhưng THIẾU: " + String.join(", ", missing));
                    log.add(id + ": ⚠ thiếu dữ liệu: " + missing);
                }
            } catch (Exception e) {
                // Lỗi thoáng qua (CAS/token/đồng bộ BMS) — các bước đều idempotent (đã có thì bỏ qua) nên TỰ THỬ LẠI 1 lần
                // thay vì bắt người dùng bấm Duyệt lần 2.
                if (retried.add(id)) {
                    log.add(id + ": lỗi lần 1 (" + e.getMessage() + ") — tự thử lại…");
                    ispKhacTechTokenCache = null;
                    try { Thread.sleep(4000L); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
                    work.add(id);
                    continue;
                }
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

    /**
     * Book port cho SD-WAN gói — y hệt modal "Book port" của SM v2 (bundle index.*.js, 2026-12-04):
     * GET surveys/map-ports?lat&lng&locationId(=refLocationId)&districtId&wardId&fullAddressVN → danh sách tập điểm
     * {deviceName, latLng, portTotal, portFree, address,...}; chọn tập điểm còn port free nhiều nhất;
     * POST surveys/{id}/book-port {deviceName, bookportAddress, pop(=deviceName trước dấu "."), typeCore
     * ("1" Cặp core / "2" Một core), indoorLength, outdoorLength, xCoordinates, yCoordinates}.
     * Toạ độ: param bookPortLat/bookPortLng; không truyền thì lấy tâm thành phố theo locationId (4 HN / 8 HCM).
     * Không có hạ tầng → báo lỗi rõ (KHÔNG lén duyệt qua Giám sát như trước).
     */
    private void bookPort(int id, JsonNode addr, Map<String, Object> p, String token, List<String> log) {
        String latS = Params.optString(p, "bookPortLat", ""), lngS = Params.optString(p, "bookPortLng", "");
        boolean hcm = addr.path("locationId").asInt(0) == 8;
        double lat = latS.isBlank() ? (hcm ? 10.7725 : 21.0285) : Double.parseDouble(latS.trim());
        double lng = lngS.isBlank() ? (hcm ? 106.6980 : 105.8542) : Double.parseDouble(lngS.trim());
        // map-ports (Portnet) nhận locationId vùng (HCM 8 / HN 4) — refLocationId (vd 76) luôn trả "Không có Hạ tầng".
        String q = "lat=" + lat + "&lng=" + lng + "&locationId=" + addr.path("locationId").asInt()
            + "&districtId=" + addr.path("districtId").asLong() + "&wardId=" + addr.path("wardId").asLong()
            + "&fullAddressVN=" + URLEncoder.encode(addr.path("address").asText(""), StandardCharsets.UTF_8);
        LlSmApiSupport.Result mr = api.call("GET", "surveys/map-ports?" + q, token, null);
        JsonNode mj = mr.json();
        if (mj == null || !mj.path("success").asBoolean(false)) {
            String msg = mj == null ? ("HTTP " + mr.status()) : mj.path("error").path("message").asText(mj.path("code").asText("?"));
            throw new GeneratorException("Book port: không lấy được tập điểm quanh (" + lat + "," + lng + ") — " + msg
                + ". Truyền bookPortLat/bookPortLng ở chỗ có hạ tầng (giống click bản đồ trên UI).");
        }
        JsonNode best = null;
        for (JsonNode pt : mj.path("data")) {
            if (pt.path("latLng").asText("").split(",").length != 2 || pt.path("portFree").asInt(0) <= 0) continue;
            if (best == null || pt.path("portFree").asInt() > best.path("portFree").asInt()) best = pt;
        }
        if (best == null) throw new GeneratorException("Book port: không có tập điểm còn port free quanh (" + lat + "," + lng + ").");
        String[] ll = best.path("latLng").asText().split(",");
        String device = best.path("deviceName").asText("");
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("deviceName", device);
        b.put("bookportAddress", best.path("address").asText(null));
        b.put("pop", device.split("\\.")[0]);
        b.put("typeCore", opt(p, "bookPortTypeCore", "2"));
        String in = Params.optString(p, "bookPortIndoor", ""), out = Params.optString(p, "bookPortOutdoor", "");
        b.put("indoorLength", in.isBlank() ? null : Integer.valueOf(in.trim()));
        b.put("outdoorLength", out.isBlank() ? null : Integer.valueOf(out.trim()));
        b.put("xCoordinates", ll[0].trim());
        b.put("yCoordinates", ll[1].trim());
        mustOk(api.call("POST", "surveys/" + id + "/book-port", token, b), "book-port");
        log.add(id + ": Book port OK — tập điểm " + device + " (free " + best.path("portFree").asInt() + "/" + best.path("portTotal").asInt() + ")");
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

    /**
     * Tự động hoá phía Partner Tracking System cho thuê bao TIN/PNC (BR04-06) — "đóng vai" nhân sự
     * PTS: Tiếp nhận yêu cầu → Phân công nhân sự → Cập nhật kết quả = Thành công. Reverse-engineer
     * 2026-12-01/02 từ JS nguồn PTS thật + walkthrough thật (ticket PKSTIN2612020001, tk HuyenNHK).
     *
     * <p>Liên kết BMS↔PTS: đã PHÁT HIỆN LÀ SAI (2026-12-02, test thật) rằng mã PTS KHÔNG đơn giản
     * bằng {@code bms_SurveyCode} đổi tiền tố {@code PKSBMS}→{@code PKSTIN} — PTS tự sinh {@code code}
     * theo số thứ tự RIÊNG của nó, chỉ TRÙNG NGẪU NHIÊN với số của BMS khi forward tuần tự/đơn lẻ;
     * khi forward dồn dập (nhiều phiếu cùng lúc, như trong lúc test) 2 chuỗi số lệch nhau — ví dụ
     * forward {@code PKSBMS2612020019} nhưng PTS tạo {@code PKSTIN2612020013}. Không có field back-
     * reference nào từ PTS về BMS ({@code GetSurveyById} không có bmsCode/refCode/externalId) → định
     * danh đúng phiếu bằng cách khớp {@code address} + {@code customerName} (2 field có sẵn ở cả BMS
     * list item lẫn PTS {@code GetAllSurveyFilter} item, đủ riêng biệt vì address/customerName test
     * data luôn sinh ngẫu nhiên per-record) — thử khớp theo mã đoán trước (nhanh, vẫn đúng phần lớn
     * lúc forward đơn lẻ), rớt thì fallback khớp address+customerName. Không có cách tra PTS theo mã
     * trực tiếp ({@code GetAllSurveyFilter.SurveyCode} không hoạt động độc lập, đã test) — phải liệt
     * kê theo khoảng ngày tạo rồi lọc lại ở client.</p>
     */
    private String approveViaPts(int id, String registrationCode, String ptsUsername, String token, List<String> log) throws Exception {
        JsonNode bmsItem = findBmsSurveyItem(registrationCode, token);
        if (bmsItem == null) {
            throw new GeneratorException("Không tìm được thông tin " + registrationCode + " để tra bên PTS.");
        }
        String bmsSurveyCode = bmsItem.path("bms_SurveyCode").asText(null);
        String address = bmsItem.path("address").asText("");
        String customerName = bmsItem.path("customerName").asText("");
        String ptsCodeGuess = bmsSurveyCode != null && bmsSurveyCode.startsWith("PKSBMS")
            ? "PKSTIN" + bmsSurveyCode.substring("PKSBMS".length()) : null;
        String cookies = pts.login(ptsUsername);
        int ptsId = findPtsSurveyId(cookies, ptsCodeGuess, address, customerName);
        log.add(id + ": PTS (khớp theo mã đoán hoặc địa chỉ/khách hàng) → id " + ptsId);

        JsonNode sv = ptsMustOk(pts.call("POST", "Survey/GetSurveyById", cookies, Map.of("SurveyId", ptsId)), "PTS GetSurveyById").path("data");
        String status = sv.path("statusCode").asText();
        String serviceSupportCode = sv.path("serviceSupportCode").asText("10");
        int refLocationId = sv.path("refLocationId").asInt();

        if ("101".equals(status)) {
            ptsMustOk(pts.call("POST", "Survey/SurveyAcceptRequirement", cookies,
                Map.of("SurveyId", ptsId, "StatusCode", "102", "serviceSupportCode", serviceSupportCode)), "PTS Tiếp nhận yêu cầu");
            log.add(id + ": PTS tiếp nhận yêu cầu OK");
            status = "102";
        }
        if ("102".equals(status)) {
            JsonNode emp = ptsMustOk(pts.call("GET", "Parapiora/GetEmployee/" + refLocationId, cookies, null), "PTS GetEmployee").path("data");
            Map<String, Object> supporter = pickPtsSupporter(emp, refLocationId, ptsUsername);
            Map<String, Object> ab = new LinkedHashMap<>();
            ab.put("id", ptsId);
            ab.put("statusCode", "103");
            ab.put("dataSupporterJson", PtsApiSupport.MAPPER.writeValueAsString(List.of(supporter)));
            ab.put("isUpdateAssigment", false);
            ab.put("serviceSupportCode", serviceSupportCode);
            ab.put("locationId", refLocationId);
            ptsMustOk(pts.call("POST", "Survey/SurveyAssignment", cookies, ab), "PTS Phân công nhân sự");
            log.add(id + ": PTS phân công nhân sự OK (" + supporter.get("employeecode") + ")");
            status = "103";
        }
        if (!"105".equals(status)) {
            JsonNode upload = ptsMustOk(pts.uploadFile("FileStream/UploadRequestForm", cookies, "dummy.png", "image/png", loadDummyPng()),
                "PTS upload ảnh phương án");
            String filePath = upload.path("result").asText();
            Map<String, Object> plan = new LinkedHashMap<>();
            plan.put("images", Map.of("url", "http://filestreamupload-stag.fpt.vn/api/PartnerTracking/File/Get?filename=", "filename", filePath));
            plan.put("randomId", "id_" + id);
            Map<String, Object> detail = new LinkedHashMap<>();
            detail.put("constructionplan", List.of(plan));
            detail.put("causelatetime", Map.of());
            detail.put("constructdesign", Map.of());
            detail.put("reasonNotOk", Map.of());
            detail.put("note", "Auto test data");
            Map<String, Object> rb = new LinkedHashMap<>();
            rb.put("surveyId", ptsId);
            rb.put("statusCode", "105");
            rb.put("dataDetailJson", PtsApiSupport.MAPPER.writeValueAsString(detail));
            rb.put("finishedDate", LocalDateTime.now().format(DT));
            rb.put("surveyCoverTimeMinutes", 30);
            rb.put("existTimeMinutes", 20);
            rb.put("travelledDistance", 1);
            rb.put("EmployeeTravelledDistances", List.of());
            rb.put("serviceSupportCode", serviceSupportCode);
            ptsMustOk(pts.call("POST", "Survey/SurveyUpdateResult", cookies, rb), "PTS Cập nhật kết quả");
            log.add(id + ": PTS cập nhật kết quả = Thành công OK");
        }
        JsonNode after = ptsMustOk(pts.call("POST", "Survey/GetSurveyById", cookies, Map.of("SurveyId", ptsId)), "PTS GetSurveyById").path("data");
        return "PTS " + after.path("code").asText("?") + ": " + after.path("statusName").asText("?");
    }

    /** Tra cả item (registrationCode/bms_SurveyCode/address/customerName — field chỉ có ở list/search,
     *  GET surveys/{id} đơn lẻ không có bms_SurveyCode/address/customerName ở top level). */
    private JsonNode findBmsSurveyItem(String registrationCode, String token) {
        JsonNode r = mustOk(api.call("GET", "surveys?searchText=" + URLEncoder.encode(registrationCode, StandardCharsets.UTF_8)
            + "&pageNumber=1&pageSize=50", token, null), "tìm thông tin khảo sát").path("data");
        JsonNode items = r.isArray() ? r : r.path("items");
        for (JsonNode it : items) {
            if (registrationCode.equalsIgnoreCase(it.path("registrationCode").asText(""))) {
                return it;
            }
        }
        return null;
    }

    /** PTS GetAllSurveyFilter.SurveyCode không lọc được độc lập (đã test) — liệt kê theo khoảng ngày
     *  tạo rồi lọc lại ở client. Thử khớp {@code code} đoán trước (nhanh, hay đúng khi forward đơn
     *  lẻ); nếu không thấy — hoặc tìm thấy mã đoán nhưng address/customerName không khớp (coincidence
     *  trùng mã của 1 phiếu KHÁC) — fallback khớp đúng theo {@code address}+{@code customerName}. */
    private int findPtsSurveyId(String cookies, String ptsCodeGuess, String address, String customerName) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("Draw", 1);
        body.put("PageNumber", 1);
        body.put("PageSize", 200);
        body.put("SurveyCode", "");
        body.put("AssignedBy", "");
        body.put("StatusCode", "");
        body.put("BusinessPlaceId", "");
        body.put("CreatedDateFrom", LocalDate.now().minusDays(90).format(PTS_DATE));
        body.put("CreatedDateTo", LocalDate.now().plusDays(30).format(PTS_DATE));
        body.put("ListRefServiceGroupId", "");
        body.put("ListBranchId", "");
        body.put("ListRefServiceTypeId", "");
        JsonNode resp = ptsMustOk(pts.call("POST", "survey/GetAllSurveyFilter", cookies, body), "PTS GetAllSurveyFilter").path("data");
        List<JsonNode> addressMatches = new ArrayList<>();
        for (JsonNode it : resp) {
            boolean addrMatch = !address.isBlank() && address.equalsIgnoreCase(it.path("address").asText(""))
                && customerName.equalsIgnoreCase(it.path("customerName").asText(""));
            if (addrMatch) addressMatches.add(it);
            if (ptsCodeGuess != null && ptsCodeGuess.equals(it.path("code").asText()) && addrMatch) {
                return it.path("id").asInt(); // mã đoán đúng VÀ khớp cả address/customerName — chắc chắn đúng phiếu
            }
        }
        if (addressMatches.size() == 1) return addressMatches.get(0).path("id").asInt();
        if (addressMatches.size() > 1) {
            throw new GeneratorException("Tìm thấy " + addressMatches.size() + " phiếu PTS cùng address+customerName ("
                + address + " / " + customerName + ") — không thể xác định đúng phiếu, cần đối chiếu tay.");
        }
        throw new GeneratorException("Không tìm thấy phiếu PTS cho address='" + address + "', customerName='" + customerName
            + "' (mã đoán " + ptsCodeGuess + ") trong 90 ngày gần đây (tài khoản PTS có thể không thấy phiếu này).");
    }

    /**
     * Chọn đối tác/khối/nhân sự để Phân công — KHÔNG lấy đối tác đầu danh sách một cách mù quáng
     * (dữ liệu thật cho thấy nhiều đối tác không hề có nhân sự nào, vd "TIN-BGG TF" ở locationId 240
     * trong khi "TIN BGG-01" cùng tỉnh có nhân sự ở hầu hết các khối) — duyệt tất cả đối tác, ưu
     * tiên tổ hợp đối tác/khối đã xác nhận CÓ nhân sự khớp đúng (không phải fallback blockId=0), để
     * Phân công luôn thành công bất kể tỉnh/thành nào.
     */
    private Map<String, Object> pickPtsSupporter(JsonNode emp, int refLocationId, String ptsUsername) {
        JsonNode partners = emp.path("partners");
        if (!partners.isArray() || partners.isEmpty()) throw new GeneratorException("Không có đối tác nào ở locationId " + refLocationId);

        JsonNode partner = null, block = null, employee = null;
        for (JsonNode p : partners) {
            int pid = p.path("partner").asInt();
            for (JsonNode b : emp.path("blocks")) {
                if (b.path("partnerId").asInt() != pid) continue;
                int bid = b.path("id").asInt();
                for (JsonNode e : emp.path("employees")) {
                    if (e.path("partnerId").asInt() == pid && e.path("blockId").asInt() == bid) {
                        partner = p; block = b; employee = e; break;
                    }
                }
                if (employee != null) break;
            }
            if (employee != null) break;
        }
        if (employee == null) { // không đối tác nào có khối khớp đúng → fallback nhân sự chung (blockId=0) của đối tác đầu tiên
            partner = partners.get(0);
            int partnerId = partner.path("partner").asInt();
            for (JsonNode b : emp.path("blocks")) {
                if (b.path("partnerId").asInt() == partnerId) { block = b; break; }
            }
            if (block == null) throw new GeneratorException("Không có khối (block) nào cho đối tác " + partnerId);
            for (JsonNode e : emp.path("employees")) {
                if (e.path("partnerId").asInt() == partnerId) { employee = e; break; }
            }
            if (employee == null) throw new GeneratorException("Không tìm được đối tác nào có nhân sự ở locationId " + refLocationId);
        }
        int partnerId = partner.path("partner").asInt();
        int blockId = block.path("id").asInt();
        Map<String, Object> s = new LinkedHashMap<>();
        s.put("partnercode", partner.path("code").asInt());
        s.put("partnername", partner.path("supporter").asText());
        s.put("partnerownertype", String.valueOf(partner.path("ownerType").asInt()));
        s.put("blockid", blockId);
        s.put("blockname", block.path("subName").asText());
        s.put("accountid", 0);
        s.put("accountinside", employee.path("insideAccount").asText());
        s.put("accountemail", employee.path("email").asText());
        s.put("emptypecode", "802");
        s.put("employeecode", employee.path("codeEmployee").asText());
        s.put("createdat", LocalDateTime.now().format(DT));
        s.put("createdby", ptsUsername);
        s.put("locationid", refLocationId);
        s.put("partnerid", partnerId);
        s.put("travelleddistance", 1);
        return s;
    }

    private static JsonNode ptsMustOk(PtsApiSupport.Result r, String what) {
        if (!r.ok()) {
            String j = String.valueOf(r.json());
            throw new GeneratorException(what + " thất bại (HTTP " + r.status() + "): " + (j.length() > 500 ? j.substring(0, 500) + "…" : j));
        }
        return r.json();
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

    /** PUT Thông tin dịch vụ khảo sát — Port giữ nguyên nếu địa chỉ đã có (Quốc tế/Trong DC chọn ở Bước 2). */
    private void putServiceInfo(JsonNode addr, Map<String, Object> p, String token) {
        Map<String, Object> si = new LinkedHashMap<>();
        String curPort = addr.path("portInterfaceCode").asText("");
        si.put("portInterfaceCode", curPort.isBlank() ? opt(p, "portInterfaceCode", "1711") : curPort);
        si.put("connectorStandardCode", opt(p, "connectorStandardCode", "6101"));
        si.put("cableRequestCode", opt(p, "cableRequestCode", "6001"));
        si.put("cableTypeRefId", Integer.parseInt(opt(p, "cableTypeRefId", "62")));
        if ("5902".equals(addr.path("deploymentAddressTypeCode").asText())) {
            si.put("cableTypeInternationalCode", intlCable(p, token));
        }
        mustOk(api.call("PUT", "surveys/" + addr.path("id").asInt() + "/service-info", token, si), "service-info");
    }

    /** Phiếu còn thiếu trường nào ở "Thông tin dịch vụ khảo sát" (Port/Yêu cầu cáp/Chuẩn đấu nối/Loại cáp). */
    private static boolean missingServiceInfo(JsonNode addr) {
        return addr.path("portInterfaceCode").asText("").isBlank()
            || addr.path("cableRequestCode").asText("").isBlank()
            || addr.path("connectorStandardCode").asText("").isBlank()
            || addr.path("cableTypeRefId").asInt(0) <= 0;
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
