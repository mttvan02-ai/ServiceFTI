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

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

@Component
public class GetSmSdServicesGenerator implements Generator {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 20;

    @Override public String type()        { return "sm.sd.get-services"; }
    @Override public String displayName() { return "Lấy Sản phẩm dịch vụ (SM SD)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() { return "GET /sm/v2/sd/api/master-datas/services — danh sách sản phẩm dịch vụ add-on (type=2) cho dịch vụ SD."; }
    @Override public String signature()   { return "GET {SM_SD_BASE}/master-datas/services"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM Bearer token").required(),
            ParamSpec.number("serviceType").label("Service Type").required().placeholder("6002"),
            ParamSpec.number("serviceGroup").label("Service Group").required().placeholder("6000")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken    = Params.requireString(p, "smToken");
        int serviceType   = (int) Params.optInt(p, "serviceType", 0);
        int serviceGroup  = (int) Params.optInt(p, "serviceGroup", 0);
        if (serviceType == 0) throw new GeneratorException("serviceType là bắt buộc");

        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();
        String url = SM_SD_BASE + "/master-datas/services?serviceType=" + serviceType + "&serviceGroup=" + serviceGroup;

        HttpRequest req = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
            .header("Accept", "application/json")
            .header("Authorization", "Bearer " + smToken)
            .GET().build();

        HttpResponse<String> resp;
        try { resp = client.send(req, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { throw new GeneratorException("Không kết nối được SM: " + e.getMessage(), e); }

        if (resp.statusCode() / 100 != 2)
            throw new GeneratorException("SM trả HTTP " + resp.statusCode() + ": " + resp.body(), HttpStatus.BAD_GATEWAY, null);

        try {
            JsonNode root = MAPPER.readTree(resp.body());
            JsonNode data = root.path("data");
            List<Map<String, Object>> services = new ArrayList<>();
            if (data.isArray()) {
                for (JsonNode item : data) {
                    JsonNode other = item.path("other");
                    double unitPrice = other.path("unitPrice").asDouble();
                    if (unitPrice < 0) continue; // skip service có giá âm — Cloud Partner không chấp nhận
                    services.add(Map.of(
                        "id",         item.path("id").asInt(),
                        "name",       item.path("name").asText(),
                        "unitPrice",  unitPrice,
                        "value",      other.path("value").asText(""),
                        "unit",       other.path("unit").asText(""),
                        "quantity",   other.path("quantity").asInt(1),
                        "monthUse",   other.path("monthUse").asInt(1),
                        "packageDetail", other.path("packageDetail").asText("")
                    ));
                }
            }
            return GenerationResult.builder(type())
                .put("services", services)
                .put("count", services.size())
                .build();
        } catch (Exception e) {
            throw new GeneratorException("Parse response lỗi: " + e.getMessage(), e);
        }
    }
}
