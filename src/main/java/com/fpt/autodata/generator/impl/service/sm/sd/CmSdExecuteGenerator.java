package com.fpt.autodata.generator.impl.service.sm.sd;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * CM thực hiện cho các dịch vụ SM (SD) — new-CM API (/api/cm/registrations/*).
 *
 * <p>Dùng cho tất cả SM SD services (HI GIO CLOUD, Azure, Office365, SDWan, …)
 * sau khi BGĐ duyệt ở BMS. Giải quyết tình trạng BMS kẹt "Chờ DEM duyệt" vì
 * old-CM ({@code gwcm/contract/api/v1/CreateContractCM}) không sync về BMS.</p>
 *
 * <p>Flow (tương tự voice1800.cm-execute, confirmed 2026-12-03):
 * <ol>
 *   <li>GET /api/cm/registrations/detail?requestCode={regCode} → crTransactionId</li>
 *   <li>POST /api/cm/registrations/create-contract → finalize HĐ, BMS nhận "DEM phê duyệt"</li>
 *   <li>GET /api/cm/registrations/check-registration?transactionId=...&newStatus=4</li>
 *   <li>PUT /api/cm/registrations/update-status → status=4 "Hoàn thành"</li>
 * </ol>
 * cmToken: lấy qua {@code auth.get-new-cm-token} (POST /api/cm/auth/sso, CAS ticket
 * service=https://ftms-stag.fpt.net/new-cm). KHÁC token old-CM.</p>
 */
@Component
public class CmSdExecuteGenerator implements Generator {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String NEW_CM_BASE = "https://ftisapi-stag.fpt.net/api/cm";
    private static final int STATUS_HOAN_THANH = 4;
    private static final int TIMEOUT_SECONDS = 20;

    @Override public String type()        { return "sm.sd.cm-execute"; }
    @Override public String displayName() { return "CM thực hiện YCTHD SM — new-CM v3"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "Lookup CMR → CreateContract → UpdateStatus=4 trên new-CM API (/api/cm/registrations/*). "
             + "Dùng cho tất cả SM SD services. Giải quyết BMS kẹt 'Chờ DEM duyệt'.";
    }
    @Override public String signature() {
        return "GET /api/cm/registrations/detail, POST /api/cm/registrations/create-contract, PUT /api/cm/registrations/update-status";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("cmToken").label("CM Bearer token (new-CM)").required()
                        .hint("lấy qua generator auth.get-new-cm-token (POST /api/cm/auth/sso, service=new-cm)"),
                ParamSpec.text("cmBaseUrl").label("New-CM API base URL").defaultValue(NEW_CM_BASE),
                ParamSpec.text("regCode").label("Mã đăng ký CM (regCode)").required()
                        .placeholder("CMR2615924")
                        .hint("lấy từ BMS tab Tạo hợp đồng → cột Mã yêu cầu"),
                ParamSpec.text("noteOfApprover").label("Ghi chú của CM")
                        .defaultValue("Tao HD tu dong qua tool"),
                ParamSpec.number("paymentTerm").label("Kỳ thanh toán (tháng)")
                        .hint("Không bắt buộc — ví dụ: 1, 3, 6, 12. Để trống thì không gửi"),
                ParamSpec.number("limitCreditDay").label("Hạn mức công nợ (ngày)").defaultValue(30),
                ParamSpec.number("isReconciliation").label("Điều khoản đối soát (0=Không, 1=Có)").defaultValue(0),
                ParamSpec.text("cusAcceptanceDate").label("Ngày KH nghiệm thu")
                        .hint("Mặc định = hôm nay. Format: yyyy-MM-dd'T'HH:mm:ss")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String cmToken        = Params.requireString(p, "cmToken");
        String baseUrl        = Params.optString(p, "cmBaseUrl", NEW_CM_BASE).replaceAll("/$", "");
        String regCode        = Params.requireString(p, "regCode");
        String noteOfApprover = Params.optString(p, "noteOfApprover", "Tao HD tu dong qua tool");
        int    paymentTerm    = (int) Params.optInt(p, "paymentTerm", 0);
        int    limitCreditDay = (int) Params.optInt(p, "limitCreditDay", 30);
        int    isReconciliation = (int) Params.optInt(p, "isReconciliation", 0);
        String cusAcceptanceDate = Params.optString(p, "cusAcceptanceDate",
                LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss")));

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();

        // Step 1: lookup registration detail — retry vì new-CM có thể chưa sync từ BMS
        String detailUrl = baseUrl + "/registrations/detail?requestCode=" + regCode;
        JsonNode reg = null;
        int MAX_RETRY = 6;
        for (int attempt = 1; attempt <= MAX_RETRY; attempt++) {
            if (attempt > 1) {
                trace(log, "new-CM chưa có " + regCode + ", chờ 5s thử lại (" + attempt + "/" + MAX_RETRY + ")…");
                try { Thread.sleep(5000); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
            }
            trace(log, "GET " + detailUrl + " (attempt " + attempt + ")");
            try {
                JsonNode resp = getJson(detailUrl, cmToken, log);
                reg = resp != null ? resp.path("data").path("registration") : null;
                if (reg != null && !reg.isMissingNode() && !reg.path("crTransactionId").asText("").isBlank()) break;
                reg = null;
            } catch (GeneratorException e) {
                String msg = e.getMessage() != null ? e.getMessage() : "";
                if (msg.contains("HTTP 404") || msg.contains("NotFound") || msg.contains("Không tìm thấy")) {
                    trace(log, "404 từ new-CM (attempt " + attempt + ") — thử lại…"); reg = null;
                } else { throw e; }
            }
        }
        if (reg == null) throw new GeneratorException("Không tìm thấy " + regCode + " trong new-CM sau " + MAX_RETRY + " lần thử");

        int    currentStatus  = reg.path("status").asInt(-1);
        String crTransactionId = reg.path("crTransactionId").asText(null);
        String transactionId   = reg.path("transactionId").asText(null);
        String contractNo      = reg.path("contractNo").asText(null);
        int    isContractTemp  = reg.path("isContractTemp").asInt(0);
        String subContractNo   = reg.path("cmrSubContractNo").asText(null);
        boolean contractFinalized = isContractTemp == 2 && subContractNo != null && !subContractNo.isBlank();

        if (crTransactionId == null || crTransactionId.isBlank())
            throw new GeneratorException(regCode + " chưa có crTransactionId — BGĐ BMS đã duyệt chưa?");

        trace(log, "regCode=" + regCode + " crTransactionId=" + crTransactionId
                + " status=" + currentStatus + " isContractTemp=" + isContractTemp + " subContractNo=" + subContractNo);

        // Skip chỉ khi đã finalize hoàn toàn (status=4 + HĐ thật + có phụ lục)
        if (currentStatus == STATUS_HOAN_THANH && contractFinalized) {
            trace(log, "status=4 + HĐ finalized (phụ lục=" + subContractNo + ") — đã xong");
            return result().put("regCode", regCode).put("skipped", true)
                    .put("contractNo", contractNo).put("subContractNo", subContractNo)
                    .log(log).durationMs(System.currentTimeMillis() - t0).build();
        }

        // Step 2: create-contract — ĐÂY là bước sync "Chờ DEM duyệt" → "DEM phê duyệt" về BMS
        if (!contractFinalized) {
            Map<String, Object> createBody = new LinkedHashMap<>();
            createBody.put("cmrTransactionId", crTransactionId);
            createBody.put("noteOfApprover", noteOfApprover);
            if (paymentTerm > 0) createBody.put("paymentTerm", paymentTerm);
            createBody.put("limitCreditDay", limitCreditDay);
            createBody.put("isReconciliation", isReconciliation);
            createBody.put("cusAcceptanceDate", cusAcceptanceDate);
            String createUrl = baseUrl + "/registrations/create-contract";
            trace(log, "POST " + createUrl + " cmrTransactionId=" + crTransactionId
                    + " limitCreditDay=" + limitCreditDay + " isContractTemp=" + isContractTemp);
            curlJson("POST", createUrl, cmToken, toJson(createBody), log);
        } else {
            trace(log, "HĐ đã finalize, bỏ qua create-contract");
        }

        // Step 3: check-registration pre-check
        if (!contractFinalized && transactionId != null && !transactionId.isBlank()) {
            String checkUrl = baseUrl + "/registrations/check-registration?transactionId=" + transactionId + "&newStatus=" + STATUS_HOAN_THANH;
            trace(log, "GET " + checkUrl);
            try {
                JsonNode checkResp = getJson(checkUrl, cmToken, log);
                if (checkResp != null && checkResp.path("data").path("isError").asBoolean(false))
                    throw new GeneratorException("check-registration lỗi: " + checkResp.path("data").path("message").asText());
            } catch (GeneratorException e) {
                String msg = e.getMessage() != null ? e.getMessage() : "";
                if (msg.contains("HTTP 404") || msg.contains("NotFound") || msg.contains("Không tìm thấy"))
                    trace(log, "check-registration 404 — bỏ qua");
                else throw e;
            }
        }

        // Step 4: update-status = 4 (Hoàn thành)
        Map<String, Object> updateBody = new LinkedHashMap<>();
        updateBody.put("status", STATUS_HOAN_THANH);
        updateBody.put("cmrTransactionId", crTransactionId);
        updateBody.put("statusName", "Hoàn thành");
        String updateUrl = baseUrl + "/registrations/update-status";
        trace(log, "PUT " + updateUrl + " status=4");
        curlJson("PUT", updateUrl, cmToken, toJson(updateBody), log);

        // Final: reload
        JsonNode finalResp = getJson(detailUrl, cmToken, log);
        JsonNode finalReg  = finalResp != null ? finalResp.path("data").path("registration") : null;

        return result().put("regCode", regCode).put("skipped", false)
                .put("contractNo", finalReg != null ? finalReg.path("contractNo").asText(null) : contractNo)
                .put("subContractNo", finalReg != null ? finalReg.path("cmrSubContractNo").asText(null) : subContractNo)
                .put("status", STATUS_HOAN_THANH).put("statusName", "Hoàn thành")
                .log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    // curl --noproxy: Java HttpClient bị proxy chặn với ftisapi-stag (xem Cm1800ExecuteGenerator)
    private JsonNode getJson(String url, String token, List<String> log) {
        try {
            ProcessBuilder pb = new ProcessBuilder("curl", "-s", "-m", String.valueOf(TIMEOUT_SECONDS),
                    "--noproxy", "*",
                    "-H", "Accept: application/json, text/plain, */*",
                    "-H", "Authorization: Bearer " + token, url);
            pb.redirectErrorStream(false);
            Process proc = pb.start();
            String body = new String(proc.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
            proc.waitFor();
            JsonNode parsed = parseQuietly(body);
            if (parsed == null) throw new GeneratorException("new-CM GET response không parse được: " + body.substring(0, Math.min(200, body.length())));
            String status = parsed.path("status").asText("NOTOK");
            if (!"OK".equalsIgnoreCase(status)) {
                String errMsg = parsed.path("error").path("message").asText(parsed.toString());
                trace(log, "response: " + body);
                throw new GeneratorException("new-CM GET error: " + errMsg, HttpStatus.NOT_FOUND, null);
            }
            return parsed;
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("Không gọi được new-CM GET: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e); }
    }

    private JsonNode curlJson(String method, String url, String token, String body, List<String> log) {
        try {
            ProcessBuilder pb = new ProcessBuilder("curl", "-s", "-m", String.valueOf(TIMEOUT_SECONDS),
                    "--noproxy", "*", "-X", method,
                    "-H", "Accept: application/json, text/plain, */*",
                    "-H", "Authorization: Bearer " + token,
                    "-H", "Content-Type: application/json",
                    "-d", body, url);
            pb.redirectErrorStream(false);
            Process proc = pb.start();
            String respBody = new String(proc.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
            proc.waitFor();
            trace(log, "-> curl " + method + " body_start=" + respBody.substring(0, Math.min(100, respBody.length())));
            JsonNode parsed = parseQuietly(respBody);
            if (parsed == null) throw new GeneratorException("new-CM " + method + " response không parse được: " + respBody.substring(0, Math.min(200, respBody.length())));
            String status = parsed.path("status").asText("NOTOK");
            if (!"OK".equalsIgnoreCase(status)) {
                String errMsg = parsed.path("error").path("message").asText(parsed.toString());
                trace(log, "response: " + respBody);
                throw new GeneratorException("new-CM " + method + " error: " + errMsg, HttpStatus.BAD_GATEWAY, null);
            }
            return parsed;
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("Không gọi được new-CM " + method + ": " + e.getMessage(), HttpStatus.BAD_GATEWAY, e); }
    }

    private String toJson(Object o) {
        try { return MAPPER.writeValueAsString(o); }
        catch (Exception e) { throw new GeneratorException("Serialize JSON lỗi", e); }
    }
    private JsonNode parseQuietly(String json) {
        if (json == null || json.isBlank()) return null;
        try { return MAPPER.readTree(json); } catch (Exception e) { return null; }
    }
    private GenerationResult.Builder result() { return GenerationResult.builder(type()); }
    private void trace(List<String> log, String line) {
        log.add("[" + LocalDateTime.now().format(TS) + "] " + line);
    }
}
