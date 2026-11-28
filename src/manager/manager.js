/**
 * manager.js - Dashboard for Visual Tab Manager
 */

const { normalizeLanguage, normalizeTheme, t: translate, applyTranslations } = globalThis.VTM_UI;
const { indexTabs } = globalThis.VTM_THUMBNAIL_TABS;

const VIEW_SETTINGS_KEY = "vtm_view_settings";

const state = {
  activeView: "manager",
  sourceWindowId: null,
  currentHostname: null,
  allThumbnails: [],
  filteredThumbnails: [],
  tabIndex: indexTabs([]),
  pageSize: 40,
  cardSize: 240,
  page: 0,
  searchQuery: "",
  theme: "mrrobot",
  language: "en",
  closedTabTTL: 1800000,
  captureDelay: 100,
  backgroundCaptureEnabled: false,
  hideCardInfoUntilHover: false,
  vtm2CollapsePinned: false,
  vtm2PreviewModifierOnly: false,
  vtm2PreviewModifier: "Shift",
  vtm2CycleModifier: "Control"
};

const PAGE_SIZE_LIMITS = Object.freeze({ min: 1, max: 1000, fallback: 40 });
const CAPTURE_DELAY_LIMITS = Object.freeze({ min: 0, max: 300000, fallback: 100 });
const CLOSED_TAB_TTL_MINUTES_LIMITS = Object.freeze({ min: 0, max: 525600, fallback: 30 });
const CARD_SIZE_OPTIONS = Object.freeze([180, 240, 300, 360]);
const MANAGER_POPUP_GUARD_INTERVAL_MS = 2000;
let thumbnailsRefreshTimer = null;
let thumbnailsLoadPromise = null;
let thumbnailsRefreshRevision = 0;
let openTabsRequestId = 0;
const MAX_CARD_IMAGE_READS = 4;
const cardImages = new Map();
const queuedCardImages = new Set();
const savingViewPreferences = new Set();
let cardImageObserver;
let activeCardReads = 0;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => document.querySelectorAll(selector);

const dom = {
  navTabs: $$(".nav-tab"),
  tabContents: $$(".tab-content"),
  hostSelect: $("#hostSelect"),
  searchInput: $("#searchInput"),
  searchClear: $("#searchClear"),
  tabsCounter: $("#tabsCounter"),
  tabsVisible: $("#tabsVisible"),
  tabsTotal: $("#tabsTotal"),
  btnRefresh: $("#btnRefresh"),
  btnClearThumbs: $("#btnClearThumbs"),
  emptyState: $("#emptyState"),
  noTabsState: $("#noTabsState"),
  noTabsDomain: $("#noTabsDomain"),
  grid: $("#thumbnailsGrid"),
  pagination: $("#pagination"),
  btnLoadMore: $("#btnLoadMore"),
  loadMoreCount: $("#loadMoreCount"),
  template: $("#thumbCardTemplate"),
  newHostname: $("#newHostname"),
  newSelector: $("#newSelector"),
  newKeyword: $("#newKeyword"),
  btnSaveSelector: $("#btnSaveSelector"),
  selectorsList: $("#selectorsList"),
  btnClearAllSel: $("#btnClearAllSelectors"),
  pageSizeSelect: $("#pageSizeSelect"),
  cardSizeSelect: $("#cardSizeSelect"),
  themeOptions: $$(".theme-option input"),
  languageSelect: $("#languageSelect"),
  closedTabTTL: $("#closedTabTTL"),
  captureDelay: $("#captureDelay"),
  autoCaptureStatus: $("#autoCaptureStatus"),
  btnRequestPermissions: $("#btnRequestPermissions"),
  backgroundCaptureToggle: $("#backgroundCaptureToggle"),
  hideCardInfoToggle: $("#hideCardInfoToggle"),
  vtm2CollapsePinned: $("#vtm2CollapsePinned"),
  vtm2PreviewModifierOnly: $("#vtm2PreviewModifierOnly"),
  vtm2PreviewModifier: $("#vtm2PreviewModifier"),
  vtm2CycleModifier: $("#vtm2CycleModifier"),
  toasts: $("#toastContainer")
};

async function init() {
  loadViewSettings();
  await loadRuntimeSettings();
  applyTheme();
  applyLocale();
  bindEvents();
  startPopupLifecycleGuard();
  applyManagerLocation();
}

function t(key, vars) {
  return translate(state.language, key, vars);
}

function applyManagerLocation() {
  const params = new URLSearchParams(window.location.hash.slice(1) || window.location.search);
  state.currentHostname = params.get("host") || null;
  const source = Number(params.get("sourceWindowId"));
  state.sourceWindowId = Number.isInteger(source) && source > 0 ? source : null;
  switchTab(params.get("tab"), false);
}

function loadViewSettings() {
  try {
    const settings = JSON.parse(localStorage.getItem(VIEW_SETTINGS_KEY) || "{}");
    state.pageSize = normalizeInteger(settings.pageSize, PAGE_SIZE_LIMITS);
    state.cardSize = normalizeCardSize(settings.cardSize);
  } catch {
    // Keep defaults.
  }

  syncSettingsInputs();
}

function saveViewSettings() {
  localStorage.setItem(VIEW_SETTINGS_KEY, JSON.stringify({
    pageSize: state.pageSize,
    cardSize: state.cardSize
  }));
}

async function loadRuntimeSettings() {
  try {
    const response = await browser.runtime.sendMessage({ type: "GET_SETTINGS" });
    if (response?.ok) {
      state.captureDelay = normalizeInteger(response.settings?.captureDelay, CAPTURE_DELAY_LIMITS);
      state.closedTabTTL = normalizeClosedTabTTL(response.settings?.closedTabTTL);
      state.theme = normalizeTheme(response.settings?.theme);
      state.language = normalizeLanguage(response.settings?.language);
      state.backgroundCaptureEnabled = response.settings?.backgroundCaptureEnabled === true;
      state.hideCardInfoUntilHover = response.settings?.hideCardInfoUntilHover === true;
      state.vtm2CollapsePinned = response.settings?.vtm2CollapsePinned === true;
      state.vtm2PreviewModifierOnly = response.settings?.vtm2PreviewModifierOnly === true;
      state.vtm2PreviewModifier = response.settings?.vtm2PreviewModifier ?? "Shift";
      state.vtm2CycleModifier = response.settings?.vtm2CycleModifier ?? "Control";
    }
  } catch {
    // Keep defaults when background settings are unavailable.
  }

  syncSettingsInputs();
}

