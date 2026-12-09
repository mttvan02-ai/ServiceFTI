package com.fpt.autodata.generator.impl.service.sm.sdwan;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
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
import java.util.List;
import java.util.Map;

/**
 * Preview giá cho dịch vụ SDWan (serviceGroup=9000, serviceType=9005).
 * POST /sm/v2/sd/api/registrations/preview với productServices array.
 * Kết quả trả về totalGridAmount, finalGridAmount, rowAmounts để kiểm tra trước khi tạo YCHD.
 */
@Component
public class GetSmSdwanPreviewGenerator implements Generator {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final String SM_SD_BASE = "https://ftisapi-stag.fpt.net/sm/v2/sd/api";
    private static final int TIMEOUT_SECONDS = 20;
    private static final int SERVICE_GROUP = 9000;
    private static final int SERVICE_TYPE  = 9005;

    @Override public String type()        { return "sm.sdwan.preview"; }
    @Override public String displayName() { return "Preview giá — SDwan (SM SD)"; }
    @Override public String category()    { return "SM"; }
    @Override public String description() {
        return "POST /sm/v2/sd/api/registrations/preview — tính tổng tiền SDwan theo productServices. "
             + "Dùng trước sm.sdwan.insert-registration để xác nhận giá.";
    }
    @Override public String signature() { return "POST {SM_SD_BASE}/registrations/preview"; }

    @Override
    public List<ParamSpec> params() {
        return List.of(
                ParamSpec.password("smToken").label("SM Bearer token").required()
                        .hint("lấy qua generator auth.get-sm-token-api"),
                ParamSpec.number("packId").label("Package Service ID").required()
                        .hint("vd 81 (SDWan 2)"),
                ParamSpec.text("packName").label("Tên gói").required()
                        .placeholder("SDWan 2"),
                ParamSpec.number("packPrice").label("Đơn giá (đ)").defaultValue(250000),
                ParamSpec.number("qty").label("Số lượng").defaultValue(1),
                ParamSpec.number("months").label("Số tháng sử dụng").defaultValue(1),
                ParamSpec.number("discountValue").label("Giá trị giảm giá").defaultValue(0),
                ParamSpec.number("discountType").label("Loại giảm giá (1=%, 2=fixed)").defaultValue(2)
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        String smToken    = Params.requireString(p, "smToken");
        int    packId     = (int) Params.optInt(p, "packId", 0);
        if (packId == 0) throw new GeneratorException("packId là bắt buộc");
        String packName   = Params.requireString(p, "packName");
        long   packPrice  = Params.optInt(p, "packPrice", 250000);
        int    qty        = (int) Params.optInt(p, "qty", 1);
        int    months     = (int) Params.optInt(p, "months", 1);
        int    discountValue = (int) Params.optInt(p, "discountValue", 0);
        int    discountType  = (int) Params.optInt(p, "discountType", 2);

        ObjectNode productService = MAPPER.createObjectNode();
        productService.put("packageServiceId", packId);
        productService.put("packageName", packName);
        productService.put("unitPrice", packPrice);
        productService.put("quantity", qty);
        productService.put("monthUse", months);
        productService.putNull("intoMoney");
        productService.put("isManualAmount", false);

        ArrayNode productServices = MAPPER.createArrayNode().add(productService);

        ObjectNode body = MAPPER.createObjectNode();
        body.put("serviceType", SERVICE_TYPE);
        body.put("serviceGroup", SERVICE_GROUP);
        body.put("discountValue", discountValue);
        body.put("discountType", discountType);
        body.set("productServices", productServices);

        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(TIMEOUT_SECONDS)).build();
        String url = SM_SD_BASE + "/registrations/preview";

        String bodyJson;
        try { bodyJson = MAPPER.writeValueAsString(body); }
        catch (Exception e) { throw new GeneratorException("Serialize JSON lỗi", e); }

        HttpRequest req = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofSeconds(TIMEOUT_SECONDS))
                .header("Accept", "application/json, text/plain, */*")
                .header("Authorization", "Bearer " + smToken)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(bodyJson))
                .build();

        HttpResponse<String> resp;
        try { resp = client.send(req, HttpResponse.BodyHandlers.ofString()); }
        catch (Exception e) { throw new GeneratorException("Không kết nối được SM: " + e.getMessage(), HttpStatus.BAD_GATEWAY, e); }

        int sc = resp.statusCode();
        if (sc / 100 != 2) {
            HttpStatus st = HttpStatus.resolve(sc);
            throw new GeneratorException("SM trả HTTP " + sc + ": " + resp.body(),
                    st != null ? st : HttpStatus.BAD_GATEWAY, null);
        }

        JsonNode root;
        try { root = MAPPER.readTree(resp.body()); }
        catch (Exception e) { throw new GeneratorException("Parse response lỗi: " + e.getMessage(), e); }

        JsonNode data = root.path("data");
        long totalGridAmount = data.path("totalGridAmount").asLong(0);
        long discountAmount  = data.path("discountAmount").asLong(0);
        long finalGridAmount = data.path("finalGridAmount").asLong(0);

        return GenerationResult.builder(type())
                .put("totalGridAmount", totalGridAmount)
                .put("discountAmount",  discountAmount)
                .put("finalGridAmount", finalGridAmount)
                .put("discountType",    data.path("discountType").asInt(2))
                .put("discountValue",   data.path("discountValue").asInt(0))
                .put("rowAmounts",      data.path("rowAmounts").toString())
                .put("packId",          packId)
                .put("packName",        packName)
                .put("packPrice",       packPrice)
                .put("productServicesPayload", bodyJson)
                .build();
    }
}
