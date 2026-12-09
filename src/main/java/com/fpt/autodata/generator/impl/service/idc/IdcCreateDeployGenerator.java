package com.fpt.autodata.generator.impl.service.idc;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.fpt.autodata.config.AutodataProperties;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.URLDecoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * "Thêm chi tiết" của dịch vụ Trung tâm dữ liệu (nhóm 8000) trên màn tạo YCHD BMS — thực chất mở tool IDC
 * {@code ftms-stag.fpt.net/idc/V3/BMS/Add?ServiceType=&Type=TK&key=...} ("Tạo yêu cầu triển khai"), sau đó tool IDC
 * ghi chi tiết triển khai vào registration (listDeployAddress). Generator này làm đúng các lời gọi của trang đó:
 * <ol>
 *   <li>BMS {@code GET registration/integrated-service-deploy-link} → lấy {@code key} (mã shortlink) trong {@code urlCreateRegist}.</li>
 *   <li>IDC {@code GET api/shortlink/checkcode?code=&type=TK} → shortLink; {@code GET api/bms/get-deploy-info} → thông tin KH/sale.</li>
 *   <li>IDC {@code GET api/master-data/noc/locations|data-centers} → tên Location/Data Center.</li>
 *   <li>IDC {@code POST api/bms/create-deploy} {createInput, device, nocStart, nocEnd, shortLink, registeredDevices}.</li>
 * </ol>
 * Form Colocation (8002): xem component {@code bms-deployment-colocation} — Location*, Data Center*, kích thước (U)*,
 * số lượng IP*, firewall*(1 Không/2 Có), cpanel*(1/2), thông tin cài đặt ban đầu*, vị trí U*, thời hạn thiết bị*, IP address*, số lượng*.
 * Verify live 2026-12-09 (CH00087015): trả {@code data}=id phiếu triển khai.
 */
@Component
public class IdcCreateDeployGenerator implements Generator {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Pattern KEY = Pattern.compile("[?&]key=([^&]+)");

    private final AutodataProperties properties;

    public IdcCreateDeployGenerator(AutodataProperties properties) { this.properties = properties; }

    @Override public String type()        { return "idc.create-deploy"; }
    @Override public String displayName() { return "IDC · Thêm chi tiết triển khai (Colocation)"; }
    @Override public String category()    { return "IDC"; }
    @Override public String description() {
        return "Tương đương nút 'Thêm chi tiết' ở màn tạo YCHD: tạo phiếu triển khai trên tool IDC (api/bms/create-deploy) gắn vào registration của cơ hội.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("bmsToken").label("BMS token (sale)").required(),
            ParamSpec.password("idcToken").label("IDC token (auth.get-idc-token-api)").required(),
            ParamSpec.text("opportunityId").label("Mã cơ hội").required(),
            ParamSpec.number("registrationId").label("Registration ID").required(),
            ParamSpec.number("serviceType").label("Service type (8002 = Colocation)").defaultValue(8002),
            ParamSpec.number("locationId").label("Location").required(),
            ParamSpec.number("dataCenterId").label("Data Center").required(),
            ParamSpec.text("contactName").label("Người liên hệ").required(),
            ParamSpec.text("contactPhone").label("SĐT").required(),
            ParamSpec.text("contactEmail").label("Email").required(),
            ParamSpec.number("deviceSize").label("Kích thước thiết bị (U)").defaultValue(2),
            ParamSpec.number("ipNumber").label("Số lượng IP").defaultValue(1),
            ParamSpec.text("bandwidthLocal").label("Băng thông Internet trong nước"),
            ParamSpec.text("bandwidthInter").label("Băng thông Internet quốc tế"),
            ParamSpec.text("netWorkSocket").label("Ổ cắm mạng"),
            ParamSpec.text("internetCable").label("Dây mạng"),
            ParamSpec.number("firewallAdd").label("Firewall (1=Không, 2=Có)").defaultValue(1),
            ParamSpec.number("cpanelAdd").label("Cpanel/Direct Admin/Plesk (1=Không, 2=Có)").defaultValue(1),
            ParamSpec.text("ipNotFree").label("IP tính phí"),
            ParamSpec.text("ipFree").label("IP không tính phí"),
            ParamSpec.text("osAdd").label("Thông tin cài đặt ban đầu").required(),
            ParamSpec.number("firstPositionU").label("Vị trí U").defaultValue(1),
            ParamSpec.text("fromDateDevice").label("Thời hạn thiết bị — từ ngày (yyyy-MM-dd)"),
            ParamSpec.text("toDateDevice").label("Thời hạn thiết bị — tới ngày (yyyy-MM-dd)"),
            ParamSpec.text("ipAddress").label("IP Address").required(),
            ParamSpec.text("description").label("Ghi chú"),
            ParamSpec.number("qty").label("Số lượng").defaultValue(1),
            ParamSpec.text("brandName").label("Brand Name (Dedicated)"),
            ParamSpec.text("cpu").label("CPU (Dedicated)"),
            ParamSpec.text("registeredDevicesJson").label("RAM/HDD JSON (Dedicated): [{name,storgageCapacity,unit,quantity,type}]")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        List<String> log = new ArrayList<>();
        String bmsToken = Params.requireString(p, "bmsToken");
        String idcToken = Params.requireString(p, "idcToken");
        String opp = Params.requireString(p, "opportunityId").trim();
        int registrationId = Params.optInt(p, "registrationId", 0);
        int serviceType = Params.optInt(p, "serviceType", 8002);
        if (registrationId == 0) throw new GeneratorException("registrationId là bắt buộc");
        int locationId = Params.optInt(p, "locationId", 0);
        int dataCenterId = Params.optInt(p, "dataCenterId", 0);
        if (locationId <= 0 || dataCenterId <= 0) throw new GeneratorException("Chọn Location và Data Center.");
        String from = Params.optString(p, "fromDateDevice", "");
        String to = Params.optString(p, "toDateDevice", "");
        if (from.isBlank()) from = LocalDate.now().toString();
        if (to.isBlank()) to = LocalDate.now().plusYears(1).toString();

        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(20)).build();
        String bms = properties.getApi().getBaseUrl().replaceAll("/$", "");