function syncSettingsInputs() {
  dom.pageSizeSelect.value = String(state.pageSize);
  dom.cardSizeSelect.value = String(state.cardSize);
  dom.themeOptions.forEach(option => { option.checked = option.value === state.theme; });
  dom.languageSelect.value = state.language;
  dom.closedTabTTL.value = String(closedTabTTLToMinutes(state.closedTabTTL));
  dom.captureDelay.value = String(state.captureDelay);
  dom.backgroundCaptureToggle.checked = state.backgroundCaptureEnabled;
  dom.hideCardInfoToggle.checked = state.hideCardInfoUntilHover;
  dom.vtm2CollapsePinned.checked = state.vtm2CollapsePinned;
  dom.vtm2PreviewModifierOnly.checked = state.vtm2PreviewModifierOnly;
  dom.vtm2PreviewModifier.value = state.vtm2PreviewModifier;
  dom.vtm2PreviewModifier.disabled = savingViewPreferences.has("vtm2PreviewModifier") || !state.vtm2PreviewModifierOnly;
  dom.vtm2CycleModifier.value = state.vtm2CycleModifier;
  applyCardInfoPreference();
}

function applyCardInfoPreference() {
  document.body.classList.toggle("hide-card-info", state.hideCardInfoUntilHover);
}

function applyTheme() {
  document.body.classList.remove("dark", "light", "mrrobot");
  document.body.classList.add(state.theme);
}

function applyLocale() {
  document.documentElement.lang = state.language;
  document.title = t("manager.pageTitle");
  applyTranslations(document, state.language);
  if ($("#areaShortcutPicker").open) updateShortcutPicker();
}

function updateAutoCaptureStatus(enabled) {
  dom.autoCaptureStatus.textContent = enabled ? t("manager.accessGranted") : t("manager.accessRevoked");
  dom.autoCaptureStatus.classList.toggle("on", enabled);
  dom.autoCaptureStatus.classList.toggle("off", !enabled);
}

function setPermissionButtonState(hasPermission, enabled) {
  dom.btnRequestPermissions.dataset.has = hasPermission ? "true" : "false";
  dom.btnRequestPermissions.dataset.enabled = enabled ? "true" : "false";

  updateAutoCaptureStatus(enabled);
  dom.backgroundCaptureToggle.disabled = !enabled;

  if (enabled) {
    dom.btnRequestPermissions.textContent = t("manager.revoke");
    dom.btnRequestPermissions.className = "btn btn-danger";
  } else {
    dom.btnRequestPermissions.textContent = t("manager.allow");
    dom.btnRequestPermissions.className = "btn btn-primary";
  }
}

async function syncPermissionControls() {
  try {
    const [hasPermission, settingsResponse] = await Promise.all([
      browser.permissions.contains({ origins: ["<all_urls>"] }).catch(() => false),
      browser.runtime.sendMessage({ type: "GET_SETTINGS" }).catch(() => ({ ok: false }))
    ]);

    const enabled = Boolean(
      hasPermission &&
      settingsResponse?.ok &&
      settingsResponse.settings?.autoCaptureEnabled
    );

    setPermissionButtonState(hasPermission, enabled);
  } catch {
    dom.btnRequestPermissions.textContent = t("manager.checking");
  }
}

async function fetchOpenTabs() {
  const requestId = ++openTabsRequestId;
  try {
    const tabs = await browser.tabs.query({});
    if (requestId !== openTabsRequestId) return;
    state.tabIndex = indexTabs(tabs);
  } catch {
    if (requestId !== openTabsRequestId) return;
    state.tabIndex = indexTabs([]);
  }
}

async function closePopupWithoutBrowserWindows() {
  try {
    const currentWindow = await browser.windows.getCurrent();
    if (currentWindow?.type !== "popup") return;

    const windows = await browser.windows.getAll({ populate: false });
    const hasNormalWindows = windows.some((windowInfo) => windowInfo.type === "normal");

    if (!hasNormalWindows) {
      window.close();
    }
  } catch {
    // Ignore transient browser shutdown errors.
  }
}

function startPopupLifecycleGuard() {
  closePopupWithoutBrowserWindows();
  browser.windows.onRemoved.addListener(closePopupWithoutBrowserWindows);
  window.setInterval(closePopupWithoutBrowserWindows, MANAGER_POPUP_GUARD_INTERVAL_MS);
}

function bindEvents() {
  bindBackupControls();
  browser.runtime.onMessage.addListener(onThumbnailsChanged);
  window.addEventListener("hashchange", applyManagerLocation);
  for (const type of ["keydown", "keyup"]) {
    window.addEventListener(type, (event) => {
      if (state.activeView !== "vtm2") return;
      const frame = $("#tab-vtm2").firstElementChild;
      frame?.contentWindow?.postMessage({
        type: "vtm2-preview-key", phase: type, key: event.key, repeat: event.repeat
      }, window.location.origin);
    });
  }
  bindAreaShortcut();
  document.addEventListener("visibilitychange", readQueuedCardImages);
  dom.navTabs.forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  dom.hostSelect.addEventListener("change", onHostChange);
  dom.searchInput.addEventListener("input", debounce(onSearch, 200));
  dom.searchClear.addEventListener("click", clearSearch);
  dom.btnRefresh.addEventListener("click", refreshFromDB);
  dom.btnClearThumbs.addEventListener("click", onClearThumbs);
  dom.btnLoadMore.addEventListener("click", () => {
    state.page += 1;
    renderPage();
  });
  dom.grid.addEventListener("click", onGridClick);

  const debouncedRefreshTabs = debounce(async () => {
    if (state.activeView !== "manager") return;
    const previous = state.tabIndex;
    await fetchOpenTabs();

    if (state.activeView === "manager" &&
        state.allThumbnails.some(thumb => previous.find(thumb)?.id !== state.tabIndex.find(thumb)?.id)) {
      applyFilter();
      renderPage();
      updateCounter();
    }
  }, 1000);

  browser.tabs.onCreated.addListener(debouncedRefreshTabs);
  browser.tabs.onRemoved.addListener(debouncedRefreshTabs);
  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === "complete" || changeInfo.url) {
      debouncedRefreshTabs();
    }
  });

  dom.btnSaveSelector.addEventListener("click", onSaveSelector);
  dom.btnClearAllSel.addEventListener("click", onClearAllSelectors);

  dom.pageSizeSelect.addEventListener("change", () => {
    state.pageSize = normalizeInteger(dom.pageSizeSelect.value, {
      ...PAGE_SIZE_LIMITS,
      fallback: state.pageSize
    });
    state.page = 0;
    syncSettingsInputs();
    saveViewSettings();
    renderPage();
  });

  dom.cardSizeSelect.addEventListener("change", () => {
    state.cardSize = normalizeCardSize(dom.cardSizeSelect.value);
    syncSettingsInputs();
    saveViewSettings();
    renderPage();
  });

  dom.themeOptions.forEach((option) => {
    option.addEventListener("change", async () => {
      if (!option.checked) return;
      state.theme = normalizeTheme(option.value);
      applyTheme();
      await saveRuntimeSetting("theme", state.theme);
      renderPage();
    });
  });

  dom.languageSelect.addEventListener("change", async () => {
    state.language = normalizeLanguage(dom.languageSelect.value);
    syncSettingsInputs();
    applyLocale();
    await saveRuntimeSetting("language", state.language);
    renderPage();
    updateCounter();
    if (document.getElementById("tab-settings").classList.contains("active")) {
      await loadSelectorsList();
    }
    await syncPermissionControls();
  });

  dom.closedTabTTL.addEventListener("change", onClosedTabTTLChange);

  dom.captureDelay.addEventListener("change", async () => {
    state.captureDelay = normalizeInteger(dom.captureDelay.value, {
      ...CAPTURE_DELAY_LIMITS,
      fallback: state.captureDelay
    });
    syncSettingsInputs();
    await saveRuntimeSetting("captureDelay", state.captureDelay);
    toast(t("manager.delaySaved"), "success");
  });

  dom.backgroundCaptureToggle.addEventListener("change", async () => {
    state.backgroundCaptureEnabled = dom.backgroundCaptureToggle.checked;
    await saveRuntimeSetting("backgroundCaptureEnabled", state.backgroundCaptureEnabled);
  });

  bindViewPreference("hideCardInfoUntilHover", dom.hideCardInfoToggle);
  bindViewPreference("vtm2CollapsePinned", dom.vtm2CollapsePinned);
  bindViewPreference("vtm2PreviewModifierOnly", dom.vtm2PreviewModifierOnly);
  bindViewPreference("vtm2PreviewModifier", dom.vtm2PreviewModifier, "value");
  bindViewPreference("vtm2CycleModifier", dom.vtm2CycleModifier, "value");

  dom.btnRequestPermissions.addEventListener("click", async () => {
    const hasPermission = dom.btnRequestPermissions.dataset.has === "true";
    const enabled = dom.btnRequestPermissions.dataset.enabled === "true";

    try {
      if (enabled) {
        const removed = await (hasPermission
          ? browser.permissions.remove({ origins: ["<all_urls>"] })
          : Promise.resolve(true));

        if (!removed) {
          toast(t("manager.permissionRemovedFailedToast"), "error");
          return;
        }

        await saveRuntimeSetting("autoCaptureEnabled", false);
        toast(t("manager.accessRevoked"), "success");
      } else {
        const granted = await (hasPermission
          ? Promise.resolve(true)
          : browser.permissions.request({ origins: ["<all_urls>"] }));

        if (!granted) {
          toast(t("manager.permissionNotGrantedToast"), "warning");
          return;
        }

        await saveRuntimeSetting("autoCaptureEnabled", true);
        toast(t("manager.permissionGrantedToast"), "success");
      }
    } catch {
      toast(t("manager.permissionChangeError"), "error");
    } finally {
      await syncPermissionControls();
    }
  });

}

