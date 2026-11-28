/**
 * content-autocapture.js - Auto-capture thumbnails on tab visibility
 */

(function() {
  "use strict";

  function isValidPage() {
    const protocol = window.location.protocol;
    if (protocol === "about:" || protocol === "chrome:" || protocol === "moz-extension:") {
      return false;
    }

    return !window.location.href.includes("moz-extension://");
  }

  if (!isValidPage() || globalThis.__VTM_AUTOCAPTURE_LOADED) return;
  globalThis.__VTM_AUTOCAPTURE_LOADED = true;

  // Shared only by this extension's content scripts in the current document.
  const documentToken = globalThis.__VTM_CAPTURE_DOCUMENT_TOKEN ||= (
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
  );
  const hostname = window.location.hostname;
  let cooldownMs = 100;
  let autoCaptureEnabled = false;
  let backgroundCaptureEnabled = false;
  let captureInProgress = false;
  let nextAutoAttemptAfterQuota = 0;
  let nextAutoCheckAt = 0;
  let lastCheckedUrl = "";
  let theme = "mrrobot";
  let language = "en";
  let captureIntervalId = null;

  const normalizeLanguage = globalThis.VTM_UI?.normalizeLanguage
    || ((value) => value === "ru" ? "ru" : "en");

  const normalizeTheme = globalThis.VTM_UI?.normalizeTheme
    || ((value) => ["dark", "light", "mrrobot"].includes(value) ? value : "mrrobot");

  function getCaptureSavedMessage() {
    return language === "ru" ? "Миниатюра сохранена" : "Thumbnail saved";
  }

  function getNotificationPalette() {
    if (theme === "mrrobot") {
      return { primary: "#7f1d1d", secondary: "#b91c1c" };
    }

    return { primary: "#2e7d32", secondary: "#4caf50" };
  }

  function showPageNotification(message) {
    const existing = document.getElementById("__vtm_capture_notice__");
    if (existing) existing.remove();

    if (!document.getElementById("__vtm_capture_notice_style__")) {
      const style = document.createElement("style");
      style.id = "__vtm_capture_notice_style__";
      style.textContent = `
        @keyframes __vtm_capture_notice_in {
          from { opacity: 0; transform: translateX(-50%) translateY(-8px); }
          to { opacity: 1; transform: translateX(-50%) translateY(0); }
        }
      `;
      document.head.appendChild(style);
    }

    const colors = getNotificationPalette();
    const notification = document.createElement("div");
    notification.id = "__vtm_capture_notice__";
    notification.style.cssText = `
      position:fixed!important;
      top:50px!important;
      left:50%!important;
      transform:translateX(-50%)!important;
      z-index:2147483647!important;
      background:linear-gradient(135deg, ${colors.primary}, ${colors.secondary})!important;
      color:#ffffff!important;
      font:600 13px/1.5 'Segoe UI',system-ui,sans-serif!important;
      padding:12px 20px!important;
      border-radius:10px!important;
      box-shadow:0 4px 20px rgba(0,0,0,0.4)!important;
      max-width:480px!important;
      text-align:center!important;
      animation:__vtm_capture_notice_in 0.3s ease!important;
    `;
    notification.textContent = message;

    document.documentElement.appendChild(notification);
    setTimeout(() => notification.remove(), 4000);
  }

  function getDocumentRect(element) {
    const rect = element.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return null;

    return {
      x: rect.left + window.scrollX,
      y: rect.top + window.scrollY,
      width: rect.width,
      height: rect.height
    };
  }

  async function tryCapture(source = "auto") {
    const url = window.location.href;
    const now = performance.now();
    if (source === "auto") {
      if (!autoCaptureEnabled || (document.visibilityState !== "visible" && !backgroundCaptureEnabled)) {
        return { ok: true, skipped: true, reason: "auto-disabled" };
      }
      if (now < nextAutoAttemptAfterQuota) return { ok: true, skipped: true, reason: "storage-full" };
      if (url === lastCheckedUrl && now < nextAutoCheckAt) return { ok: true, skipped: true, reason: "scheduled" };
    }
    if (captureInProgress) {
      return { ok: false, skipped: true, reason: "in-progress" };
    }
    captureInProgress = true;
    if (source === "auto") {
      // Retry a missing target or a transient failure without polling rules every tick.
      lastCheckedUrl = url;
      nextAutoCheckAt = now + Math.max(10_000, cooldownMs);
    }
    try {
      return await capturePage(url, source);
    } finally {
      captureInProgress = false;
    }
  }

  async function capturePage(url, source) {
    const title = document.title || window.location.pathname || url;

    let selector = null;
    let ruleMatched = false;
    let hasRules = false;

    try {
      const rulesResponse = await browser.runtime.sendMessage({
        type: "CHECK_RULES",
        hostname,
        title,
        url
      });

      if (!rulesResponse?.ok) {
        return { ok: false, skipped: true, reason: "rules-unavailable", error: rulesResponse?.error };
      }
      ruleMatched = rulesResponse.ruleMatched === true;
      hasRules = Boolean(rulesResponse.hasRules);
    } catch {
      return { ok: false, skipped: true, reason: "rules-unavailable" };
    }

    try {
      const selectorResponse = await browser.runtime.sendMessage({
        type: "GET_SELECTOR",
        hostname
      });

      if (!selectorResponse?.ok) {
        return { ok: false, skipped: true, reason: "selector-unavailable", error: selectorResponse?.error };
      }
      selector = selectorResponse.selector || null;
    } catch {
      return { ok: false, skipped: true, reason: "selector-unavailable" };
    }

    const canUseSelector = Boolean(selector) && (!hasRules || ruleMatched);
    const allowViewportCapture = !selector && ruleMatched;

    if (!canUseSelector && !allowViewportCapture) {
      return { ok: false, skipped: true, reason: "no-target" };
    }

    let captureRect = null;

    if (canUseSelector) {
      try {
        const element = selector.length < 500 ? document.querySelector(selector) : null;
        if (element) {
          captureRect = getDocumentRect(element);
        }
      } catch {
        return { ok: false, skipped: true, reason: "selector-query-failed" };
      }
    }

    if (!captureRect && allowViewportCapture) {
      captureRect = {
        x: window.scrollX,
        y: window.scrollY,
        width: window.innerWidth,
        height: window.innerHeight
      };
    }

    if (!captureRect) {
      return { ok: false, skipped: true, reason: "no-rect" };
    }

    const notification = document.getElementById("__vtm_notification__");
    if (notification) notification.style.display = "none";

    try {
      const response = await browser.runtime.sendMessage({
        type: "CAPTURE_AND_SAVE",
        documentToken,
        source,
        selector: canUseSelector ? selector : "",
        hostname,
        url,
        title,
        documentRect: {
          ...captureRect,
          dpr: window.devicePixelRatio || 1
        }
      });

      if (response?.ok) {
        nextAutoAttemptAfterQuota = 0;
        if (Number.isFinite(response.refreshAfterMs) && response.refreshAfterMs > 0) {
          lastCheckedUrl = url;
          nextAutoCheckAt = performance.now() + response.refreshAfterMs;
        }
        if (source === "manual" && !response.skipped) {
          showPageNotification(getCaptureSavedMessage());
        }
        return { ok: true, skipped: Boolean(response.skipped), reason: response.reason || null };
      }

      if (response?.code === "THUMBNAIL_QUOTA") {
        // A full archive should not trigger a new screenshot every polling cycle.
        nextAutoAttemptAfterQuota = performance.now() + 60_000;
      }
      return { ok: false, error: response?.error || "capture-failed", code: response?.code };
    } catch (err) {
      console.error("[VTM] Capture error:", err.message);
      return { ok: false, error: err.message };
    }
  }

  function applyRuntimeSettings(settings = {}) {
    cooldownMs = parseInt(settings.captureDelay, 10) || 100;
    autoCaptureEnabled = settings.autoCaptureEnabled === true;
    backgroundCaptureEnabled = settings.backgroundCaptureEnabled === true;
    theme = normalizeTheme(settings.theme);
    language = normalizeLanguage(settings.language);

    if (autoCaptureEnabled) {
      startCaptureInterval();
      if (document.visibilityState === "visible" || backgroundCaptureEnabled) {
        setTimeout(triggerCapture, 500);
      }
    } else {
      stopCaptureInterval();
    }
  }

  browser.runtime.sendMessage({ type: "GET_SETTINGS" })
    .then(response => {
      if (response?.ok) applyRuntimeSettings(response.settings);
    })
    .catch(() => {});

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "sync") {
      // A newly configured selector or rule can make a previously ineligible page ready.
      lastCheckedUrl = "";
      return;
    }
    if (areaName !== "local" || !changes.vtm_runtime_settings) return;
    applyRuntimeSettings(changes.vtm_runtime_settings.newValue || {});
  });

  function triggerCapture() {
    void tryCapture("auto");
  }

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "CAPTURE_NOW") {
      const source = msg.source === "manual" ? "manual" : "auto";
      tryCapture(source).then((result) => {
        sendResponse(result?.ok ? result : { ok: false, error: result?.error || "capture-failed", code: result?.code });
      });
      return true;
    }
  });

  document.addEventListener("visibilitychange", triggerCapture);
  window.addEventListener("pageshow", triggerCapture);
  window.addEventListener("popstate", triggerCapture);
  window.addEventListener("hashchange", triggerCapture);

  function startCaptureInterval() {
    if (captureIntervalId) return;
    captureIntervalId = setInterval(triggerCapture, 2000);
  }

  function stopCaptureInterval() {
    if (captureIntervalId) {
      clearInterval(captureIntervalId);
      captureIntervalId = null;
    }
  }
})();