        // 1) key shortlink từ link "Thêm chi tiết" của BMS
        JsonNode link = get(client, bms + "/registration/integrated-service-deploy-link?RegistrationId=" + registrationId
            + "&UseFormContractNo=true", bmsToken, log);
        String key = null;
        for (JsonNode d : link.path("data")) {
            String u = d.path("urlCreateRegist").asText("");
            Matcher m = KEY.matcher(u);
            if (m.find() && u.contains("ServiceType=" + serviceType)) { key = URLDecoder.decode(m.group(1), StandardCharsets.UTF_8); break; }
        }
        if (key == null) throw new GeneratorException("BMS không trả link 'Thêm chi tiết' (urlCreateRegist) cho registration " + registrationId
            + " — dịch vụ đã có chi tiết triển khai hoặc cơ hội chưa qua bước cho phép tạo YCHD?");

        // 2) IDC: shortlink + deploy info + tên location/DC
        String idc = IdcApiGetGenerator.IDC_BASE;
        JsonNode sl = get(client, idc + "/api/shortlink/checkcode?code=" + key + "&type=TK", idcToken, log).path("data");
        if (sl.isMissingNode() || sl.isNull()) throw new GeneratorException("IDC không nhận key shortlink (hết hạn?). Thử lại.");
        String refCode = sl.path("key").asText(opp + "_" + registrationId);
        JsonNode wk = get(client, idc + "/api/bms/get-deploy-info?serviceType=" + serviceType + "&refCode=" + refCode, idcToken, log).path("data");
        String locName = null, locDesc = "", dcName = null;
        for (JsonNode l : get(client, idc + "/api/master-data/noc/locations", idcToken, log).path("data")) {
            if (l.path("id").asInt() == locationId) { locName = l.path("name").asText(); locDesc = l.path("description").asText(""); }
        }
        for (JsonNode d : get(client, idc + "/api/master-data/noc/data-centers?locationId=" + locationId, idcToken, log).path("data")) {
            if (d.path("id").asInt() == dataCenterId) dcName = d.path("name").asText();
        }
        if (locName == null) throw new GeneratorException("Location " + locationId + " không tồn tại.");
        if (dcName == null) throw new GeneratorException("Data Center " + dataCenterId + " không thuộc Location " + locationId + ".");
        String contactAddress = dcName + ", " + locDesc;

        ObjectNode create = MAPPER.createObjectNode();
        create.putNull("surveyDate");
        create.put("opportunityId", wk.path("opportunityId").asText(opp));
        create.put("source", sl.path("source").asText("BMS").toLowerCase());
        create.put("serviceTypeId", serviceType);
        create.put("cusName", wk.path("cusName").asText(""));
        create.put("cusEmail", wk.path("cusEmail").asText(""));
        create.put("cusPhone", wk.path("cusPhone").asText(""));
        create.put("cusPassport", wk.path("cusIdentity").asText(""));
        create.put("cusAddress", wk.path("cusAddress").asText(""));
        create.put("saleEmail", wk.path("saleEmail").asText(""));
        create.put("locationId", locationId);
        create.put("locationName", locName);
        create.put("dataCenterId", dataCenterId);
        create.put("dataCenterName", dcName);
        create.put("contactAddress", contactAddress);
        create.put("contactName", Params.requireString(p, "contactName"));
        create.put("contactPhone", Params.requireString(p, "contactPhone"));
        create.put("contactEmail", Params.requireString(p, "contactEmail"));
        create.put("description", Params.optString(p, "description", ""));
        create.put("refCode", refCode);