function bindViewPreference(key, input, field = "checked") {
  input.addEventListener("change", async () => {
    if (savingViewPreferences.has(key)) return;
    const value = input[field];
    savingViewPreferences.add(key);
    input.disabled = true;
    try {
      const response = await browser.runtime.sendMessage({ type: "SAVE_SETTING", key, value });
      if (!response?.ok) throw new Error(response?.error || t("manager.settingsSaveFailed"));
      state[key] = response.settings?.[key] ?? value;
    } catch (error) {
      toast(t("common.errorPrefix") + error.message, "error");
    } finally {
      savingViewPreferences.delete(key);
      input[field] = state[key];
      input.disabled = false;
      dom.vtm2PreviewModifier.disabled = savingViewPreferences.has("vtm2PreviewModifier") || !state.vtm2PreviewModifierOnly;
      if (key === "hideCardInfoUntilHover") applyCardInfoPreference();
    }
  });
}

async function saveRuntimeSetting(key, value) {
  try {
    await browser.runtime.sendMessage({
      type: "SAVE_SETTING",
      key,
      value
    });
  } catch {
    // Ignore temporary runtime failures.
  }
}

async function onClosedTabTTLChange() {
  const value = minutesToClosedTabTTL(dom.closedTabTTL.value, state.closedTabTTL);
  dom.closedTabTTL.disabled = true;
  try {
    const response = await browser.runtime.sendMessage({ type: "SAVE_SETTING", key: "closedTabTTL", value });
    if (!response?.ok) throw new Error(response?.error || "Setting was not saved");
    state.closedTabTTL = normalizeClosedTabTTL(response.settings?.closedTabTTL ?? value);
    toast(t("manager.saved"), "success");
  } catch (error) {
    toast(t("common.errorPrefix") + error.message, "error");
  } finally {
    dom.closedTabTTL.disabled = false;
    syncSettingsInputs();
  }
}

