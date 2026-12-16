package com.fpt.autodata.generator.impl.registration;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fpt.autodata.config.AutodataProperties;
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
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Step 1 of "Phê duyệt Hợp đồng/Phụ lục (HĐ/PL)" — the BMS-side approval of
 * a service's "registration" (đăng ký triển khai), done by the opportunity's
 * own BGĐ approver (same account as {@code usersCanApproval}).
 *
 * <p>Looks up the opportunity's service registrations (each service has its
 * own {@code registrationId}) and approves every one that isn't already
 * approved. See {@code memory/api-contracts.md} "Approve Hợp đồng/Phụ lục"
 * for how {@code approvalStatus: 1 = Approved} was confirmed (2 = chờ duyệt).
 * This is only step 1 — step 2 (CM) is a separate generator
 * ({@code registration.approve-cm}) because it needs a completely different
 * token from a different app.</p>
 */
@Component
public class ApproveRegistrationGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final int APPROVED = 1;
    private static final int PENDING = 2;

    private final AutodataProperties properties;

    public ApproveRegistrationGenerator(AutodataProperties properties) {
        this.properties = properties;
    }

    @Override public String type()        { return "registration.approve-bms"; }
    @Override public String displayName() { return "Duyệt HĐ/PL — bước 1 (BMS, role BGĐ)"; }
    @Override public String category()    { return "Opportunity"; }
    @Override public String description() {
        return "POST approval-opportunities/approve-registration cho từng service registration của cơ hội — bước 1/2 trước khi duyệt tiếp bên CM.";
    }
    @Override public String signature() {
        return "POST {api.baseUrl}/approval-opportunities/approve-registration";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("bearerToken").label("Bearer token (BGĐ)").required(),
                ParamSpec.text("baseUrl").label("API base URL")
                        .defaultValue(properties.getApi().getBaseUrl())
                        .hint("override only for a different environment"),
                ParamSpec.text("opportunityId").label("Mã cơ hội").required()
                        .placeholder("CH00084099"),
                ParamSpec.number("targetRegistrationId").label("Registration ID cần duyệt (0=duyệt tất cả)")
                        .defaultValue(0)
                        .hint("Khi cơ hội có nhiều dịch vụ, chỉ duyệt YCTHD của 1 dịch vụ đã tạo. Để 0 = duyệt mọi registration PENDING (backward compat)."),
                ParamSpec.text("reason").label("Ý kiến phê duyệt")
                        .defaultValue("Phe duyet tu dong qua tool"),
                // LL (user 2026-12-08): đi TỪNG HĐ — chỉ duyệt các registrationId này (cách nhau dấu phẩy).
                // Để trống = toàn bộ dịch vụ của cơ hội (hành vi cũ, iVoice/SM vẫn dùng).
                ParamSpec.text("registrationIds").label("Chỉ các registrationId")
                        .hint("tuỳ chọn, cách nhau dấu phẩy — trống = tất cả dịch vụ của cơ hội"),
                // true = bỏ qua YC đã BGĐ duyệt từ trước (chỉ lấy YC đang chờ duyệt).
                ParamSpec.text("onlyPending").label("Chỉ YC đang chờ duyệt (true/false)").defaultValue("false")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String bearerToken = Params.requireString(p, "bearerToken");
        String baseUrl = Params.optString(p, "baseUrl", properties.getApi().getBaseUrl()).replaceAll("/$", "");
        String opportunityId = Params.requireString(p, "opportunityId");
        int targetRegistrationId = (int) Params.optInt(p, "targetRegistrationId", 0);
        String reason = Params.optString(p, "reason", "Phe duyet tu dong qua tool");
        java.util.Set<Integer> onlyIds = new java.util.HashSet<>();
        for (String x : Params.optString(p, "registrationIds", "").split("[,\\s]+")) {
            if (!x.isBlank()) onlyIds.add(Integer.parseInt(x.trim()));
        }
        boolean onlyPending = Boolean.parseBoolean(Params.optString(p, "onlyPending", "false").trim());

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(properties.getApi().getTimeoutSeconds()))
                .build();

        JsonNode opportunity = get(client, baseUrl + "/opportunities/" + opportunityId, bearerToken, log);
        JsonNode services = opportunity.path("data").path("services");
        if (!services.isArray() || services.isEmpty()) {
            throw new GeneratorException("Opportunity " + opportunityId + " has no services/registrations to approve");
        }

        List<Map<String, Object>> results = new ArrayList<>();
        List<String> regCodes = new ArrayList<>();

        // Khi onlyIds chỉ định đúng registrationId vừa tạo YCHD, BMS cập nhật bgdApprovalStatus
        // bất đồng bộ → có thể vẫn null ngay sau khi tạo. Thử 2 lần, lần 2 chờ 3s nếu tất cả
        // target registration đều bị skip vì null (JS đã chờ 4s trước khi gọi, đây là safety net).
        boolean allNullSkipped = false;
        for (int pass = 1; pass <= 2; pass++) {
            if (pass == 2) {
                try { Thread.sleep(3000); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
                opportunity = get(client, baseUrl + "/opportunities/" + opportunityId, bearerToken, log);
                services = opportunity.path("data").path("services");
                trace(log, "Retry pass 2: re-fetch opportunity sau 3s vì bgdApprovalStatus còn null");
            }
            results.clear();
            allNullSkipped = false;
            int nullSkipCount = 0;
            for (JsonNode svc : services) {
                int registrationId = svc.path("registrationId").asInt(0);
                if (registrationId == 0) continue;
                if (targetRegistrationId > 0 && registrationId != targetRegistrationId) {
                    trace(log, "registrationId " + registrationId + " != target " + targetRegistrationId + " — bỏ qua");
                    continue;
                }
                if (!onlyIds.isEmpty() && !onlyIds.contains(registrationId)) continue;
                // bgdApprovalStatus null/missing = cơ hội mới chỉ CẤP registrationId cho service
                // nhưng CHƯA tạo YCHD (hay gặp ở cơ hội nhiều dịch vụ, chỉ tạo YCHD 1 cái).
                // KHÔNG được coi null = PENDING rồi gọi duyệt — bản ghi rỗng sẽ trả
                // "Bản ghi đăng ký không ở trạng thái chờ phê duyệt" (HTTP 400) và làm hỏng cả luồng.
                if (svc.path("bgdApprovalStatus").isMissingNode() || svc.path("bgdApprovalStatus").isNull()) {
                    trace(log, "registrationId " + registrationId + " bgdApprovalStatus null — bỏ qua" + (pass == 1 ? " (pass 1)" : ""));
                    nullSkipCount++;
                    continue;
                }
                int currentStatus = svc.path("bgdApprovalStatus").asInt(PENDING);
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("registrationId", registrationId);
                row.put("serviceTypeName", svc.path("serviceTypeName").asText(""));
                if (currentStatus == APPROVED && onlyPending) {
                    trace(log, "registrationId " + registrationId + " đã BGĐ duyệt từ trước — bỏ qua (onlyPending)");
                    continue;
                }
                if (currentStatus == APPROVED) {
                    trace(log, "registrationId " + registrationId + " already approved, skipping");
                    row.put("skipped", true);
                    row.put("status", "already approved");
                } else if (currentStatus == PENDING) {
                    try {
                        approveOne(client, baseUrl, bearerToken, registrationId, reason, log);
                        row.put("skipped", false);
                        row.put("status", "approved");
                    } catch (GeneratorException e) {
                        // Idempotent: nếu bản ghi vừa bị duyệt ở nơi khác (race) → coi như đã duyệt, không abort.
                        String msg = e.getMessage() != null ? e.getMessage() : "";
                        if (msg.contains("không ở trạng thái chờ phê duyệt")) {
                            trace(log, "registrationId " + registrationId + " không còn ở trạng thái chờ duyệt (đã duyệt?) — bỏ qua");
                            row.put("skipped", true);
                            row.put("status", "already approved (race)");
                        } else {
                            throw e;
                        }
                    }
                } else {
                    trace(log, "registrationId " + registrationId + " trạng thái bgd=" + currentStatus + " — bỏ qua");
                    continue;
                }
                results.add(row);
            }
            // Nếu pass 1 chỉ có null-skip (chưa có row nào) và onlyIds chỉ định rõ → retry pass 2.
            if (pass == 1 && results.isEmpty() && nullSkipCount > 0 && !onlyIds.isEmpty()) {
                allNullSkipped = true;
                continue;
            }
            break;
        }

        if (results.isEmpty()) {
            if (allNullSkipped)
                throw new GeneratorException("bgdApprovalStatus vẫn null sau 2 lần thử — BMS chưa xử lý xong YCHD vừa tạo");
            // Báo rõ trạng thái từng dịch vụ (bản cũ luôn ghi "none carry a registrationId" — sai khi cơ hội đã duyệt hết
            // và user bấm "Tiếp tục" (onlyPending), CH00087095 2026-12-11).
            List<String> st = new ArrayList<>();
            int withId = 0;
            for (JsonNode svc : services) {
                int rid = svc.path("registrationId").asInt(0);
                if (rid == 0) continue;
                withId++;
                JsonNode b = svc.path("bgdApprovalStatus");
                String s = b.isMissingNode() || b.isNull() ? "chưa gửi YC HĐ/PL"
                        : b.asInt() == APPROVED ? "BGĐ đã duyệt" : b.asInt() == PENDING ? "chờ BGĐ duyệt" : "bgd=" + b.asText();
                st.add(svc.path("serviceTypeName").asText(String.valueOf(rid)) + " (" + rid + "): " + s);
            }
            if (withId == 0)
                throw new GeneratorException("Cơ hội " + opportunityId + " chưa có dịch vụ nào có registrationId (chưa qua bước Yêu cầu tạo HĐ)");
            throw new GeneratorException("Không có YC HĐ/PL nào " + (onlyPending ? "đang chờ BGĐ duyệt" : "cần duyệt")
                    + (onlyIds.isEmpty() ? "" : " trong " + onlyIds) + " — " + String.join("; ", st));
        }

        // Look up the CM-side refCode (regCode, e.g. "CMR2614586") for each
        // just-touched registration so the frontend can chain straight into
        // registration.approve-cm without a second round-trip.
        for (Map<String, Object> row : results) {
            String regCode = lookupRegCode(client, baseUrl, bearerToken, opportunityId, (Integer) row.get("registrationId"), log);
            row.put("regCode", regCode);
            if (regCode != null) regCodes.add(regCode);
        }

        // Dịch vụ đã có registrationId nhưng CHƯA gửi YC HĐ/PL (bgd null) — để UI "Tiếp tục" báo bước còn thiếu.
        List<Map<String, Object>> notSent = new ArrayList<>();
        for (JsonNode svc : services) {
            int rid = svc.path("registrationId").asInt(0);
            JsonNode b = svc.path("bgdApprovalStatus");
            if (rid == 0 || !(b.isMissingNode() || b.isNull())) continue;
            if (!onlyIds.isEmpty() && !onlyIds.contains(rid)) continue;
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("registrationId", rid);
            m.put("serviceTypeName", svc.path("serviceTypeName").asText(""));
            notSent.add(m);
        }
        return result()
                .put("opportunityId", opportunityId)
                .put("registrations", results)
                .put("notSent", notSent)
                .put("regCodes", regCodes)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private void approveOne(HttpClient client, String baseUrl, String bearerToken, int registrationId, String reason, List<String> log) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("registrationId", registrationId);
        payload.put("approvalStatus", APPROVED);
        payload.put("reason", reason);

        String url = baseUrl + "/approval-opportunities/approve-registration";
        trace(log, "POST " + url + " registrationId=" + registrationId);
        JsonNode response = post(client, url, bearerToken, toJson(payload), log);
        if (response != null && response.path("success").isBoolean() && !response.path("success").asBoolean()) {
            throw new GeneratorException("BMS API returned success=false approving registrationId " + registrationId + ": " + response);
        }
    }

    // Keyword search only matches opportunityId/customer/sale fields — NOT the
    // bare numeric registrationId (confirmed empirically 2026-08-27: searching
    // by registrationId alone returned zero rows even for a just-approved
    // record). Search by opportunityId and disambiguate by registrationId in
    // case the opportunity has more than one service/registration.
    // Retry up to 4 times with 2 s delay — CMR code may not be available
    // immediately after BGĐ approval (race with BMS backend propagation).
    private String lookupRegCode(HttpClient client, String baseUrl, String bearerToken, String opportunityId, int registrationId, List<String> log) {
        int maxAttempts = 4;
        for (int attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                if (attempt > 1) {
                    trace(log, "regCode chưa có, chờ 2s rồi thử lại (lần " + attempt + "/" + maxAttempts + ")…");
                    Thread.sleep(2000);
                }
                String url = baseUrl + "/approval-opportunities/registration-opportunity";
                Map<String, Object> payload = new LinkedHashMap<>();
                payload.put("keyword", opportunityId);
                payload.put("approvalStatus", APPROVED);
                payload.put("pageIndex", 1);
                payload.put("pageSize", 20);
                JsonNode response = post(client, url, bearerToken, toJson(payload), log);
                JsonNode rows = response != null ? response.path("data").path("data") : null;
                if (rows != null && rows.isArray()) {
                    for (JsonNode row : rows) {
                        if (row.path("registrationId").asInt(-1) == registrationId) {
                            String ref = row.path("refCode").asText(null);
                            if (ref != null) return ref;
                        }
                    }
                }
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                break;
            } catch (RuntimeException e) {
                trace(log, "regCode lookup lỗi (attempt " + attempt + "): " + e.getMessage());
            }
        }
        return null;
    }

    private JsonNode get(HttpClient client, String url, String bearerToken, List<String> log) {
        trace(log, "GET " + url);
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(properties.getApi().getTimeoutSeconds()))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + bearerToken)
                .GET()
                .build();
        return send(client, request, log);
    }

    private JsonNode post(HttpClient client, String url, String bearerToken, String body, List<String> log) {
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(properties.getApi().getTimeoutSeconds()))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + bearerToken)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        return send(client, request, log);
    }

    private JsonNode send(HttpClient client, HttpRequest request, List<String> log) {
        HttpResponse<String> response;
        try {
            response = client.send(request, HttpResponse.BodyHandlers.ofString());
        } catch (Exception e) {
            trace(log, "network error: " + e.getMessage());
            throw new GeneratorException("Could not reach " + request.uri(), HttpStatus.BAD_GATEWAY, e);
        }
        trace(log, "-> HTTP " + response.statusCode());
        JsonNode body = parseQuietly(response.body());
        if (response.statusCode() / 100 != 2) {
            trace(log, "response: " + response.body());
            HttpStatus status = HttpStatus.resolve(response.statusCode());
            throw new GeneratorException(
                    "BMS API rejected the request (HTTP " + response.statusCode() + "): " + response.body(),
                    status != null ? status : HttpStatus.BAD_GATEWAY, null);
        }
        return body;
    }

    private String toJson(Object payload) {
        try {
            return MAPPER.writeValueAsString(payload);
        } catch (Exception e) {
            throw new GeneratorException("Failed to serialize payload", e);
        }
    }

    private JsonNode parseQuietly(String json) {
        if (json == null || json.isBlank()) return null;
        try {
            return MAPPER.readTree(json);
        } catch (Exception e) {
            return null;
        }
    }

    private GenerationResult.Builder result() {
        return GenerationResult.builder(type());
    }

    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
