(() => {
  if (window.top !== window || browser.extension?.inIncognitoContext ||
      globalThis.__VTM_AREA_SHORTCUT_LOADED) return;
  globalThis.__VTM_AREA_SHORTCUT_LOADED = true;

  const storageKey = "vtm_area_page_shortcut";
  const enabledKey = "vtm_area_page_shortcut_enabled";
  const { fromEvent, modifierKeys } = globalThis.VTM_AREA_SHORTCUT;
  const isMac = navigator.platform.startsWith("Mac");
  let shortcut = "";
  let enabled = false;
  let pendingModifier = false;
  const changed = new Set();

  function canActivate(event) {
    return event.isTrusted && !event.defaultPrevented && !event.isComposing &&
      document.visibilityState === "visible" && document.hasFocus() &&
      !window.__VTM_AREA_PICKER_ACTIVE && !window.__VTM_PICKER_ACTIVE &&
      document.designMode !== "on" && !event.composedPath().some(node =>
        node.isContentEditable || node.matches?.("input, textarea, select, [role=textbox]"));
  }

  function activate(event) {
    event.preventDefault();
    event.stopPropagation();
    browser.runtime.sendMessage({ type: "ACTIVATE_AREA_PAGE_SHORTCUT", url: location.href }).catch(() => {});
  }

  function onKeyDown(event) {
    if (!event.isTrusted || event.repeat) return;
    pendingModifier = false;
    if (!canActivate(event) || fromEvent(event, isMac) !== shortcut) return;
    if (modifierKeys.has(event.key)) pendingModifier = true;
    else activate(event);
  }

  function onKeyUp(event) {
    if (!event.isTrusted || !modifierKeys.has(event.key)) return;
    const matches = pendingModifier;
    pendingModifier = false;
    if (matches && canActivate(event)) activate(event);
  }

  function updateListeners() {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    pendingModifier = false;
    if (enabled && shortcut) {
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("keyup", onKeyUp, true);
    }
  }

  window.addEventListener("blur", () => { pendingModifier = false; });
  browser.storage.onChanged.addListener((updates, area) => {
    if (area !== "local" || (!updates[storageKey] && !updates[enabledKey])) return;
    if (updates[storageKey]) {
      changed.add(storageKey);
      shortcut = updates[storageKey].newValue || "";
    }
    if (updates[enabledKey]) {
      changed.add(enabledKey);
      enabled = updates[enabledKey].newValue === true;
    }
    updateListeners();
  });
  browser.storage.local.get([storageKey, enabledKey]).then(result => {
    if (!changed.has(storageKey)) shortcut = result[storageKey] || "";
    if (!changed.has(enabledKey)) enabled = result[enabledKey] === true;
    updateListeners();
  }).catch(() => {});
})();
