package com.fpt.autodata.generator.impl.service.ivoice.dienthoaicodinh;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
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
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Hoàn tất triển khai số cố định IVOICE (đổi trạng thái Chưa thi công → Thành công).
 *
 * Flow captured live 2026-12-10 (DuyVM4 on RegId=464252):
 *   1. GET /ivoice/api/deploy/get-access-detail → deployId, regDetailId, connection config
 *   2. PUT /ivoice/api/deploy/send-config-data  → push connection details (IP, port, codec…)
 *   3. PUT /ivoice/api/deploy/config             → {DeployID, DeployType:1}  (1=Thành công)
 *   4. PUT /ivoice/api/deploy/ivoice-config-by-service → finalize; returns jobId
 *      ⚠ job chạy async — nếu "Cấu hình thất bại" xem Lịch sử cấu hình để kiểm tra.
 */
@Component
public class SmIvoiceCompleteDeployGenerator implements Generator {

    private static final String SM_BASE = "https://ftisapi-stag.fpt.net/sm/v2";
    private static final String IVOICE_DEPLOY = SM_BASE + "/ivoice/api/deploy";
    private static final int    TIMEOUT  = 20;
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final DateTimeFormatter DT = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss");

    @Override public String type()        { return "ivoice.deploy.complete"; }
    @Override public String displayName() { return "Hoàn tất triển khai số cố định (IVOICE)"; }
    @Override public String category()    { return "IVOICE"; }
    @Override public String description() {
        return "GET get-access-detail → PUT send-config-data → PUT config (DeployType=1) " +
               "→ PUT ivoice-config-by-service. Hoàn tất phiếu triển khai số cố định IVOICE.";
    }
    @Override public String signature() {
        return "PUT /sm/v2/ivoice/api/deploy/config, PUT /sm/v2/ivoice/api/deploy/ivoice-config-by-service";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua auth.get-sm-token-api"),
                ParamSpec.number("regId").label("Registration ID (RegId)").required()
                        .hint("lấy từ danh sách tồn triển khai (ivoice.deploy.list-backlog)"),
                ParamSpec.number("registrationType").label("Registration Type").defaultValue(1)
                        .hint("1 = Triển khai mới"),
                ParamSpec.number("serviceId").label("ServiceID IVOICE").defaultValue(2411)
                        .hint("2411 = Điện thoại cố định — dùng mặc định nếu không biết"),
                ParamSpec.text("deployUser").label("Người thực hiện (username)").defaultValue("DuyVM4")
                        .hint("tên đăng nhập của người thực hiện triển khai"),
                ParamSpec.number("deployType").label("Kết quả (1=Thành công, 2=Thất bại)").defaultValue(1)
                        .hint("1=Thành công: full flow send-config+config+ivoice-config; 2=Thất bại: chỉ gọi config với DeployType=2")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken          = Params.requireString(p, "smToken");
        long   regId            = Params.optInt(p, "regId", 0);
        if (regId == 0) throw new GeneratorException("regId là bắt buộc");
        int    registrationType = (int) Params.optInt(p, "registrationType", 1);
        int    serviceId        = (int) Params.optInt(p, "serviceId", 2411);
        String deployUser       = Params.optString(p, "deployUser", "DuyVM4");
        int    deployType       = (int) Params.optInt(p, "deployType", 1); // 1=Thành công, 2=Thất bại

        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT)).build();

        // ── Step 1: GET get-access-detail ────────────────────────────────────
        String detailUrl = IVOICE_DEPLOY + "/get-access-detail"
                + "?RegId=" + regId + "&RegistrationType=" + registrationType;
        trace(log, "GET " + detailUrl);
        JsonNode detail = get(client, smToken, detailUrl, log).path("data");

        long   deployId   = detail.path("deployId").asLong(0);
        long   regDetailId = detail.path("regDetailId").asLong(regId);
        int    autoCall   = detail.path("autoCall").asInt(0);
        String contract   = detail.path("contract").asText("");
        String fullName   = detail.path("fullName").asText("");
        String phoneNumber = detail.path("phoneNumber").asText("");
        String now         = LocalDateTime.now().format(DT);

        if (deployId == 0) throw new GeneratorException("Không lấy được deployId từ get-access-detail (regId=" + regId + ")");
        trace(log, "deployId=" + deployId + " contract=" + contract + " phone=" + phoneNumber);

        // ── Thất bại path: chỉ gọi config với DeployType=2 ──────────────────
        if (deployType == 2) {
            String failBody = "{\"DeployID\":" + deployId + ",\"DeployType\":2}";
            trace(log, "PUT config DeployType=2 (Thất bại)");
            JsonNode failResp = put(client, smToken, IVOICE_DEPLOY + "/config", failBody, log);
            boolean failOk = failResp.path("success").asBoolean(false);
            return GenerationResult.builder(type())
                    .put("regId", regId).put("deployId", deployId)
                    .put("phoneNumber", phoneNumber).put("contract", contract)
                    .put("deployType", "Thất bại").put("success", failOk)
                    .log(log).durationMs(System.currentTimeMillis() - t0).build();
        }

        // ── Step 2: PUT send-config-data ─────────────────────────────────────
        // Dùng lại dữ liệu từ detail — chỉ điền giá trị mặc định cho field trống.
        ObjectNode cfg = MAPPER.createObjectNode();
        cfg.put("DeployID",         deployId);
        cfg.put("Contract",         contract);
        cfg.put("FullName",         fullName);
        cfg.put("UserName",         deployUser);
        cfg.put("VoiceDeployType",  detail.path("voiceDeployType").asInt(1));
        cfg.put("VoiceCodec",       detail.path("voiceCodec").asInt(0));
        cfg.put("VoiceTypeSystem",  detail.path("voiceTypeSystem").asInt(0));
        cfg.put("VoiceFirstEndEq",  detail.path("voiceFirstEndEq").asInt(0));
        cfg.put("VoiceConnectLayout", detail.path("voiceConnectLayout").asInt(0));
        cfg.put("VoiceDirectionOpen", detail.path("voiceDirectionOpen").asText("1"));
        cfg.put("ForwardType",      detail.path("forwardType").asText("0"));
        cfg.put("IntermediateNumber", detail.path("intermediateNumber").asInt(0));
        cfg.put("DestinationNumber",  detail.path("destinationNumber").asInt(0));
        cfg.put("DelayTime",        detail.path("delayTime").asInt(0));
        cfg.put("MaxCall",          detail.path("maxCall").asInt(0));
        cfg.put("InternationalCall", detail.path("internationalCall").asText("No"));
        cfg.put("AllowHighCost",    detail.path("allowHighCost").asText("No"));
        cfg.put("IVR1900",          detail.path("ivr1900").asText("No"));
        cfg.put("IVRDebtReminder",  detail.path("ivrDebtReminder").asText("No"));
        cfg.put("MaxValue",         detail.path("maxValue").asLong(2000000));
        cfg.put("AutoCall",         autoCall);
        cfg.put("CusDate",          detail.path("cusDate").asText(now));
        cfg.put("DeployDate",       detail.path("deployDate").asText(now));
        cfg.put("VoiceLineType",    detail.path("voiceLineType").asInt(2));
        cfg.put("VoiceIpConnect",   detail.path("voiceIpConnect").asText(""));
        cfg.put("PortMain",         detail.path("portMain").asText("5060"));
        cfg.put("IPBK1Type",        detail.path("ipBk1Type").asInt(0));
        cfg.put("IPBK2Type",        detail.path("ipBk2Type").asInt(0));
        cfg.put("PackageProfile",   detail.path("packageProfile").asInt(1));
        cfg.put("IPMediaType",      detail.path("ipMediaType").asInt(0));
        cfg.put("Prefix",           detail.path("prefix").asText("Yes"));
        cfg.put("IsError",          false);

        trace(log, "PUT send-config-data deployId=" + deployId);
        String cfgBody;
        try { cfgBody = MAPPER.writeValueAsString(cfg); }
        catch (Exception e) { throw new GeneratorException("Serialize send-config-data lỗi: " + e.getMessage(), e); }
        put(client, smToken, IVOICE_DEPLOY + "/send-config-data", cfgBody, log);

        // ── Step 3: PUT config (DeployType=1 = Thành công) ───────────────────
        String configBody = "{\"DeployID\":" + deployId + ",\"DeployType\":1}";
        trace(log, "PUT config DeployType=1");
        put(client, smToken, IVOICE_DEPLOY + "/config", configBody, log);

        // ── Step 4: PUT ivoice-config-by-service (finalizes deployment) ──────
        String finalBody = String.format(
                "{\"DeployID\":%d,\"RegDetailId\":%d,\"ServiceID\":%d,\"AutoCall\":%d," +
                "\"CreateUser\":\"%s\",\"UpdateUser\":\"%s\"}",
                deployId, regDetailId, serviceId, autoCall, deployUser, deployUser);
        trace(log, "PUT ivoice-config-by-service regDetailId=" + regDetailId + " serviceId=" + serviceId);
        JsonNode finalResp = put(client, smToken, IVOICE_DEPLOY + "/ivoice-config-by-service", finalBody, log);

        boolean ok     = finalResp.path("success").asBoolean(false);
        long    jobId  = finalResp.path("data").asLong(0);
        String  msg    = finalResp.path("message").asText("");
        trace(log, "result: success=" + ok + " jobId=" + jobId + " msg=" + msg);

        // Deployment marked done nhưng config job chạy async → có thể fail ở background.
        // UI cần hiển thị warning nếu Tình trạng cấu hình = "Cấu hình thất bại".
        boolean configMayFail = !ok || msg.toLowerCase().contains("lỗi") || msg.toLowerCase().contains("fail");

        return GenerationResult.builder(type())
                .put("regId", regId)
                .put("deployId", deployId)
                .put("phoneNumber", phoneNumber)
                .put("contract", contract)
                .put("jobId", jobId)
                .put("success", ok)
                .put("configMayFail", configMayFail)
                .put("warning", configMayFail
                        ? "Vui lòng vào menu Lịch sử cấu hình để kiểm tra lại job " + jobId
                        : null)
                .log(log)
                .durationMs(System.currentTimeMillis() - t0)
                .build();
    }

    private JsonNode get(HttpClient c, String token, String url, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT))
                .header("Accept", "application/json, text/plain, */*")
                .header("Accept-Language", "vi")
                .header("Authorization", "Bearer " + token)
                .header("x-skip-toast", "true")
                .GET().build();
        try {
            HttpResponse<String> r = c.send(req, HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() / 100 != 2)
                throw new GeneratorException("GET " + url + " HTTP " + r.statusCode(), HttpStatus.BAD_GATEWAY, null);
            JsonNode root = MAPPER.readTree(r.body());
            trace(log, "-> " + r.statusCode() + " success=" + root.path("success").asBoolean());
            return root;
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("GET lỗi: " + e.getMessage(), e); }
    }

    private JsonNode put(HttpClient c, String token, String url, String body, List<String> log) {
        HttpRequest req = HttpRequest.newBuilder().uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT))
                .header("Accept", "application/json, text/plain, */*")
                .header("Accept-Language", "vi")
                .header("Authorization", "Bearer " + token)
                .header("Content-Type", "application/json")
                .header("Origin", "https://ftms-stag.fpt.net")
                .header("Referer", "https://ftms-stag.fpt.net/")
                .header("x-skip-toast", "true")
                .PUT(HttpRequest.BodyPublishers.ofString(body)).build();
        try {
            HttpResponse<String> r = c.send(req, HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() / 100 != 2)
                throw new GeneratorException("PUT " + url + " HTTP " + r.statusCode() + ": " + r.body().substring(0, Math.min(300, r.body().length())), HttpStatus.BAD_GATEWAY, null);
            JsonNode root = MAPPER.readTree(r.body());
            trace(log, "-> " + r.statusCode() + " success=" + root.path("success").asBoolean());
            return root;
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("PUT lỗi: " + e.getMessage(), e); }
    }

    private void trace(List<String> log, String msg) { log.add(msg); }
}
