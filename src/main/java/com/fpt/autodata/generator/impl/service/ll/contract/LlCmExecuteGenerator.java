package com.fpt.autodata.generator.impl.service.ll.contract;

import com.fpt.autodata.generator.GenerationResult;
import com.fpt.autodata.generator.Generator;
import com.fpt.autodata.generator.ParamSpec;
import com.fpt.autodata.generator.impl.service.ivoice.cskh.CmCskhExecuteGenerator;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Map;

/**
 * LL — "Bước 4 — Tạo hợp đồng / phụ lục": new-CM thực hiện YCHD LL theo mã CMR.
 *
 * <p>new-CM chạy theo {@code regCode} (CMR...), KHÔNG phụ thuộc loại dịch vụ — cùng cơ chế với
 * {@code voice1800.cm-execute}, {@code voice1900.cm-execute} và {@code cskh.cm-execute}, nên LL dùng
 * lại đúng logic đó thay vì nhân bản (xem {@link CmCskhExecuteGenerator}):</p>
 * <ol>
 *   <li>GET  /api/cm/registrations/detail?requestCode={regCode} → crTransactionId (retry 6×5s)</li>
 *   <li>GET  /api/cm/registrations/check-registration?transactionId=..&amp;newStatus=4</li>
 *   <li>POST /api/cm/registrations/create-contract {cmrTransactionId, noteOfApprover} — sinh HĐ + phụ lục
 *       (cmrSubContractNo) và đồng bộ DEM → BMS</li>
 *   <li>PUT  /api/cm/registrations/update-status {status:4} — CHỈ khi create-contract đã finalize
 *       (có phụ lục / noteOfApprover), để record không bị khóa lệch.</li>
 * </ol>
 *
 * <p>⚠️ Chưa live-verify riêng cho LL: tiền đề là YCHD LL đã qua "Lưu cước chi tiết"
 * ({@code ll.save-charge-details}, tổng cước khớp contractValue) và BGĐ đã duyệt BMS để có mã CMR.
 * Nếu create-contract chưa finalize thì generator DỪNG và throw, không update-status (giống CSKH).</p>
 */
@Component
public class LlCmExecuteGenerator implements Generator {

    private final CmCskhExecuteGenerator delegate;

    public LlCmExecuteGenerator(CmCskhExecuteGenerator delegate) { this.delegate = delegate; }

    @Override public String type()        { return "ll.cm-execute"; }
    @Override public String displayName() { return "LL · CM thực hiện YCHD (Bước 4 — Tạo hợp đồng/PL) — new-cm"; }
    @Override public String category()    { return "LL"; }
    @Override public String description() {
        return "Lookup CMR → CreateContract → UpdateStatus=4 trên new-cm API (/api/cm/registrations/*) cho YCHD LL. "
             + "Cần cmToken từ auth.get-new-cm-token. Dừng (không update-status) nếu create-contract chưa finalize.";
    }
    @Override public String signature() { return delegate.signature(); }

    @Override
    public List<ParamSpec> params() {
        return List.of(
            ParamSpec.password("cmToken").label("CM Bearer token (new-cm)").required()
                .hint("lấy qua auth.get-new-cm-token (account new-CM duyệt, vd demstaff.am)"),
            ParamSpec.text("cmBaseUrl").label("New-CM API base URL").defaultValue("https://ftisapi-stag.fpt.net/api/cm"),
            ParamSpec.text("regCode").label("Mã đăng ký CM (regCode)").required().placeholder("CMR2614715")
                .hint("CMR code của YCHD LL sau khi BGĐ duyệt BMS"),
            ParamSpec.text("noteOfApprover").label("Ghi chú của CM").defaultValue("Tao HD tu dong qua tool")
        );
    }

    @Override
    public GenerationResult generate(Map<String, Object> p) {
        GenerationResult r = delegate.generate(p);
        // Trả lại đúng dữ liệu/log của logic new-CM nhưng gắn type của LL.
        return GenerationResult.builder(type())
            .ranAt(r.getRanAt())
            .durationMs(r.getDurationMs())
            .data(new java.util.LinkedHashMap<>(r.getData()))
            .log(new java.util.ArrayList<>(r.getLog()))
            .build();
    }
}