function switchTab(id, updateLocation = true) {
  if (id !== "vtm2" && id !== "settings") id = "manager";
  if (updateLocation && state.activeView === id) return;
  state.activeView = id;
  dom.navTabs.forEach((tab) => {
    const active = tab.dataset.tab === id;
    tab.classList.toggle("active", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
  dom.tabContents.forEach((content) => content.classList.toggle("active", content.id === `tab-${id}`));
  document.body.classList.toggle("vtm2-view", id === "vtm2");

  if (updateLocation || window.location.search) {
    const params = new URLSearchParams({ tab: id });
    if (state.currentHostname) params.set("host", state.currentHostname);
    if (state.sourceWindowId) params.set("sourceWindowId", state.sourceWindowId);
    history.replaceState(null, "", `${window.location.pathname}#${params}`);
  }

  const vtm2Panel = $("#tab-vtm2");
  if (id === "vtm2") {
    const url = new URL(browser.runtime.getURL("manager2/manager2.html"));
    url.searchParams.set("embedded", "1");
    if (state.sourceWindowId) url.searchParams.set("sourceWindowId", state.sourceWindowId);
    if (vtm2Panel.firstElementChild?.src !== url.href) {
      const frame = document.createElement("iframe");
      frame.className = "vtm2-frame";
      frame.title = "VTM2";
      frame.src = url.href;
      vtm2Panel.replaceChildren(frame);
    }
  } else {
    vtm2Panel.replaceChildren();
  }

  if (id === "manager") {
    void loadAllThumbnails();
  } else {
    thumbnailsRefreshRevision++;
    clearTimeout(thumbnailsRefreshTimer);
    resetCardImages(false);
    dom.grid.replaceChildren();
    state.allThumbnails = [];
    state.filteredThumbnails = [];
    state.tabIndex = indexTabs([]);
  }
  if (id === "settings") {
    void loadSelectorsList();
    void syncPermissionControls();
    void loadAreaShortcut();
  }
}

function onThumbnailsChanged(message, sender) {
  if (state.activeView !== "manager" || message?.type !== "THUMBNAILS_CHANGED" ||
      sender?.id !== browser.runtime.id || sender.tab) return;
  thumbnailsRefreshRevision++;
  clearTimeout(thumbnailsRefreshTimer);
  thumbnailsRefreshTimer = setTimeout(() => {
    loadAllThumbnails();
  }, 100);
}

function loadAllThumbnails() {
  if (state.activeView !== "manager") return;
  thumbnailsRefreshRevision++;
  if (thumbnailsLoadPromise) return thumbnailsLoadPromise;

  thumbnailsLoadPromise = (async () => {
    try {
      let loadedRevision;
      do {
        loadedRevision = thumbnailsRefreshRevision;
        if (state.activeView !== "manager") return;
        clearTimeout(thumbnailsRefreshTimer);
        thumbnailsRefreshTimer = null;
        try {
          const [response] = await Promise.all([
            browser.runtime.sendMessage({ type: "GET_ALL_THUMBNAILS" }),
            fetchOpenTabs()
          ]);
          if (loadedRevision !== thumbnailsRefreshRevision) continue;
          if (!response?.ok || !Array.isArray(response.thumbnails)) {
            throw new Error(response?.error || "Thumbnails could not be loaded");
          }
          state.allThumbnails = response.thumbnails.sort((left, right) => (right.timestamp || 0) - (left.timestamp || 0));
          applyFilter();
          renderPage();
          updateCounter();
          await loadDomains();
        } catch (error) {
          if (loadedRevision !== thumbnailsRefreshRevision) continue;
          console.error("[VTM Manager] Load error:", error);
          toast(t("common.errorPrefix") + error.message, "error");
        }
      } while (loadedRevision !== thumbnailsRefreshRevision);
    } finally {
      thumbnailsLoadPromise = null;
    }
  })();
  return thumbnailsLoadPromise;
}

async function loadDomains() {
  const [selectorsResponse, rulesResponse] = await Promise.all([
    browser.runtime.sendMessage({ type: "GET_ALL_SELECTORS" }),
    browser.runtime.sendMessage({ type: "GET_ALL_RULES" })
  ]);

  if (!selectorsResponse?.ok || !rulesResponse?.ok) return;

  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = t("manager.allDomains");
  dom.hostSelect.replaceChildren(defaultOption);

  const hosts = new Set(Object.keys(selectorsResponse.data || {}));
  for (const rule of rulesResponse.rules || []) {
    hosts.add(rule.hostname);
  }
  for (const thumb of state.allThumbnails) {
    hosts.add(thumb.hostname);
  }
  if (state.currentHostname) hosts.add(state.currentHostname);

  [...hosts].sort().forEach((host) => {
    const option = document.createElement("option");
    option.value = host;
    option.textContent = host;
    dom.hostSelect.appendChild(option);
  });

  if (state.currentHostname) {
    dom.hostSelect.value = state.currentHostname;
  }
}

function onHostChange() {
  state.currentHostname = dom.hostSelect.value || null;
  state.page = 0;
  state.searchQuery = "";
  dom.searchInput.value = "";
  applyFilter();
  renderPage();
  updateCounter();
}

function applyFilter() {
  if (!state.currentHostname && !state.searchQuery) {
    state.filteredThumbnails = [...state.allThumbnails];
    return;
  }

  state.filteredThumbnails = state.allThumbnails.filter((thumb) => {
    const hostMatches = !state.currentHostname || thumb.hostname === state.currentHostname;
    const searchMatches = !state.searchQuery ||
      (thumb.title || "").toLowerCase().includes(state.searchQuery) ||
      (thumb.url || "").toLowerCase().includes(state.searchQuery);
    return hostMatches && searchMatches;
  });
}

function onSearch() {
  state.searchQuery = dom.searchInput.value.trim().toLowerCase();
  dom.searchClear.style.display = state.searchQuery ? "block" : "none";
  state.page = 0;
  applyFilter();
  renderPage();
  updateCounter();
}

function clearSearch() {
  dom.searchInput.value = "";
  dom.searchClear.style.display = "none";
  state.searchQuery = "";
  state.page = 0;
  applyFilter();
  renderPage();
  updateCounter();
}

function updateCounter() {
  dom.tabsCounter.style.display = state.filteredThumbnails.length || state.allThumbnails.length ? "flex" : "none";
  dom.tabsVisible.textContent = String(state.filteredThumbnails.length);
  dom.tabsTotal.textContent = String(state.allThumbnails.length);
}

async function refreshFromDB() {
  toast(t("manager.refreshing"));
  await loadAllThumbnails();
  toast(t("manager.dataRefreshed"), "success");
}

function resetCardImages(keepVisible = true) {
  const reusable = new Map();
  cardImageObserver?.disconnect();
  queuedCardImages.clear();
  for (const entry of cardImages.values()) {
    if (keepVisible && entry.visible && entry.pixels) reusable.set(entry.thumb.id, entry.pixels);
    entry.clear();
  }
  cardImages.clear();
  return reusable;
}

function onCardVisibility(changes) {
  for (const { target, isIntersecting } of changes) {
    const entry = cardImages.get(target);
    if (!entry) continue;
    entry.visible = isIntersecting;
    if (!isIntersecting) {
      queuedCardImages.delete(entry);
      entry.clear();
    } else if (!entry.image.hasAttribute("src")) {
      entry.loader.classList.remove("hidden");
      if (!entry.reading) queuedCardImages.add(entry);
    }
  }
  readQueuedCardImages();
}

function readQueuedCardImages() {
  if (document.hidden) return;
  for (const entry of queuedCardImages) {
    if (activeCardReads >= MAX_CARD_IMAGE_READS) break;
    queuedCardImages.delete(entry);
    if (entry.pixels) {
      entry.display(entry.pixels);
      continue;
    }
    void readCardImage(entry);
  }
}

async function readCardImage(entry) {
  const revision = thumbnailsRefreshRevision;
  activeCardReads++;
  entry.reading = true;
  try {
    const reply = await browser.runtime.sendMessage({ type: "GET_THUMBNAIL_IMAGE", id: entry.thumb.id });
    if (cardImages.get(entry.card) !== entry || !entry.visible) return;
    if (!reply?.ok || !reply.dataUrl || reply.imageRevision !== entry.thumb.imageRevision ||
        revision !== thumbnailsRefreshRevision) {
      entry.showError();
    } else if (document.hidden) {
      queuedCardImages.add(entry);
    } else {
      entry.display(reply);
    }
  } catch {
    if (cardImages.get(entry.card) === entry && entry.visible) entry.showError();
  } finally {
    entry.reading = false;
    activeCardReads--;
    readQueuedCardImages();
  }
}

function renderPage() {
  if (state.activeView !== "manager") return;
  const reusable = resetCardImages();
  dom.grid.replaceChildren();
  const renderedCount = Math.min((state.page + 1) * state.pageSize, state.filteredThumbnails.length);
  const items = state.filteredThumbnails.slice(0, renderedCount);
  const hasMore = renderedCount < state.filteredThumbnails.length;

  if (state.allThumbnails.length === 0) {
    showState("empty");
    return;
  }

  if (state.filteredThumbnails.length === 0) {
    showState("noTabs");
    dom.noTabsDomain.textContent = state.currentHostname || t("manager.selectedFilters");
    return;
  }

  showState("grid");

  items.forEach((thumb, index) => {
    dom.grid.appendChild(createCard(thumb, index, reusable.get(thumb.id)));
  });

  dom.grid.style.setProperty("--grid-card-size", `${state.cardSize}px`);

  if (hasMore) {
    dom.pagination.style.display = "flex";
    dom.loadMoreCount.textContent = `(${state.filteredThumbnails.length - renderedCount})`;
  } else {
    dom.pagination.style.display = "none";
  }
}

function createCard(thumb, index, previousPixels) {
  const fragment = dom.template.content.cloneNode(true);
  const card = fragment.querySelector(".thumb-card");
  const openTab = state.tabIndex.find(thumb);
  const isClosed = !openTab;

  card.dataset.id = thumb.id || "";
  card.dataset.url = thumb.url;
  card.dataset.hostname = thumb.hostname;
  card.style.animationDelay = `${(index % 20) * 0.03}s`;

  if (isClosed) {
    card.classList.add("closed");
  }

  const imageWrap = card.querySelector(".thumb-img-wrap");
  const image = card.querySelector(".thumb-img");
  const loader = card.querySelector(".thumb-loader");
  const placeholder = card.querySelector(".thumb-placeholder");
  const placeholderText = card.querySelector(".placeholder-text");
  const openButton = card.querySelector(".thumb-open-btn");
  const restoreButton = card.querySelector(".closed-restore-btn");
  const deleteButton = card.querySelector(".thumb-delete-btn");

  placeholderText.textContent = t("manager.blockNotFound");
  openButton.querySelector("span").textContent = t("manager.openTab");
  restoreButton.querySelector("span").textContent = t("manager.restore");
  deleteButton.title = t("manager.delete");

  if (state.hideCardInfoUntilHover) {
    card.tabIndex = 0;
    const actions = card.querySelector(".thumb-actions");
    actions.appendChild(isClosed ? restoreButton : openButton);
    actions.appendChild(deleteButton);
    card.addEventListener("keydown", (event) => {
      if (event.target !== card || !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      (isClosed ? restoreButton : openButton).click();
    });
  }

  const favicon = card.querySelector(".favicon");
  const defaultIcon = resolveFaviconUrl(thumb, openTab);
  favicon.src = defaultIcon;
  favicon.alt = thumb.hostname || "VTM";
  favicon.onerror = () => {
    favicon.onerror = null;
    favicon.src = buildFaviconDataUrl(thumb.hostname);
  };

  if (thumb.hasImage) {
    function reserveImageSize(width, height) {
      if (width > 0 && height > 0) {
        image.width = width;
        image.height = height;
        imageWrap.style.aspectRatio = `${width} / ${height}`;
        imageWrap.classList.add("sized-preview");
      }
    }
    reserveImageSize(thumb.imageWidth, thumb.imageHeight);
    loader.classList.add("hidden");
    const entry = {
      thumb, card, image, loader, reading: false, visible: false,
      pixels: previousPixels?.imageRevision === thumb.imageRevision ? previousPixels : null,
      display(pixels) {
        entry.pixels = pixels;
        placeholder.style.display = "none";
        if (pixels.favIconUrl) favicon.src = pixels.favIconUrl;
        image.src = pixels.dataUrl;
      },
      clear() {
        if (entry.pixels?.favIconUrl) favicon.src = defaultIcon;
        entry.pixels = null;
        image.removeAttribute("src");
        imageWrap.classList.remove("has-image");
        placeholder.style.display = "none";
        loader.classList.add("hidden");
      },
      showError() {
        entry.clear();
        placeholderText.textContent = t("manager.previewUnavailable");
        placeholder.style.display = "flex";
      }
    };
    image.onload = () => {
      if (!entry.pixels) return;
      reserveImageSize(image.naturalWidth, image.naturalHeight);
      loader.classList.add("hidden");
      imageWrap.classList.add("has-image");
    };
    image.onerror = () => { if (entry.pixels) entry.showError(); };
    cardImages.set(card, entry);
    cardImageObserver ??= new IntersectionObserver(onCardVisibility);
    cardImageObserver.observe(card);
  } else {
    loader.classList.add("hidden");
    placeholder.style.display = "flex";
  }

  const titleElement = card.querySelector(".thumb-title");
  const titleText = thumb.title || thumb.url;
  image.alt = titleText;
  titleElement.replaceChildren(createHighlightedFragment(titleText, state.searchQuery));

  const urlElement = card.querySelector(".thumb-url");
  try {
    urlElement.textContent = new URL(thumb.url).pathname.slice(0, 40) || "/";
  } catch {
    urlElement.textContent = thumb.url.slice(0, 40);
  }
  const containerMatch = /^firefox-container-(\d+)$/.exec(thumb.cookieStoreId || "");
  if (!thumb.cookieStoreId || containerMatch) {
    const context = containerMatch
      ? t("manager.containerNumber", { number: containerMatch[1] })
      : t("manager.unknownContainer");
    urlElement.textContent = `${context} · ${urlElement.textContent}`;
    urlElement.title = context;
  }

  deleteButton.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (!confirm(t("manager.deleteThumbnailConfirm"))) return;

    await browser.runtime.sendMessage({ type: "DELETE_THUMBNAIL", id: thumb.id || thumb.url });
    toast(t("manager.deleted"), "success");
    await loadAllThumbnails();
  });

  if (isClosed) {
    const closedOverlay = card.querySelector(".thumb-closed-overlay");
    closedOverlay.style.display = "flex";

    restoreButton.addEventListener("click", async (event) => {
      event.stopPropagation();
      restoreButton.disabled = true;

      try {
        const restored = await restoreThumbnail(thumb);
        if (!restored) return;
        if (thumb.cookieStoreId && !restored.linked) {
          toast(t("manager.restoredWithoutPreview"), "warning");
        } else {
          toast(t("manager.tabRestored"), "success");
        }
        await loadAllThumbnails();
      } catch (error) {
        toast(error.message || t("manager.restoreFailed"), "error");
      } finally {
        restoreButton.disabled = false;
      }
    });
  }

  return card;
}

async function restoreThumbnail(thumb) {
  const store = thumb.cookieStoreId;
  if (store && store !== "firefox-default" && !/^firefox-container-\d+$/.test(store)) {
    throw new Error(t("manager.containerUnavailable"));
  }
  if (!store && !confirm(t("manager.confirmUnknownContainer", { url: thumb.url }))) return null;
  const options = { url: thumb.url, active: true };
  if (store && store !== "firefox-default") {
    // Firefox requires a user gesture for request(). Do not await any other API first.
    const granted = await browser.permissions.request({ permissions: ["cookies"] });
    if (!granted) throw new Error(t("manager.containerPermission"));
    options.cookieStoreId = store;
  }
  const windows = await browser.windows.getAll({ windowTypes: ["normal"] });
  const target = windows.find(win => !win.incognito && win.focused) || windows.find(win => !win.incognito);
  if (!target) throw new Error(t("manager.normalWindowRequired"));
  options.windowId = target.id;
  let tab;
  try {
    tab = await browser.tabs.create(options);
  } catch (error) {
    if (options.cookieStoreId) throw new Error(t("manager.containerUnavailable"));
    throw error;
  }
  await browser.windows.update(target.id, { focused: true }).catch(() => {});
  let linked = false;
  if (store && await waitForRestoreUrl(tab, thumb.url)) {
    // The background verifies the current URL and container before rebinding.
    const reply = await browser.runtime.sendMessage({ type: "TOUCH_THUMBNAIL", id: thumb.id, restoredTabId: tab.id })
      .catch(() => null);
    linked = reply?.ok === true;
  }
  return { linked };
}

function waitForRestoreUrl(tab, url) {
  // Firefox may return a new tab at about:blank before its first navigation.
  const initialBlank = value => !value || value === "about:blank";
  if (tab.url === url || !initialBlank(tab.url)) return Promise.resolve(tab.url === url);

  return new Promise(resolve => {
    function finish(matched) {
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.onRemoved.removeListener(onRemoved);
      window.clearTimeout(timer);
      resolve(matched);
    }
    function check(currentUrl) {
      if (currentUrl === url || !initialBlank(currentUrl)) finish(currentUrl === url);
    }
    function onUpdated(id, change) {
      if (id === tab.id && change.url) check(change.url);
    }
    function onRemoved(id) {
      if (id === tab.id) finish(false);
    }
    const timer = window.setTimeout(() => finish(false), 10000);
    browser.tabs.onUpdated.addListener(onUpdated);
    browser.tabs.onRemoved.addListener(onRemoved);
    // Subscribe before reading so a quick navigation cannot be missed.
    browser.tabs.get(tab.id).then(current => check(current.url), () => finish(false));
  });
}

function showState(which) {
  dom.emptyState.style.display = which === "empty" ? "flex" : "none";
  dom.noTabsState.style.display = which === "noTabs" ? "flex" : "none";
  dom.grid.style.display = which === "grid" ? "block" : "none";
  dom.pagination.style.display = "none";
  dom.tabsCounter.style.display = which === "grid" ? "flex" : "none";
}

async function onGridClick(event) {
  if (event.target.closest(".thumb-delete-btn")) return;
  if (event.target.closest(".closed-restore-btn")) return;

  const card = event.target.closest(".thumb-card");
  if (!card) return;
  if (state.hideCardInfoUntilHover && event.pointerType === "touch" && !event.target.closest(".thumb-info")) {
    card.focus({ preventScroll: true });
    return;
  }
  if (card.classList.contains("closed")) return;

  const thumb = state.allThumbnails.find(item => item.id === card.dataset.id);
  if (!thumb) return;
  try {
    const target = indexTabs(await browser.tabs.query({})).find(thumb);
    if (!target) {
      await loadAllThumbnails();
      toast(t("manager.tabChanged"), "warning");
      return;
    }
    await browser.tabs.update(target.id, { active: true });
    await browser.windows.update(target.windowId, { focused: true });
    toast(t("manager.switchedToTab"), "success");
  } catch (error) {
    toast(t("common.errorPrefix") + error.message, "error");
  }
}

async function onClearThumbs() {
  const target = state.currentHostname || t("manager.allDomainsTarget");
  if (!confirm(t("manager.deleteThumbnailsConfirm", { target }))) return;

  if (!state.currentHostname) {
    await browser.runtime.sendMessage({ type: "CLEAR_ALL_THUMBNAILS" });
  } else {
    const thumbnails = state.allThumbnails.filter((thumb) => thumb.hostname === state.currentHostname);
    for (const thumb of thumbnails) {
      await browser.runtime.sendMessage({ type: "DELETE_THUMBNAIL", id: thumb.id || thumb.url });
    }
  }

  toast(t("manager.deleteThumbnailsDone", { target }), "success");
  await refreshFromDB();
}

async function loadSelectorsList() {
  const selectorsResponse = await browser.runtime.sendMessage({ type: "GET_ALL_SELECTORS" });
  const rulesResponse = await browser.runtime.sendMessage({ type: "GET_ALL_RULES" });

  if (!selectorsResponse?.ok || !rulesResponse?.ok) return;

  const map = new Map();

  for (const [host, selector] of Object.entries(selectorsResponse.data || {})) {
    map.set(host, { selector, keywords: [] });
  }

  for (const rule of rulesResponse.rules || []) {
    if (!map.has(rule.hostname)) {
      map.set(rule.hostname, { selector: "", keywords: [] });
    }
    map.get(rule.hostname).keywords.push(rule.keyword);
  }

  if (map.size === 0) {
    dom.selectorsList.replaceChildren(createEmptyStateElement(t("manager.noDomainSettingsConfigured")));
    return;
  }

  const entries = [...map.entries()].sort((left, right) => left[0].localeCompare(right[0]));
  const fragment = document.createDocumentFragment();

  entries.forEach(([host, data]) => {
    fragment.appendChild(createSelectorListItem(host, data));
  });

  dom.selectorsList.replaceChildren(fragment);

  dom.selectorsList.onclick = async (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;

    const item = button.closest(".item");
    const host = item.dataset.host;
    const data = map.get(host);

    if (button.dataset.action === "edit") {
      dom.newHostname.value = host;
      dom.newSelector.value = data.selector;
      dom.newKeyword.value = data.keywords.join(", ");
      dom.newHostname.focus();
      return;
    }

    if (!confirm(t("manager.deleteDomainSettingsConfirm", { host }))) return;

    await browser.runtime.sendMessage({ type: "DELETE_DOMAIN_CONFIG", hostname: host });
    toast(t("manager.deleted"), "success");
    await loadSelectorsList();
    await loadDomains();
  };
}

async function onSaveSelector() {
  const host = dom.newHostname.value.trim();
  const selector = dom.newSelector.value.trim();
  const keywords = dom.newKeyword.value.trim();

  if (!host) {
    toast(t("manager.hostRequired"), "warning");
    return;
  }

  if (!selector && !keywords) {
    toast(t("manager.selectorOrKeywordRequired"), "warning");
    return;
  }

  const response = await browser.runtime.sendMessage({
    type: "SAVE_DOMAIN_CONFIG",
    hostname: host,
    selector,
    keywords
  });

  if (!response?.ok) {
    toast(t("common.errorPrefix") + (response?.error || "unknown"), "error");
    return;
  }

  toast(t("manager.saved"), "success");
  dom.newHostname.value = "";
  dom.newSelector.value = "";
  dom.newKeyword.value = "";
  await loadSelectorsList();
  await loadDomains();
}

async function onClearAllSelectors() {
  if (!confirm(t("manager.clearAllDomainSettingsConfirm"))) return;

  const response = await browser.runtime.sendMessage({ type: "CLEAR_ALL_DOMAIN_CONFIGS" });
  if (!response?.ok) {
    toast(t("common.errorPrefix") + (response?.error || "unknown"), "error");
    return;
  }

  toast(t("manager.cleared"), "success");
  await loadSelectorsList();
  await loadDomains();
}

function escapeXml(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function buildFaviconDataUrl(hostname) {
  const palettes = {
    dark: { background: "#13142a", foreground: "#7c4dff", border: "#4f8ef7" },
    light: { background: "#f5f6fd", foreground: "#3a7bd5", border: "#bfd0f5" },
    mrrobot: { background: "#111111", foreground: "#ef4444", border: "#b91c1c" }
  };

  const palette = palettes[state.theme] || palettes.mrrobot;
  const letter = escapeXml(String(hostname || "V").trim().charAt(0).toUpperCase() || "V");
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
      <rect x="0.5" y="0.5" width="15" height="15" rx="4" fill="${palette.background}" stroke="${palette.border}" />
      <text x="8" y="11" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="8" font-weight="700" fill="${palette.foreground}">${letter}</text>
    </svg>
  `.trim();

  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function resolveFaviconUrl(thumb, openTab) {
  if (thumb.favIconUrl) return thumb.favIconUrl;

  if (openTab?.favIconUrl) return openTab.favIconUrl;

  return buildFaviconDataUrl(thumb.hostname);
}

function normalizeInteger(value, options = {}) {
  const {
    min = Number.MIN_SAFE_INTEGER,
    max = Number.MAX_SAFE_INTEGER,
    fallback = 0
  } = options;

  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeCardSize(value) {
  const parsed = parseInt(value, 10);
  return CARD_SIZE_OPTIONS.includes(parsed) ? parsed : 240;
}

function normalizeClosedTabTTL(value) {
  const fallback = CLOSED_TAB_TTL_MINUTES_LIMITS.fallback * 60000;
  const parsed = parseInt(value, 10);

  if (!Number.isFinite(parsed)) return fallback;
  if (parsed <= 0) return 0;

  return parsed;
}

function closedTabTTLToMinutes(value) {
  if (!value || value <= 0) return 0;
  return Math.max(1, Math.round(value / 60000));
}

function minutesToClosedTabTTL(value, fallbackMilliseconds = 1800000) {
  const fallbackMinutes = closedTabTTLToMinutes(fallbackMilliseconds);
  const minutes = normalizeInteger(value, {
    ...CLOSED_TAB_TTL_MINUTES_LIMITS,
    fallback: fallbackMinutes
  });

  return minutes === 0 ? 0 : minutes * 60000;
}

function debounce(fn, milliseconds) {
  let timeoutId;
  return (...args) => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => fn(...args), milliseconds);
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createHighlightedFragment(text, query) {
  const fragment = document.createDocumentFragment();
  const normalizedText = String(text ?? "");
  const normalizedQuery = String(query ?? "");

  if (!normalizedQuery) {
    fragment.appendChild(document.createTextNode(normalizedText));
    return fragment;
  }

  const matcher = new RegExp(`(${escapeRegExp(normalizedQuery)})`, "gi");
  const parts = normalizedText.split(matcher);

  parts.forEach((part) => {
    if (!part) return;

    if (part.toLowerCase() === normalizedQuery.toLowerCase()) {
      const mark = document.createElement("mark");
      mark.textContent = part;
      fragment.appendChild(mark);
      return;
    }

    fragment.appendChild(document.createTextNode(part));
  });

  return fragment;
}

function createEmptyStateElement(message) {
  const element = document.createElement("div");
  element.className = "items-empty";
  element.textContent = message;
  return element;
}

function createSelectorListItem(host, data) {
  const item = document.createElement("div");
  item.className = "item";
  item.dataset.host = host;

  const hostElement = document.createElement("span");
  hostElement.className = "item-host";
  hostElement.style.flex = "1";
  hostElement.textContent = host;

  const selectorElement = document.createElement("code");
  selectorElement.className = "item-value";
  selectorElement.style.flex = "2";
  selectorElement.textContent = data.selector;

  const keywordsElement = document.createElement("span");
  keywordsElement.className = "item-value";
  keywordsElement.style.flex = "1";
  keywordsElement.style.color = "var(--text-muted)";
  keywordsElement.style.fontSize = "12px";
  keywordsElement.textContent = data.keywords.join(", ");

  const actions = document.createElement("div");
  actions.className = "item-actions";

  const editButton = document.createElement("button");
  editButton.type = "button";
  editButton.className = "btn-icon-sm";
  editButton.dataset.action = "edit";
  editButton.title = t("manager.edit");
  editButton.textContent = t("manager.edit");

  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.className = "btn-icon-sm danger";
  deleteButton.dataset.action = "delete";
  deleteButton.title = t("manager.delete");
  deleteButton.textContent = t("manager.delete");

  actions.append(editButton, deleteButton);
  item.append(hostElement, selectorElement, keywordsElement, actions);

  return item;
}

function toast(message, type = "") {
  const element = document.createElement("div");
  element.className = "toast" + (type ? ` ${type}` : "");
  element.textContent = message;
  dom.toasts.appendChild(element);

  setTimeout(() => {
    element.classList.add("removing");
    setTimeout(() => element.remove(), 200);
  }, 3000);
}

const AREA_CAPTURE_COMMAND = "capture-area";
const AREA_PAGE_KEY = "vtm_area_page_shortcut";
const AREA_PAGE_ENABLED_KEY = "vtm_area_page_shortcut_enabled";
let areaShortcutChanging = false;

function bindAreaShortcut() {
  const input = $("#areaShortcut");
  let modifierShortcut = null;
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab" || event.key === "Escape") {
      modifierShortcut = null;
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    const { fromEvent, modifierKeys } = globalThis.VTM_AREA_SHORTCUT;
    const shortcut = fromEvent(event, navigator.platform.startsWith("Mac"));
    modifierShortcut = modifierKeys.has(event.key) ? shortcut : null;
    if (modifierShortcut) return;
    if (shortcut) void saveAreaShortcut(shortcut);
    else $("#areaShortcutStatus").textContent = t("manager.areaShortcutInvalid");
  });
  input.addEventListener("keyup", (event) => {
    if (!modifierShortcut || !globalThis.VTM_AREA_SHORTCUT.modifierKeys.has(event.key)) return;
    const shortcut = modifierShortcut;
    modifierShortcut = null;
    void saveAreaShortcut(shortcut);
  });
  input.addEventListener("blur", () => { modifierShortcut = null; });
  $("#clearAreaShortcut").addEventListener("click", () => void saveAreaShortcut(""));
  $("#areaShortcutPicker").addEventListener("toggle", (event) => {
    if (event.currentTarget.open) updateShortcutPicker();
  });
  $("#areaShortcutKey").addEventListener("change", () => syncShortcutModifiers());
  $("#applyAreaShortcut").addEventListener("click", () => {
    const key = $("#areaShortcutKey").value;
    const modifiers = $("#areaShortcutModifiers").value.split("+").filter(Boolean);
    const shortcut = globalThis.VTM_AREA_SHORTCUT.combine(key, modifiers);
    if (shortcut) void saveAreaShortcut(shortcut);
  });
  browser.commands?.onChanged?.addListener(({ name }) => {
    if (name === AREA_CAPTURE_COMMAND && state.activeView === "settings") void loadAreaShortcut();
  });
  browser.storage?.onChanged?.addListener((changes, area) => {
    if (state.activeView === "settings" && area === "local" && (changes[AREA_PAGE_KEY] || changes[AREA_PAGE_ENABLED_KEY])) {
      void loadAreaShortcut();
    }
  });
}

function updateShortcutPicker() {
  const keys = $("#areaShortcutKey");
  const modifiers = $("#areaShortcutModifiers");
  if (!keys.options.length) {
    const { navigation, mediaKeys } = globalThis.VTM_AREA_SHORTCUT;
    const modifierKeys = navigator.platform.startsWith("Mac")
      ? ["MacCtrl", "Alt", "Command", "Shift"] : ["Ctrl", "Alt", "Meta", "Shift"];
    const groups = {
      areaShortcutLetters: Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"),
      areaShortcutFunctions: Array.from({ length: 24 }, (_, index) => `F${index + 1}`),
      areaShortcutNavigation: [...navigation, "Enter", "Escape", "Backspace", "Tab", "Minus", "Equal", "BracketLeft", "BracketRight", "Semicolon", "Quote", "Slash", "Backslash", "Backquote"],
      areaShortcutMedia: mediaKeys,
      areaShortcutModifiers: modifierKeys
    };
    for (const [label, values] of Object.entries(groups)) {
      const group = document.createElement("optgroup");
      group.dataset.category = label;
      for (const key of values) group.append(new Option(key, key));
      keys.append(group);
    }

    const combinations = modifierKeys.reduce(
      (all, key) => [...all, ...all.map(combo => [...combo, key])], [[]]);
    for (const combo of combinations.sort((first, second) => first.length - second.length)) {
      const label = combo.join("+");
      modifiers.add(new Option(label, label));
    }
  }
  for (const group of keys.children) {
    if (group.dataset.category) group.label = t(`manager.${group.dataset.category}`);
  }
  modifiers.options[0].text = t("manager.areaShortcutNoModifiers");

  const parts = $("#areaShortcut").value.split("+");
  const currentKey = parts.pop();
  if (currentKey && !Array.from(keys.options).some(option => option.value === currentKey)) {
    keys.add(new Option(currentKey, currentKey));
  }
  keys.value = currentKey || "Y";
  const activeModifiers = Array.from(modifiers.options).find(option => {
    const combo = option.value.split("+").filter(Boolean);
    return combo.length === parts.length && combo.every(modifier => parts.includes(modifier));
  });
  modifiers.value = activeModifiers?.value ?? "";
  syncShortcutModifiers();
}

function syncShortcutModifiers() {
  const key = $("#areaShortcutKey").value;
  const modifiers = $("#areaShortcutModifiers");
  for (const option of modifiers.options) {
    option.disabled = !globalThis.VTM_AREA_SHORTCUT.combine(key, option.value.split("+").filter(Boolean));
  }
  if (modifiers.selectedOptions[0]?.disabled) {
    const fallback = Array.from(modifiers.options).find(option => !option.disabled);
    if (fallback) modifiers.value = fallback.value;
  }
}

async function loadAreaShortcut() {
  try {
    const [commands, settings] = await Promise.all([
      browser.commands.getAll(),
      browser.storage.local.get([AREA_PAGE_KEY, AREA_PAGE_ENABLED_KEY])
    ]);
    const pageShortcut = settings[AREA_PAGE_KEY];
    $("#areaShortcut").value = pageShortcut || commands.find(command => command.name === AREA_CAPTURE_COMMAND)?.shortcut || "";
    $("#areaShortcutScope").textContent = pageShortcut
      ? t(settings[AREA_PAGE_ENABLED_KEY] ? "manager.areaShortcutPageOnly" : "manager.areaShortcutPageInactive")
      : "";
    if ($("#areaShortcutPicker").open) updateShortcutPicker();
  } catch {
    $("#areaShortcutStatus").textContent = t("manager.areaShortcutError");
    return false;
  }
  return true;
}

async function saveAreaShortcut(shortcut) {
  if (areaShortcutChanging) return;
  areaShortcutChanging = true;
  const status = $("#areaShortcutStatus");
  try {
    const pageShortcut = shortcut && !globalThis.VTM_AREA_SHORTCUT.isNative(shortcut);
    if (pageShortcut) {
      if (!await browser.permissions.request({ origins: ["<all_urls>"] })) {
        status.textContent = t("manager.areaShortcutPermissionDenied");
        return;
      }
      await setPageShortcut(shortcut);
    } else {
      const commands = await browser.commands.getAll();
      const previous = commands.find(command => command.name === AREA_CAPTURE_COMMAND)?.shortcut || "";
      await browser.commands.update({ name: AREA_CAPTURE_COMMAND, shortcut });
      try {
        await setPageShortcut("");
      } catch (error) {
        await browser.commands.update({ name: AREA_CAPTURE_COMMAND, shortcut: previous });
        throw error;
      }
    }
    if (await loadAreaShortcut()) {
      status.textContent = t(shortcut ? "manager.areaShortcutSaved" : "manager.areaShortcutCleared");
    }
  } catch {
    status.textContent = t("manager.areaShortcutError");
  } finally {
    areaShortcutChanging = false;
  }
}

async function setPageShortcut(shortcut) {
  const reply = await browser.runtime.sendMessage({ type: "SET_AREA_PAGE_SHORTCUT", shortcut });
  if (!reply?.ok) throw new Error(reply?.error || "Could not save page shortcut");
}

function bindBackupControls() {
  const fileInput = $("#backupFile");
  $("#exportBackup").addEventListener("click", () => void runBackupOperation());
  $("#importBackup").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (file && confirm(t("manager.backupConfirm"))) void runBackupOperation(file);
  });
}

async function runBackupOperation(file = null) {
  const exportButton = $("#exportBackup");
  const importButton = $("#importBackup");
  const status = $("#backupStatus");
  if (exportButton.disabled) return;
  exportButton.disabled = importButton.disabled = true;
  status.textContent = t(file ? "manager.backupImporting" : "manager.backupExporting");
  try {
    const reply = await browser.runtime.sendMessage(file
      ? { type: "IMPORT_BACKUP", file }
      : { type: "EXPORT_BACKUP", viewSettings: { pageSize: state.pageSize, cardSize: state.cardSize } });
    if (!reply?.ok) {
      if (reply?.code === "InvalidBackupError") status.textContent = t("manager.backupInvalid");
      else if (reply?.code === "ThumbnailQuotaError") status.textContent = t("common.thumbnailQuota");
      else throw new Error(reply?.error || "Visual Tab Manager");
      return;
    }
    if (file) {
      state.pageSize = reply.viewSettings.pageSize;
      state.cardSize = reply.viewSettings.cardSize;
      state.page = 0;
      saveViewSettings();
      await loadRuntimeSettings();
      applyTheme();
      applyLocale();
      if (state.activeView === "settings") {
        await Promise.all([loadSelectorsList(), syncPermissionControls(), loadAreaShortcut()]);
      }
      status.textContent = t("manager.backupImported", reply);
    } else {
      const url = URL.createObjectURL(reply.file);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `vtm-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      status.textContent = t("manager.backupDownloaded");
    }
  } catch (error) {
    status.textContent = t("manager.backupError", { error: error.message });
  } finally {
    exportButton.disabled = importButton.disabled = false;
  }
}

init();
