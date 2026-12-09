package com.fpt.autodata.generator.impl.service.idc;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Màn "Triển khai" của IDC ({@code ftms-stag.fpt.net/idc/V3/Deployment/Detail}) — tài khoản kỹ thuật điền thông tin thiết bị
 * + vị trí đặt rồi bấm "Gửi qua FTEL-IDC". Đúng 2 lời gọi của component {@code deployment-details-colocation}
 * (đã chạy thật 2026-12-09, phiếu 30407 → status NOC "Đang triển khai"):
 * <ol>
 *   <li>{@code PUT api/devices} {deviceInfo, nocStartInfo, registeredDevices} — cập nhật thiết bị + vị trí (Location/DC/Room/Zone/Rack/Front|Rear/U).</li>
 *   <li>{@code PUT api/devices/sento-ftelidc} {deviceId, nocDeviceTypeId, nocDeviceTemplateId, …Name} (khi {@code sendToFtel=true}).</li>
 * </ol>
 * Server KHÔNG kiểm tra vị trí U đã bookrack — UI phải tự loại (booking-racks/booking-rack-by-rackid/{rackId}).
 */
@Component
public class IdcDeployDeviceGenerator implements Generator {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Override public String type()        { return "idc.deploy-device"; }
    @Override public String displayName() { return "IDC · Triển khai thiết bị (cập nhật + gửi FTEL-IDC)"; }
    @Override public String category()    { return "IDC"; }
    @Override public String description() {
        return "PUT api/devices (thiết bị + vị trí đặt) rồi PUT api/devices/sento-ftelidc — như màn Triển khai của tool IDC.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("idcToken").label("IDC token (tài khoản kỹ thuật)").required(),
            ParamSpec.number("deviceId").label("Device ID").required(),
            ParamSpec.text("deviceInfoJson").label("deviceInfo (JSON)").required(),
            ParamSpec.text("nocStartInfoJson").label("nocStartInfo (JSON)").required(),
            ParamSpec.text("registeredDevicesJson").label("registeredDevices (JSON array)").required(),
            ParamSpec.number("nocDeviceTypeId").label("Device type id").required(),
            ParamSpec.text("nocDeviceTypeName").label("Device type name"),
            ParamSpec.number("nocDeviceTemplateId").label("Device template id").required(),
            ParamSpec.text("nocDeviceTemplateName").label("Device template name"),
            ParamSpec.bool("sendToFtel").label("Gửi qua FTEL-IDC sau khi cập nhật").defaultValue(true)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        String token = Params.requireString(p, "idcToken");
        int deviceId = Params.optInt(p, "deviceId", 0);
        if (deviceId == 0) throw new GeneratorException("deviceId là bắt buộc");
        boolean send = !"false".equalsIgnoreCase(String.valueOf(p.getOrDefault("sendToFtel", true)));
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(20)).build();

        ObjectNode upd = MAPPER.createObjectNode();
        upd.set("deviceInfo", json(p, "deviceInfoJson"));
        upd.set("nocStartInfo", json(p, "nocStartInfoJson"));
        upd.set("registeredDevices", json(p, "registeredDevicesJson"));
        ((ObjectNode) upd.get("deviceInfo")).put("id", deviceId);
        put(client, "api/devices", upd.toString(), token, log);

        if (send) {
            ObjectNode s = MAPPER.createObjectNode();
            s.put("deviceId", deviceId);
            s.put("nocDeviceTypeId", Params.optInt(p, "nocDeviceTypeId", 0));
            s.put("nocDeviceTemplateId", Params.optInt(p, "nocDeviceTemplateId", 0));
            s.put("nocDeviceTemplateName", Params.optString(p, "nocDeviceTemplateName", ""));
            s.put("nocDeviceTypeName", Params.optString(p, "nocDeviceTypeName", ""));
            put(client, "api/devices/sento-ftelidc", s.toString(), token, log);
        }
        return GenerationResult.builder(type()).put("deviceId", deviceId).put("sentToFtel", send)
            .log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    private static JsonNode json(Map<String, Object> p, String key) {
        try { return MAPPER.readTree(Params.requireString(p, key)); }
        catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException(key + " không phải JSON hợp lệ: " + e.getMessage()); }
    }

    private void put(HttpClient c, String path, String body, String token, List<String> log) {
        String url = IdcApiGetGenerator.IDC_BASE + "/" + path;
        log.add("PUT " + url);
        try {
            HttpResponse<String> r = c.send(HttpRequest.newBuilder().uri(URI.create(url)).timeout(Duration.ofSeconds(60))
                .header("Accept", "application/json").header("Content-Type", "application/json")
                .header("Authorization", "Bearer " + token).PUT(HttpRequest.BodyPublishers.ofString(body)).build(),
                HttpResponse.BodyHandlers.ofString());
            log.add("-> HTTP " + r.statusCode());
            if (r.statusCode() / 100 != 2) throw new GeneratorException("PUT " + path + " → HTTP " + r.statusCode() + ": " + r.body());
            JsonNode n = r.body() == null || r.body().isBlank() ? null : MAPPER.readTree(r.body());
            if (n != null && "NOTOK".equalsIgnoreCase(n.path("status").asText())) {
                throw new GeneratorException("IDC lỗi: " + n.path("error").path("message").asText(r.body()));
            }
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("Không gọi được " + url + ": " + e.getMessage()); }
    }
}