        ObjectNode device = MAPPER.createObjectNode();
        device.putNull("numPowerSources");
        device.put("ipNumber", Params.optInt(p, "ipNumber", 1));
        putOrNull(device, "brandName", Params.optString(p, "brandName", ""));
        putOrNull(device, "cpu", Params.optString(p, "cpu", ""));
        putOrNull(device, "bandwidthLocal", Params.optString(p, "bandwidthLocal", ""));
        putOrNull(device, "bandwidthInter", Params.optString(p, "bandwidthInter", ""));
        putOrNull(device, "netWorkSocket", Params.optString(p, "netWorkSocket", ""));
        putOrNull(device, "internetCable", Params.optString(p, "internetCable", ""));
        device.put("firewallAdd", Params.optInt(p, "firewallAdd", 1));
        device.put("cpanelAdd", Params.optInt(p, "cpanelAdd", 1));
        putOrNull(device, "ipNotFree", Params.optString(p, "ipNotFree", ""));
        putOrNull(device, "ipFree", Params.optString(p, "ipFree", ""));
        device.put("osAdd", Params.requireString(p, "osAdd"));
        device.put("deviceSize", Params.optInt(p, "deviceSize", 2));
        device.put("qty", Params.optInt(p, "qty", 1));
        device.put("ipAddress", Params.requireString(p, "ipAddress"));
        device.put("fromDateDevice", from);
        device.put("toDateDevice", to);

        ObjectNode noc = MAPPER.createObjectNode();
        noc.put("nocLocationId", locationId);
        noc.put("nocDataCenterId", dataCenterId);
        noc.put("nocLocationName", locName);
        noc.put("nocDataCenterName", dcName);
        noc.put("positionU", Params.optInt(p, "firstPositionU", 1));

        ObjectNode body = MAPPER.createObjectNode();
        body.set("createInput", create);
        body.set("device", device);
        body.set("nocStart", noc);
        body.putNull("nocEnd");
        body.set("shortLink", sl);
        String rdj = Params.optString(p, "registeredDevicesJson", "");
        JsonNode rd = null;
        if (!rdj.isBlank()) {
            try { rd = MAPPER.readTree(rdj); } catch (Exception e) { throw new GeneratorException("registeredDevicesJson không hợp lệ: " + e.getMessage()); }
        }
        body.set("registeredDevices", rd != null && rd.isArray() ? rd : MAPPER.createArrayNode());

        trace(log, "POST " + idc + "/api/bms/create-deploy refCode=" + refCode);
        JsonNode res = send(client, HttpRequest.newBuilder().uri(URI.create(idc + "/api/bms/create-deploy"))
            .timeout(Duration.ofSeconds(60)).header("Accept", "application/json").header("Content-Type", "application/json")
            .header("Authorization", "Bearer " + idcToken).POST(HttpRequest.BodyPublishers.ofString(body.toString())).build(), log);
        return GenerationResult.builder(type()).put("refCode", refCode).put("deployId", res.path("data").asText(""))
            .put("location", locName).put("dataCenter", dcName).log(log).durationMs(System.currentTimeMillis() - t0).build();
    }

    private static void putOrNull(ObjectNode n, String k, String v) { if (v == null || v.isBlank()) n.putNull(k); else n.put(k, v); }

    private JsonNode get(HttpClient c, String url, String token, List<String> log) {
        trace(log, "GET " + url.replaceAll("(code=)[^&]+", "$1***"));
        return send(c, HttpRequest.newBuilder().uri(URI.create(url)).timeout(Duration.ofSeconds(30))
            .header("Accept", "application/json").header("Authorization", "Bearer " + token).GET().build(), log);
    }

    private JsonNode send(HttpClient c, HttpRequest req, List<String> log) {
        try {
            HttpResponse<String> r = c.send(req, HttpResponse.BodyHandlers.ofString());
            trace(log, "-> HTTP " + r.statusCode());
            if (r.statusCode() / 100 != 2) throw new GeneratorException(req.method() + " " + req.uri().getPath() + " → HTTP " + r.statusCode() + ": " + r.body());
            JsonNode n = MAPPER.readTree(r.body());
            if (n.has("status") && "NOTOK".equalsIgnoreCase(n.path("status").asText())) {
                throw new GeneratorException("IDC lỗi: " + n.path("error").path("message").asText(r.body()));
            }
            return n;
        } catch (GeneratorException e) { throw e; }
        catch (Exception e) { throw new GeneratorException("Lỗi gọi " + req.uri().getHost() + ": " + e.getMessage()); }
    }

    private static void trace(List<String> log, String s) { log.add(s); }
}
