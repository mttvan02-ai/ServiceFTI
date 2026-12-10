package com.fpt.autodata.generator.impl.auth;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.HttpCookie;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Shared TGT (Ticket Granting Ticket) cookie cache cho tất cả auth generators.
 *
 * CAS TGT là session cookie được set sau khi login thành công lần đầu.
 * Khi còn hợp lệ, GET /id/login?service=... trả 302+ticket ngay — không cần
 * POST credentials lại. Tất cả generators dùng chung cache này theo username.
 *
 * Cache được persist ra disk (data/tgt-cache.json) để survive app restart.
 * Sau restart, TGT vẫn hợp lệ trên CAS server (thường ~8h) → dùng được ngay.
 */
@Component
public class CasTgtCache {

    private static final Logger log = LoggerFactory.getLogger(CasTgtCache.class);
    private static final Path CACHE_FILE = Path.of("data/tgt-cache.json");
    private static final String CAS_HOST = "ftms-stag.fpt.net";

    private final ConcurrentHashMap<String, CookieManager> store = new ConcurrentHashMap<>();
    private final ObjectMapper mapper = new ObjectMapper();

    @PostConstruct
    public void loadFromDisk() {
        if (!Files.exists(CACHE_FILE)) return;
        try {
            JsonNode root = mapper.readTree(CACHE_FILE.toFile());
            root.fields().forEachRemaining(entry -> {
                String username = entry.getKey();
                CookieManager cm = new CookieManager(null, CookiePolicy.ACCEPT_ALL);
                entry.getValue().forEach(node -> {
                    try {
                        HttpCookie cookie = new HttpCookie(
                            node.path("name").asText(),
                            node.path("value").asText()
                        );
                        String domain = node.path("domain").asText(CAS_HOST);
                        cookie.setDomain(domain);
                        cookie.setPath(node.path("path").asText("/"));
                        cookie.setMaxAge(node.path("maxAge").asLong(-1));
                        cookie.setSecure(node.path("secure").asBoolean(false));
                        cookie.setHttpOnly(node.path("httpOnly").asBoolean(false));
                        // maxAge=0 means expired — skip
                        if (cookie.getMaxAge() != 0) {
                            String scheme = cookie.getSecure() ? "https" : "http";
                            cm.getCookieStore().add(URI.create(scheme + "://" + domain), cookie);
                        }
                    } catch (Exception e) {
                        log.warn("Skip cookie {}: {}", node.path("name").asText("?"), e.getMessage());
                    }
                });
                int count = cm.getCookieStore().getCookies().size();
                if (count > 0) {
                    store.put(username, cm);
                    log.info("TGT cache loaded: {} ({} cookies)", username, count);
                }
            });
        } catch (Exception e) {
            log.warn("Không load được TGT cache từ disk: {}", e.getMessage());
        }
    }

    /** Persist toàn bộ cache ra disk — gọi sau mỗi lần login thành công. */
    public void saveToDisk() {
        try {
            Files.createDirectories(CACHE_FILE.getParent());
            ObjectNode root = mapper.createObjectNode();
            store.forEach((username, cm) -> {
                ArrayNode arr = root.putArray(username);
                cm.getCookieStore().getCookies().forEach(cookie -> {
                    ObjectNode node = arr.addObject();
                    node.put("name",     cookie.getName());
                    node.put("value",    cookie.getValue());
                    node.put("domain",   cookie.getDomain() != null ? cookie.getDomain() : CAS_HOST);
                    node.put("path",     cookie.getPath()   != null ? cookie.getPath()   : "/");
                    node.put("maxAge",   cookie.getMaxAge());
                    node.put("secure",   cookie.getSecure());
                    node.put("httpOnly", cookie.isHttpOnly());
                });
            });
            mapper.writeValue(CACHE_FILE.toFile(), root);
            log.debug("TGT cache saved to {}", CACHE_FILE);
        } catch (Exception e) {
            log.warn("Không lưu được TGT cache ra disk: {}", e.getMessage());
        }
    }

    /** Lấy hoặc tạo mới CookieManager cho username. Email được normalize lowercase để tránh cache miss do case. */
    public CookieManager getOrCreate(String username) {
        return store.computeIfAbsent(username.toLowerCase(),
            k -> new CookieManager(null, CookiePolicy.ACCEPT_ALL));
    }

    /** Xóa TGT khi login thất bại (tránh dùng lại session lỗi). */
    public void invalidate(String username) {
        store.remove(username.toLowerCase());
        saveToDisk();
    }

    public boolean hasCached(String username) {
        return store.containsKey(username.toLowerCase());
    }
}
