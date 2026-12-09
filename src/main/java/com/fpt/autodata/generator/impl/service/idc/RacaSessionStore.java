package com.fpt.autodata.generator.impl.service.idc;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.stereotype.Component;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Phiên đăng nhập RACA DÙNG CHUNG cho mọi người dùng tool: một người đăng nhập OTP thì những người khác vào tool dùng luôn phiên đó
 * (token KHÔNG gửi xuống trình duyệt — server gắn header x-access-token khi gọi RACA). Lưu file {@code ~/.serviceFTI/raca-sessions.json}
 * (quyền 600) để sống qua lần khởi động lại app; refreshToken của RACA sống 7 ngày, token 24h được tự đổi bằng refreshToken.
 */
@Component
public class RacaSessionStore {

    public record Session(String token, String refreshToken, long at, String loginBy) { }

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private final ConcurrentHashMap<String, Session> sessions = new ConcurrentHashMap<>();
    private volatile String lastEmail;
    private final Path file = Path.of(System.getProperty("user.home"), ".serviceFTI", "raca-sessions.json");

    public RacaSessionStore() { load(); }

    public Session get(String email) { return email == null ? null : sessions.get(email.toLowerCase()); }
    public String lastEmail() { return lastEmail; }

    public synchronized void put(String email, Session s) { sessions.put(email.toLowerCase(), s); lastEmail = email.toLowerCase(); save(); }
    public synchronized void remove(String email) {
        if (email == null) return;
        sessions.remove(email.toLowerCase());
        if (email.equalsIgnoreCase(lastEmail)) lastEmail = sessions.keySet().stream().findFirst().orElse(null);
        save();
    }

    @SuppressWarnings("unchecked")
    private void load() {
        try {
            if (!Files.exists(file)) return;
            Map<String, Object> m = MAPPER.readValue(Files.readString(file), Map.class);
            Map<String, Map<String, Object>> ss = (Map<String, Map<String, Object>>) m.getOrDefault("sessions", Map.of());
            ss.forEach((k, v) -> sessions.put(k, new Session((String) v.get("token"), (String) v.get("refreshToken"),
                ((Number) v.getOrDefault("at", 0)).longValue(), (String) v.get("loginBy"))));
            lastEmail = (String) m.get("lastEmail");
        } catch (Exception ignore) { /* file hỏng → bỏ, đăng nhập lại */ }
    }

    private void save() {
        try {
            Files.createDirectories(file.getParent());
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("lastEmail", lastEmail); m.put("sessions", sessions);
            Files.writeString(file, MAPPER.writeValueAsString(m));
            try { Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-------")); } catch (Exception ignore) { }
        } catch (Exception ignore) { /* không lưu được file vẫn dùng bộ nhớ */ }
    }
}
