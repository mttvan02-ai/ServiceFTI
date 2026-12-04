package com.fpt.autodata.service.automation;

import com.fpt.autodata.config.AutodataProperties;
import io.github.bonigarcia.wdm.WebDriverManager;
import org.openqa.selenium.SessionNotCreatedException;
import org.openqa.selenium.WebDriver;
import org.openqa.selenium.chrome.ChromeDriver;
import org.openqa.selenium.chrome.ChromeOptions;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.time.Duration;

/**
 * Builds short-lived WebDriver instances. Each generator request gets its own
 * driver — simple, isolated, and easy to reason about.
 *
 * <p>For session continuity across multiple HTTP calls (login + downstream
 * actions), introduce a {@code SessionManager} keyed by a {@code sessionId}
 * request param and store drivers there.</p>
 */
@Component
public class WebDriverFactory {

    private static final Logger log = LoggerFactory.getLogger(WebDriverFactory.class);
    private static final int MAX_ATTEMPTS = 3;

    private final AutodataProperties.WebDriver config;

    public WebDriverFactory(AutodataProperties props) {
        this.config = props.getWebdriver();
        // Mặc định để WebDriverManager tự khớp driver với Chrome đang cài (tránh lệch version giữa
        // các máy, vd Windows Chrome 158 vs Linux Chrome 149). Chỉ ghim khi cấu hình
        // autodata.webdriver.chromedriver-version (hoặc env) — dùng khi bản driver mới bị chặn.
        WebDriverManager wdm = WebDriverManager.chromedriver();
        String pinned = config.getChromedriverVersion();
        if (pinned != null && !pinned.isBlank()) {
            wdm.driverVersion(pinned.trim());
        }
        wdm.setup();
    }

    public WebDriver create() {
        ChromeOptions options = new ChromeOptions();
        if (config.isHeadless()) {
            options.addArguments("--headless=new");
            options.addArguments("--window-size=1920,1080");  // headless cần explicit size
        } else {
            options.addArguments("--start-maximized");        // visible mode mới maximize được
        }
        options.addArguments("--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu");

        // "Could not start a new session" hay gặp khi nhiều lệnh gọi cùng lúc đều khởi động Chrome
        // headless riêng (mỗi request 1 driver, xem class doc) — tranh chấp tài nguyên/port thoáng
        // qua trên máy đang chạy nhiều Chrome khác, KHÔNG phải lỗi cấu hình. Retry ngắn thay vì bắt
        // người dùng tự bấm lại.
        SessionNotCreatedException lastError = null;
        for (int attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                WebDriver driver = new ChromeDriver(options);
                driver.manage().timeouts()
                        .implicitlyWait(Duration.ofSeconds(config.getImplicitWaitSeconds()))
                        .pageLoadTimeout(Duration.ofSeconds(config.getPageLoadTimeoutSeconds()));
                return driver;
            } catch (SessionNotCreatedException e) {
                lastError = e;
                log.warn("ChromeDriver session creation failed (attempt {}/{}): {}", attempt, MAX_ATTEMPTS, e.getMessage());
                if (attempt < MAX_ATTEMPTS) {
                    try { Thread.sleep(1500L * attempt); } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
            }
        }
        throw lastError;
    }
}
