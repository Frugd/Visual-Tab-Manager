/**
 * content-area-picker.js - One-off visible-area capture for Visual Tab Manager.
 * The selected rectangle is captured without changing selectors or auto capture.
 */

(async () => {
  "use strict";

  // Shared only by this extension's content scripts in the current document.
  const documentToken = globalThis.__VTM_CAPTURE_DOCUMENT_TOKEN ||= (
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
  );
  const shared = globalThis.VTM_UI || {};
  const normalizeLanguage = shared.normalizeLanguage || ((value) => value === "ru" ? "ru" : "en");
  const normalizeTheme = shared.normalizeTheme || ((value) => ["dark", "light", "mrrobot"].includes(value) ? value : "dark");
  const translate = shared.t || ((language, key) => key);

  let language = "en";
  let theme = "dark";

  try {
    const response = await browser.runtime.sendMessage({ type: "GET_SETTINGS" });
    if (response?.ok) {
      language = normalizeLanguage(response.settings?.language);
      theme = normalizeTheme(response.settings?.theme);
    }
  } catch {
    // Use defaults when runtime settings are unavailable.
  }

  const t = (key, vars) => translate(language, key, vars);
  const palettes = {
    dark: {
      accent: "#4f8ef7",
      fill: "rgba(79, 142, 247, 0.12)",
      surface: "#1e2040",
      border: "#2d3561",
      text: "#e8eaf6"
    },
    light: {
      accent: "#3a7bd5",
      fill: "rgba(58, 123, 213, 0.12)",
      surface: "#ffffff",
      border: "#bfd0f5",
      text: "#1a1d2e"
    },
    mrrobot: {
      accent: "#ef4444",
      fill: "rgba(185, 28, 28, 0.12)",
      surface: "#1f1f1f",
      border: "#b91c1c",
      text: "#cccccc"
    }
  };
  const palette = palettes[theme];
  const radius = theme === "mrrobot" ? "0" : "8px";
  const fontFamily = theme === "mrrobot"
    ? "'Roboto Mono','Consolas',monospace"
    : "'Segoe UI',system-ui,sans-serif";

  if (typeof window.__VTM_AREA_PICKER_CLEANUP === "function") {
    window.__VTM_AREA_PICKER_CLEANUP();
  }
  if (window.__VTM_PICKER_ACTIVE && typeof window.__VTM_PICKER_CLEANUP === "function") {
    window.__VTM_PICKER_CLEANUP();
  }

  let cleanedUp = false;
  let capturing = false;
  let pointerId = null;
  let startPoint = null;
  let currentRect = null;
  let notificationTimer = null;

  const overlay = document.createElement("div");
  overlay.id = "__vtm_area_picker__";
  overlay.tabIndex = -1;
  overlay.style.cssText = `
    position:fixed!important;
    inset:0!important;
    z-index:2147483647!important;
    margin:0!important;
    padding:0!important;
    cursor:crosshair!important;
    touch-action:none!important;
    user-select:none!important;
    outline:none!important;
    background:rgba(0,0,0,0.08)!important;
  `;

  const selection = document.createElement("div");
  selection.style.cssText = `
    position:fixed!important;
    display:none!important;
    pointer-events:none!important;
    border:2px solid ${palette.accent}!important;
    border-radius:${theme === "mrrobot" ? "0" : "3px"}!important;
    background:${palette.fill}!important;
    box-shadow:0 0 0 1px rgba(0,0,0,0.35),0 0 0 9999px rgba(0,0,0,0.18)!important;
  `;

  const sizeLabel = document.createElement("div");
  sizeLabel.style.cssText = `
    position:fixed!important;
    display:none!important;
    pointer-events:none!important;
    padding:4px 8px!important;
    border:1px solid ${palette.border}!important;
    border-radius:${theme === "mrrobot" ? "0" : "5px"}!important;
    background:${palette.surface}!important;
    color:${palette.text}!important;
    font:11px/1.4 ${fontFamily}!important;
    white-space:nowrap!important;
  `;

  const banner = document.createElement("div");
  banner.style.cssText = `
    position:fixed!important;
    top:12px!important;
    left:50%!important;
    transform:translateX(-50%)!important;
    display:flex!important;
    align-items:center!important;
    gap:12px!important;
    max-width:calc(100vw - 24px)!important;
    padding:10px 12px!important;
    border:1px solid ${palette.border}!important;
    border-radius:${radius}!important;
    background:${palette.surface}!important;
    color:${palette.text}!important;
    box-shadow:0 6px 24px rgba(0,0,0,0.3)!important;
    font:13px/1.4 ${fontFamily}!important;
    cursor:default!important;
  `;

  const instructions = document.createElement("span");
  instructions.textContent = t("areaPicker.instructions");

  const cancelButton = document.createElement("button");
  cancelButton.type = "button";
  cancelButton.textContent = t("picker.cancel");
  cancelButton.style.cssText = `
    flex-shrink:0!important;
    padding:4px 8px!important;
    border:1px solid ${palette.border}!important;
    border-radius:${theme === "mrrobot" ? "0" : "4px"}!important;
    background:transparent!important;
    color:${palette.text}!important;
    font:11px/1.4 ${fontFamily}!important;
    cursor:pointer!important;
  `;

  banner.append(instructions, cancelButton);
  overlay.append(selection, sizeLabel, banner);
  document.documentElement.appendChild(overlay);
  window.__VTM_AREA_PICKER_ACTIVE = true;
  window.__VTM_AREA_PICKER_CLEANUP = cleanup;
  overlay.focus({ preventScroll: true });

  function clampedPoint(event) {
    return {
      x: Math.min(Math.max(0, event.clientX), Math.max(0, window.innerWidth)),
      y: Math.min(Math.max(0, event.clientY), Math.max(0, window.innerHeight))
    };
  }

  function rectangleBetween(start, end) {
    return {
      x: Math.min(start.x, end.x),
      y: Math.min(start.y, end.y),
      width: Math.abs(end.x - start.x),
      height: Math.abs(end.y - start.y)
    };
  }

  function updateSelection(rect) {
    currentRect = rect;
    selection.style.display = "block";
    selection.style.left = `${rect.x}px`;
    selection.style.top = `${rect.y}px`;
    selection.style.width = `${rect.width}px`;
    selection.style.height = `${rect.height}px`;

    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    sizeLabel.textContent = `${width} × ${height}`;
    sizeLabel.style.display = "block";
    sizeLabel.style.left = `${Math.min(Math.max(4, rect.x), Math.max(4, window.innerWidth - 90))}px`;

    const below = rect.y + rect.height + 8;
    sizeLabel.style.top = below + 32 <= window.innerHeight
      ? `${below}px`
      : `${Math.max(4, rect.y - 32)}px`;
  }

  function stopEvent(event) {
    if (event.isTrusted !== true) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function onPointerDown(event) {
    if (event.isTrusted !== true || cleanedUp) return;
    if (event.button !== 0 || startPoint || capturing || cancelButton.contains(event.target)) return;
    stopEvent(event);
    pointerId = event.pointerId;
    startPoint = clampedPoint(event);
    updateSelection(rectangleBetween(startPoint, startPoint));
    try { overlay.setPointerCapture(pointerId); } catch {}
  }

  function onPointerMove(event) {
    if (event.isTrusted !== true || cleanedUp) return;
    if (!startPoint || event.pointerId !== pointerId || capturing) return;
    stopEvent(event);
    updateSelection(rectangleBetween(startPoint, clampedPoint(event)));
  }

  async function onPointerUp(event) {
    if (event.isTrusted !== true || cleanedUp) return;
    if (!startPoint || event.pointerId !== pointerId || capturing) return;
    stopEvent(event);
    const selectedRect = rectangleBetween(startPoint, clampedPoint(event));
    startPoint = null;
    pointerId = null;

    try {
      if (overlay.hasPointerCapture(event.pointerId)) overlay.releasePointerCapture(event.pointerId);
    } catch {}

    if (selectedRect.width < 8 || selectedRect.height < 8) {
      selection.style.display = "none";
      sizeLabel.style.display = "none";
      currentRect = null;
      showNotification(t("areaPicker.tooSmall"), { primary: palette.surface, secondary: palette.surface });
      return;
    }

    capturing = true;
    hidePicker();
    removeCaptureArtifacts();

    try {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (cleanedUp) return;
      await new Promise((resolve) => setTimeout(resolve, 80));
      if (cleanedUp) return;

      const response = await browser.runtime.sendMessage({
        type: "CAPTURE_AND_SAVE",
        documentToken,
        source: "manual-area",
        selector: "",
        hostname: window.location.hostname,
        url: window.location.href,
        title: document.title || window.location.pathname,
        documentRect: {
          x: selectedRect.x + window.scrollX,
          y: selectedRect.y + window.scrollY,
          width: selectedRect.width,
          height: selectedRect.height,
          dpr: window.devicePixelRatio || 1
        }
      });
      if (cleanedUp) return;

      if (!response?.ok) throw new Error(response?.code === "THUMBNAIL_QUOTA"
        ? t("common.thumbnailQuota") : response?.error || "unknown");
      const successColors = theme === "mrrobot"
        ? { primary: "#7f1d1d", secondary: "#b91c1c" }
        : { primary: "#2e7d32", secondary: "#4caf50" };
      showNotification(t("areaPicker.saved"), successColors);
    } catch (error) {
      if (!cleanedUp) {
        showNotification(t("areaPicker.failed", { error: error.message || "unknown" }), {
          primary: "#7f1d1d",
          secondary: "#b91c1c"
        });
      }
    } finally {
      cleanup();
    }
  }

  function onPointerCancel(event) {
    if (event.isTrusted !== true || cleanedUp) return;
    if (event.pointerId !== pointerId) return;
    stopEvent(event);
    startPoint = null;
    pointerId = null;
    currentRect = null;
    selection.style.display = "none";
    sizeLabel.style.display = "none";
  }

  function onKeyDown(event) {
    if (event.isTrusted !== true || cleanedUp) return;
    if (event.key !== "Escape") return;
    stopEvent(event);
    event.stopImmediatePropagation();
    cleanup();
  }

  function removeCaptureArtifacts() {
    for (const id of ["__vtm_notification__", "__vtm_capture_notice__", "__vtm_area_notification__"]) {
      document.getElementById(id)?.remove();
    }
  }

  function showNotification(message, colors) {
    document.getElementById("__vtm_area_notification__")?.remove();
    clearTimeout(notificationTimer);

    const notification = document.createElement("div");
    notification.id = "__vtm_area_notification__";
    notification.style.cssText = `
      position:fixed!important;
      top:76px!important;
      left:50%!important;
      transform:translateX(-50%)!important;
      z-index:2147483647!important;
      max-width:min(480px,calc(100vw - 24px))!important;
      padding:10px 16px!important;
      border:1px solid ${palette.border}!important;
      border-radius:${radius}!important;
      background:linear-gradient(135deg,${colors.primary},${colors.secondary})!important;
      color:${theme === "light" && colors.primary === palette.surface ? palette.text : "#ffffff"}!important;
      box-shadow:0 4px 20px rgba(0,0,0,0.35)!important;
      font:600 12px/1.5 ${fontFamily}!important;
      text-align:center!important;
      pointer-events:none!important;
    `;
    notification.textContent = message;
    document.documentElement.appendChild(notification);
    notificationTimer = setTimeout(() => notification.remove(), 4000);
  }

  function hidePicker() {
    // Keep Escape and the cleanup hook available during the rendering delay.
    overlay.removeEventListener("pointerdown", onPointerDown, true);
    overlay.removeEventListener("pointermove", onPointerMove, true);
    overlay.removeEventListener("pointerup", onPointerUp, true);
    overlay.removeEventListener("pointercancel", onPointerCancel, true);
    overlay.remove();
  }

  function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    hidePicker();
    document.removeEventListener("keydown", onKeyDown, true);

    if (window.__VTM_AREA_PICKER_CLEANUP === cleanup) {
      window.__VTM_AREA_PICKER_ACTIVE = false;
      window.__VTM_AREA_PICKER_CLEANUP = null;
    }
  }

  overlay.addEventListener("pointerdown", onPointerDown, true);
  overlay.addEventListener("pointermove", onPointerMove, true);
  overlay.addEventListener("pointerup", onPointerUp, true);
  overlay.addEventListener("pointercancel", onPointerCancel, true);
  overlay.addEventListener("contextmenu", stopEvent, true);
  document.addEventListener("keydown", onKeyDown, true);

  cancelButton.addEventListener("pointerdown", stopEvent, true);
  cancelButton.addEventListener("click", (event) => {
    if (event.isTrusted !== true || cleanedUp) return;
    stopEvent(event);
    cleanup();
  });
})();
