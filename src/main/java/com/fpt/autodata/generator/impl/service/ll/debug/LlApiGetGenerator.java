package com.fpt.autodata.generator.impl.service.ll.debug;

import com.fpt.autodata.generator.impl.service.ll.shared.LlSmApiSupport;
import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.GeneratorException;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.Params;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Map;

/**
 * GET 1 endpoint của LL API (sm/v2/ll/api/v1) — dùng cho dropdown màn
 * "Tạo yêu cầu khảo sát" (lookups/regions, branches?regionId=, provinces,
 * communes?provinceId=, survey-channel-types, partner-hire-types, port-interfaces...)
 * và đọc thông tin work (registrations/by-work-id/{id}/integrated-info).
 */
@Component
public class LlApiGetGenerator implements Generator {

    private final LlSmApiSupport api;

    public LlApiGetGenerator(LlSmApiSupport api) { this.api = api; }

    @Override public String type()        { return "ll.api-get"; }
    @Override public String displayName() { return "LL · GET API sm/v2/ll/api/v1"; }
    @Override public String category()    { return "LL"; }
    @Override public String description() {
        return "GET https://ftisapi-stag.fpt.net/sm/v2/ll/api/v1/<path> bằng SM token — trả data.";
    }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("smToken").label("SM token (auth.get-sm-token-api)").required(),
            ParamSpec.text("path").label("Path (sau /sm/v2/ll/api/v1/)").required()
                .defaultValue("lookups/regions")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        long t0 = System.currentTimeMillis();
        LlSmApiSupport.Result r = api.call("GET", Params.requireString(p, "path").trim(),
            Params.requireString(p, "smToken"), null);
        if (!r.ok()) {
            throw new GeneratorException("GET " + r.url() + " → HTTP " + r.status() + ": " + r.json());
        }
        Object data = r.dataAsJava();
        GenerationResult.Builder b = GenerationResult.builder(type())
            .put("url", r.url())
            .put("status", r.status())
            .durationMs(System.currentTimeMillis() - t0);
        if (data != null) b.put("data", data);
        return b.build();
    }
}
