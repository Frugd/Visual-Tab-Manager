(() => {
  "use strict";

  const { normalizeLanguage, normalizeTheme, t: translate, applyTranslations } = globalThis.VTM_UI;
  const { indexTabs } = globalThis.VTM_THUMBNAIL_TABS;
  const MANAGER_PAGES = new Set(["manager/manager.html", "manager2/manager2.html"].map(path => browser.runtime.getURL(path)));
  const AUTO_SCROLL_EDGE = 54;
  const AUTO_SCROLL_SPEED = 15;
  const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);
  let thumbnailsRefreshTimer = null;
  let thumbnailsLoadPromise = null;
  let thumbnailsRefreshRevision = 0;
  let tabsLoadRequestId = 0;
  let hoverImage = null;
  let hoverReadPending = false;

  const state = {
    tabs: [],
    visualTabs: [],
    thumbnails: [],
    tabIndex: indexTabs([]),
    thumbnailsByTabId: new Map(),
    selected: new Set(),
    search: "",
    collapsed: { pinned: false, unpinned: false },
    modifierOnly: false,
    previewModifier: "Shift",
    cycleModifier: "Control",
    previewModifierDown: false,
    cycleArmed: false,
    language: "en",
    theme: "dark",
    targetWindowId: null,
    contextIds: [],
    contextTabId: null,
    urlStatusTabId: null,
    lastSelectedIndex: null,
    actionRunning: false,
    pointer: { x: 0, y: 0 },
    drag: {
      active: false,
      mode: "add",
      originIndex: null,
      lastIndex: null,
      baseSelection: new Set(),
      animationFrame: null
    },
    thumbnailTabId: null,
    thumbnailChoice: null,
    randomTabId: null,
    randomTimer: null,
    refreshTimer: null
  };

  const byId = (id) => document.getElementById(id);
  const dom = {
    searchInput: byId("searchInput"),
    searchClear: byId("searchClear"),
    selectionToolbar: byId("selectionToolbar"),
    selectedCount: byId("selectedCount"),
    btnRandom: byId("btnRandom"),
    btnBulkMenu: byId("btnBulkMenu"),
    btnCloseSelected: byId("btnCloseSelected"),
    scrollContainer: byId("scrollContainer"),
    emptyState: byId("emptyState"),
    emptyStateText: byId("emptyStateText"),
    pinnedSection: byId("pinnedSection"),
    pinnedHeader: byId("pinnedHeader"),
    pinnedCount: byId("pinnedCount"),
    pinnedRows: byId("pinnedRows"),
    unpinnedSection: byId("unpinnedSection"),
    unpinnedHeader: byId("unpinnedHeader"),
    unpinnedCount: byId("unpinnedCount"),
    unpinnedRows: byId("unpinnedRows"),
    contextLayer: byId("contextLayer"),
    contextMenu: byId("contextMenu"),
    menuPin: byId("menuPin"),
    menuMute: byId("menuMute"),
    menuUnload: byId("menuUnload"),
    menuMove: byId("menuMove"),
    menuMoveStart: byId("menuMoveStart"),
    menuMoveEnd: byId("menuMoveEnd"),
    menuCopy: byId("menuCopy"),
    copySeparator: byId("copySeparator"),
    moveMenuWrap: byId("moveMenuWrap"),
    thumbnailOverlay: byId("thumbnailOverlay"),
    tabUrlStatus: byId("tabUrlStatus"),
    thumbnailImage: byId("thumbnailImage"),
    thumbnailPosition: byId("thumbnailPosition"),
    randomToast: byId("randomToast"),
    randomClose: byId("randomClose"),
    randomTabButton: byId("randomTabButton"),
    randomTabTitle: byId("randomTabTitle"),
    randomTabUrl: byId("randomTabUrl"),
    toastContainer: byId("toastContainer"),
    rowTemplate: byId("tabRowTemplate")
  };

  function t(key, vars) {
    return translate(state.language, `manager2.${key}`, vars);
  }

  function applyTheme() {
    document.body.classList.remove("dark", "light", "mrrobot");
    document.body.classList.add(state.theme);
  }

  async function init() {
    const params = new URLSearchParams(window.location.search);
    const sourceWindowId = Number(params.get("sourceWindowId"));
    state.targetWindowId = Number.isInteger(sourceWindowId) && sourceWindowId > 0
      ? sourceWindowId
      : null;
    if (window.top === window) {
      const page = new URL(browser.runtime.getURL("manager/manager.html"));
      const route = new URLSearchParams({ tab: "vtm2" });
      if (state.targetWindowId !== null) route.set("sourceWindowId", String(state.targetWindowId));
      page.hash = route.toString();
      window.location.replace(page.href);
      return;
    }
    document.body.classList.toggle("embedded", params.get("embedded") === "1");

    try {
      const response = await browser.runtime.sendMessage({ type: "GET_SETTINGS" });
      const settings = response?.settings || {};
      state.language = normalizeLanguage(settings.language);
      state.theme = normalizeTheme(settings.theme);
      state.collapsed.pinned = settings.vtm2CollapsePinned === true;
      state.modifierOnly = settings.vtm2PreviewModifierOnly === true;
      if (MODIFIERS.has(settings.vtm2PreviewModifier)) state.previewModifier = settings.vtm2PreviewModifier;
      if (settings.vtm2CycleModifier === "None") state.cycleModifier = null;
      else if (MODIFIERS.has(settings.vtm2CycleModifier)) state.cycleModifier = settings.vtm2CycleModifier;
    } catch {
      state.language = "en";
    }

    applyTheme();
    document.documentElement.lang = state.language;
    document.title = t("pageTitle");
    applyTranslations(document, state.language);
    bindEvents();

    await Promise.all([loadThumbnails(), loadTabs()]);
    render();
    dom.searchInput.focus({ preventScroll: true });
    window.setInterval(updateTabTimes, 30000);
  }

  function bindEvents() {
    browser.runtime.onMessage.addListener(onThumbnailsChanged);
    window.addEventListener("message", (event) => {
      if (event.source !== window.parent || event.origin !== window.location.origin ||
          event.data?.type !== "vtm2-preview-key") return;
      if (event.data.phase === "keydown") previewKeyDown(event.data);
      if (event.data.phase === "keyup") handleKeyUp(event.data);
    });
    browser.storage?.onChanged?.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes.vtm_runtime_settings) return;
      const theme = normalizeTheme(changes.vtm_runtime_settings.newValue?.theme);
      if (theme === state.theme) return;
      state.theme = theme;
      applyTheme();
    });
    dom.thumbnailImage.addEventListener("load", () => {
      if (!dom.thumbnailOverlay.hidden) positionThumbnail(state.pointer.x, state.pointer.y);
    });

    dom.searchInput.addEventListener("input", () => {
      state.search = dom.searchInput.value;
      dom.searchClear.hidden = !state.search;
      state.lastSelectedIndex = null;
      render();
    });

    dom.searchClear.addEventListener("click", () => {
      dom.searchInput.value = "";
      state.search = "";
      dom.searchClear.hidden = true;
      state.lastSelectedIndex = null;
      render();
      dom.searchInput.focus();
    });

    dom.pinnedHeader.addEventListener("click", () => toggleSection("pinned"));
    dom.unpinnedHeader.addEventListener("click", () => toggleSection("unpinned"));
    dom.btnCloseSelected.addEventListener("click", () => {
      executeAction([...state.selected], closeTabs);
    });
    dom.btnRandom.addEventListener("click", pickRandomTab);
    dom.btnBulkMenu.addEventListener("click", () => {
      if (!state.selected.size) return;
      const rect = dom.btnBulkMenu.getBoundingClientRect();
      openContextMenu([...state.selected], [...state.selected][0], rect.left, rect.bottom + 5);
    });

    dom.contextLayer.addEventListener("mousedown", (event) => {
      if (event.target === dom.contextLayer) closeContextMenu();
    });
    dom.contextLayer.addEventListener("contextmenu", (event) => event.preventDefault());

    dom.menuPin.addEventListener("click", () => executeAction(state.contextIds, pinTabs));
    dom.menuMute.addEventListener("click", () => executeAction(state.contextIds, muteTabs));
    dom.menuUnload.addEventListener("click", () => executeAction(state.contextIds, unloadTabs));
    dom.menuMoveStart.addEventListener("click", () => executeAction(state.contextIds, (ids) => moveTabs(ids, "start")));
    dom.menuMoveEnd.addEventListener("click", () => executeAction(state.contextIds, (ids) => moveTabs(ids, "end")));
    dom.menuCopy.addEventListener("click", copyContextLink);

    dom.moveMenuWrap.addEventListener("mouseenter", openMoveSubmenu);
    dom.moveMenuWrap.addEventListener("mouseleave", closeMoveSubmenu);
    dom.menuMove.addEventListener("click", () => {
      if (dom.moveMenuWrap.classList.contains("open")) closeMoveSubmenu();
      else openMoveSubmenu();
    });

    dom.randomClose.addEventListener("click", hideRandomToast);
    dom.randomTabButton.addEventListener("click", () => {
      if (state.randomTabId != null) switchToTab(state.randomTabId);
      hideRandomToast();
    });

    document.addEventListener("mousemove", (event) => {
      state.pointer = { x: event.clientX, y: event.clientY };
    });
    document.addEventListener("mouseup", endDragSelection);
    window.addEventListener("blur", () => {
      state.previewModifierDown = false;
      endDragSelection();
      hideRowOverlays();
    });
    dom.scrollContainer.addEventListener("scroll", hideRowOverlays, { passive: true });
    document.addEventListener("visibilitychange", () => { if (document.hidden) hideRowOverlays(); });
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("keyup", handleKeyUp);

    browser.tabs.onCreated.addListener(scheduleTabsRefresh);
    browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (tabId === state.urlStatusTabId && changeInfo.url) hideRowUrl();
      if (tabId === state.thumbnailTabId && changeInfo.url) hideThumbnail();
      if (tab.windowId === state.targetWindowId || changeInfo.url) scheduleTabsRefresh();
    });
    browser.tabs.onRemoved.addListener((tabId) => {
      if (tabId === state.urlStatusTabId) hideRowUrl();
      if (tabId === state.thumbnailTabId) hideThumbnail();
      state.selected.delete(tabId);
      scheduleTabsRefresh();
    });
    browser.tabs.onMoved.addListener((tabId, moveInfo) => {
      if (moveInfo.windowId === state.targetWindowId) scheduleTabsRefresh();
    });
    browser.tabs.onActivated.addListener((activeInfo) => {
      if (activeInfo.windowId === state.targetWindowId) scheduleTabsRefresh();
    });
    browser.tabs.onAttached.addListener((tabId, attachInfo) => {
      if (attachInfo.newWindowId === state.targetWindowId) scheduleTabsRefresh();
    });
    browser.tabs.onDetached.addListener((tabId, detachInfo) => {
      if (tabId === state.urlStatusTabId) hideRowUrl();
      if (tabId === state.thumbnailTabId) hideThumbnail();
      if (detachInfo.oldWindowId === state.targetWindowId) scheduleTabsRefresh();
    });
    browser.windows.onRemoved.addListener((windowId) => {
      if (windowId !== state.targetWindowId) return;
      hideRowOverlays();
      state.targetWindowId = null;
      scheduleTabsRefresh();
    });
  }

  function previewKeyDown(event) {
    if (!MODIFIERS.has(event.key)) state.cycleArmed = false;
    if (event.key === state.previewModifier) {
      state.previewModifierDown = true;
      if (state.modifierOnly) refreshVisibleThumbnail();
    }
    if (event.key === state.cycleModifier && !event.repeat && state.thumbnailTabId !== null &&
        (!state.modifierOnly || state.previewModifierDown)) {
      state.cycleArmed = true;
    }
  }

  function handleKeyDown(event) {
    previewKeyDown(event);
    if (event.key === "Escape") {
      if (!dom.contextLayer.hidden) {
        closeContextMenu();
      } else {
        hideRowOverlays();
        hideRandomToast();
        setSelection(new Set());
      }
      return;
    }

    if (!(event.ctrlKey || event.metaKey) || event.code !== "KeyA") return;
    const activeTag = document.activeElement?.tagName?.toLowerCase();
    if (activeTag === "input" || activeTag === "textarea") return;

    event.preventDefault();
    setSelection(new Set(state.visualTabs.map(tab => tab.id)));
  }

  function handleKeyUp(event) {
    if (event.key === state.previewModifier) state.previewModifierDown = false;
    if (event.key === state.cycleModifier) {
      if (state.cycleArmed) {
        const images = state.thumbnailsByTabId.get(state.thumbnailTabId);
        if (images?.length > 1) {
          const current = Math.max(0, images.findIndex(image => image.id === state.thumbnailChoice));
          state.thumbnailChoice = images[(current + 1) % images.length].id;
        }
      }
      state.cycleArmed = false;
      refreshVisibleThumbnail();
    } else if (event.key === state.previewModifier && state.modifierOnly) {
      state.cycleArmed = false;
      refreshVisibleThumbnail();
    }
  }

  async function resolveTargetWindowId() {
    if (state.targetWindowId != null) {
      try {
        const targetWindow = await browser.windows.get(state.targetWindowId);
        if (targetWindow?.type === "normal") return targetWindow.id;
      } catch {
        state.targetWindowId = null;
      }
    }

    try {
      const lastFocused = await browser.windows.getLastFocused({ windowTypes: ["normal"] });
      if (lastFocused?.id != null) {
        state.targetWindowId = lastFocused.id;
        return lastFocused.id;
      }
    } catch {
      // No normal browser window is currently available.
    }

    return null;
  }

  async function loadTabs() {
    const requestId = ++tabsLoadRequestId;
    const targetWindowId = await resolveTargetWindowId();
    if (requestId !== tabsLoadRequestId) return;
    if (targetWindowId == null) {
      state.tabs = [];
      state.tabIndex = indexTabs([]);
      state.thumbnailsByTabId.clear();
      state.selected.clear();
      render();
      refreshVisibleThumbnail();
      return;
    }

    const tabs = await browser.tabs.query({});
    if (requestId !== tabsLoadRequestId || targetWindowId !== state.targetWindowId) return;
    state.tabIndex = indexTabs(tabs);
    state.thumbnailsByTabId = state.tabIndex.previews(state.thumbnails);
    state.tabs = tabs
      .filter(tab => tab.windowId === targetWindowId && !MANAGER_PAGES.has((tab.url || tab.pendingUrl || "").split(/[?#]/, 1)[0]))
      .map(normalizeTab)
      .sort((left, right) => left.index - right.index);

    const openIds = new Set(state.tabs.map(tab => tab.id));
    state.selected = new Set([...state.selected].filter(id => openIds.has(id)));
    if (!dom.contextLayer.hidden) updateContextMenuLabels();
    render();
    refreshVisibleThumbnail();
  }

  function normalizeTab(tab) {
    const url = tab.url || tab.pendingUrl || "";
    return {
      id: tab.id,
      windowId: tab.windowId,
      index: tab.index,
      title: tab.title || url || t("untitled"),
      url,
      favIconUrl: tab.favIconUrl || "",
      pinned: Boolean(tab.pinned),
      active: Boolean(tab.active),
      discarded: Boolean(tab.discarded),
      audible: Boolean(tab.audible),
      muted: Boolean(tab.mutedInfo?.muted),
      lastAccessed: Number(tab.lastAccessed) || 0
    };
  }

  function onThumbnailsChanged(message, sender) {
    if (message?.type !== "THUMBNAILS_CHANGED" || sender?.id !== browser.runtime.id || sender.tab) return;
    thumbnailsRefreshRevision++;
    window.clearTimeout(thumbnailsRefreshTimer);
    thumbnailsRefreshTimer = window.setTimeout(() => {
      loadThumbnails();
    }, 100);
  }

  function loadThumbnails() {
    thumbnailsRefreshRevision++;
    if (thumbnailsLoadPromise) return thumbnailsLoadPromise;

    thumbnailsLoadPromise = (async () => {
      try {
        let loadedRevision;
        do {
          loadedRevision = thumbnailsRefreshRevision;
          window.clearTimeout(thumbnailsRefreshTimer);
          thumbnailsRefreshTimer = null;
          try {
            const response = await browser.runtime.sendMessage({ type: "GET_ALL_THUMBNAILS" });
            if (loadedRevision !== thumbnailsRefreshRevision) continue;
            if (!response?.ok || !Array.isArray(response.thumbnails)) {
              throw new Error(response?.error || "Thumbnails could not be loaded");
            }
            state.thumbnails = response.thumbnails;
            state.thumbnailsByTabId = state.tabIndex.previews(state.thumbnails);
            render();
            refreshVisibleThumbnail();
          } catch (error) {
            if (loadedRevision !== thumbnailsRefreshRevision) continue;
            showActionError(error);
          }
        } while (loadedRevision !== thumbnailsRefreshRevision);
      } finally {
        thumbnailsLoadPromise = null;
      }
    })();
    return thumbnailsLoadPromise;
  }

  function refreshVisibleThumbnail() {
    const tab = getTab(state.thumbnailTabId);
    const images = tab && state.thumbnailsByTabId.get(tab.id);
    if (!images?.length) {
      hideThumbnail();
      return;
    }
    if (state.modifierOnly && !state.previewModifierDown) {
      clearHoverImage();
      return;
    }
    const index = Math.max(0, images.findIndex(image => image.id === state.thumbnailChoice));
    const thumbnail = images[index];
    dom.thumbnailImage.alt = t("thumbnailAlt", { title: tab.title });
    dom.thumbnailPosition.hidden = images.length < 2;
    dom.thumbnailPosition.textContent = `${index + 1}/${images.length}`;
    if (hoverImage?.tabId === tab.id && hoverImage.id === thumbnail.id &&
        hoverImage.revision === thumbnail.imageRevision) return;

    clearHoverImage();
    hoverImage = { tabId: tab.id, id: thumbnail.id, revision: thumbnail.imageRevision };
    if (!hoverReadPending) void loadHoverImage(hoverImage);
  }

  async function loadHoverImage(target) {
    hoverReadPending = true;
    try {
      const reply = await browser.runtime.sendMessage({ type: "GET_THUMBNAIL_IMAGE", id: target.id });
      if (hoverImage !== target) return;
      if (!reply?.ok) throw new Error(reply?.error || "Thumbnail could not be loaded");
      if (!reply.dataUrl || reply.imageRevision !== target.revision) return;
      dom.thumbnailImage.src = reply.dataUrl;
      dom.thumbnailOverlay.hidden = false;
      positionThumbnail(state.pointer.x, state.pointer.y);
    } catch (error) {
      if (hoverImage === target) showActionError(error);
    } finally {
      hoverReadPending = false;
      // While this read was pending the pointer may have crossed several rows.
      if (hoverImage && hoverImage !== target) void loadHoverImage(hoverImage);
    }
  }

  function scheduleTabsRefresh() {
    window.clearTimeout(state.refreshTimer);
    state.refreshTimer = window.setTimeout(() => {
      loadTabs().catch(showActionError);
    }, 70);
  }

  function render() {
    const query = state.search.trim().toLowerCase();
    const filtered = state.tabs.filter(tab => {
      if (!query) return true;
      return tab.title.toLowerCase().includes(query) || tab.url.toLowerCase().includes(query);
    });
    const pinned = filtered.filter(tab => tab.pinned);
    const unpinned = filtered.filter(tab => !tab.pinned);
    state.visualTabs = [...pinned, ...unpinned];

    if (state.lastSelectedIndex >= state.visualTabs.length) state.lastSelectedIndex = null;

    renderRows(dom.pinnedRows, pinned, 0);
    renderRows(dom.unpinnedRows, unpinned, pinned.length);
    updateSection("pinned", pinned.length);
    updateSection("unpinned", unpinned.length);

    const isEmpty = state.visualTabs.length === 0;
    dom.emptyState.hidden = !isEmpty;
    dom.emptyStateText.textContent = state.tabs.length === 0 ? t("noOpenTabs") : t("noResults");
    updateSelectionUI();
    if (state.thumbnailTabId !== null || state.urlStatusTabId !== null) {
      const row = document.elementFromPoint(state.pointer.x, state.pointer.y)?.closest(".tab-row");
      const rowId = row?.dataset.tabId;
      if (rowId !== String(state.thumbnailTabId)) hideThumbnail();
      if (rowId !== String(state.urlStatusTabId)) hideRowUrl();
    }
  }

  function renderRows(container, tabs, offset) {
    const rows = document.createDocumentFragment();
    for (const [index, tab] of tabs.entries()) {
      rows.appendChild(createRow(tab, offset + index));
    }
    container.replaceChildren(rows);
  }

  function createRow(tab, visualIndex) {
    const fragment = dom.rowTemplate.content.cloneNode(true);
    const row = fragment.querySelector(".tab-row");
    const selectionZone = fragment.querySelector(".selection-zone");
    const thumbnailMarker = fragment.querySelector(".thumbnail-marker");
    const favicon = fragment.querySelector(".tab-favicon");
    const faviconFallback = fragment.querySelector(".favicon-fallback");
    const soundButton = fragment.querySelector(".sound-toggle");
    const soundOnIcon = fragment.querySelector(".sound-on-icon");
    const soundOffIcon = fragment.querySelector(".sound-off-icon");
    const main = fragment.querySelector(".tab-main");
    const title = fragment.querySelector(".tab-title");
    const url = fragment.querySelector(".tab-url");
    const time = fragment.querySelector(".tab-time");
    const moreButton = fragment.querySelector(".more-action");
    const closeButton = fragment.querySelector(".close-action");

    row.dataset.tabId = String(tab.id);
    row.dataset.visualIndex = String(visualIndex);
    row.classList.toggle("is-selected", state.selected.has(tab.id));
    row.classList.toggle("is-discarded", tab.discarded);
    row.classList.toggle("is-active", tab.active);

    selectionZone.setAttribute("aria-label", `${t("selectTitle")}: ${tab.title}`);
    selectionZone.setAttribute("aria-checked", String(state.selected.has(tab.id)));

    title.textContent = tab.title;
    url.textContent = formatUrl(tab.url);
    time.textContent = formatLastAccessed(tab);
    main.setAttribute("aria-label", `${t("switchTitle")}: ${tab.title}`);
    moreButton.setAttribute("aria-label", `${t("moreTitle")}: ${tab.title}`);
    closeButton.setAttribute("aria-label", `${t("closeTitle")}: ${tab.title}`);

    thumbnailMarker.hidden = !state.thumbnailsByTabId.has(tab.id);

    if (tab.favIconUrl) {
      favicon.src = tab.favIconUrl;
      favicon.hidden = false;
      faviconFallback.hidden = true;
      favicon.onerror = () => {
        favicon.hidden = true;
        faviconFallback.hidden = false;
      };
    } else {
      favicon.hidden = true;
      faviconFallback.hidden = false;
    }

    const showSound = !tab.discarded && (tab.audible || tab.muted);
    soundButton.hidden = !showSound;
    soundButton.classList.toggle("is-muted", tab.muted);
    const soundLabel = t(tab.muted ? "unmuteTitle" : "muteTitle");
    soundButton.setAttribute("aria-label", `${soundLabel}: ${tab.title}`);
    soundOnIcon.hidden = tab.muted;
    soundOffIcon.hidden = !tab.muted;

    selectionZone.addEventListener("mousedown", (event) => {
      handleSelectionMouseDown(event, visualIndex, tab.id);
    });
    selectionZone.addEventListener("mouseenter", () => {
      if (state.drag.active) applyDragSelection(visualIndex);
    });
    selectionZone.addEventListener("keydown", (event) => {
      if (event.key !== " " && event.key !== "Enter") return;
      event.preventDefault();
      const next = new Set(state.selected);
      if (next.has(tab.id)) next.delete(tab.id);
      else next.add(tab.id);
      state.lastSelectedIndex = visualIndex;
      setSelection(next);
    });

    main.addEventListener("click", () => switchToTab(tab.id));
    main.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      switchToTab(tab.id);
    });

    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openRowContextMenu(tab.id, event.clientX, event.clientY);
    });
    row.addEventListener("mousedown", (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
    });
    row.addEventListener("auxclick", (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      hideThumbnail();
      const ids = state.selected.has(tab.id) ? [...state.selected] : [tab.id];
      executeAction(ids, closeTabs);
    });
    row.addEventListener("mouseenter", () => showRowUrl(tab));
    row.addEventListener("mousemove", (event) => {
      showRowUrl(tab);
      showThumbnail(event, tab);
    });
    row.addEventListener("mouseleave", hideRowOverlays);

    moreButton.addEventListener("click", (event) => {
      event.stopPropagation();
      const rect = moreButton.getBoundingClientRect();
      openRowContextMenu(tab.id, rect.left, rect.bottom + 5);
    });
    closeButton.addEventListener("click", (event) => {
      event.stopPropagation();
      executeAction([tab.id], closeTabs);
    });
    soundButton.addEventListener("click", (event) => {
      event.stopPropagation();
      executeAction([tab.id], muteTabs);
    });

    return fragment;
  }

  function updateSection(name, count) {
    const section = name === "pinned" ? dom.pinnedSection : dom.unpinnedSection;
    const header = name === "pinned" ? dom.pinnedHeader : dom.unpinnedHeader;
    const counter = name === "pinned" ? dom.pinnedCount : dom.unpinnedCount;
    const rows = name === "pinned" ? dom.pinnedRows : dom.unpinnedRows;
    const collapsed = state.collapsed[name] && !(name === "pinned" && state.search.trim());

    section.hidden = count === 0;
    counter.textContent = String(count);
    header.setAttribute("aria-expanded", String(!collapsed));
    rows.classList.toggle("collapsed", collapsed);
  }

  function toggleSection(name) {
    if (name === "pinned" && state.search.trim()) return;
    hideRowOverlays();
    state.collapsed[name] = !state.collapsed[name];
    const count = name === "pinned"
      ? state.visualTabs.filter(tab => tab.pinned).length
      : state.visualTabs.filter(tab => !tab.pinned).length;
    updateSection(name, count);
  }

  function updateSelectionUI() {
    const hasSelection = state.selected.size > 0;
    document.body.classList.toggle("has-selection", hasSelection);
    dom.selectionToolbar.hidden = !hasSelection;
    dom.selectedCount.textContent = t("selectedCount", { count: state.selected.size });

    document.querySelectorAll(".tab-row").forEach(row => {
      const id = Number(row.dataset.tabId);
      const selected = state.selected.has(id);
      row.classList.toggle("is-selected", selected);
      row.querySelector(".selection-zone")?.setAttribute("aria-checked", String(selected));
    });
  }

  function setSelection(selection) {
    state.selected = new Set(selection);
    updateSelectionUI();
  }

  function handleSelectionMouseDown(event, visualIndex, tabId) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    closeContextMenu();
    hideThumbnail();

    if (event.shiftKey && state.lastSelectedIndex != null) {
      const next = new Set(state.selected);
      const start = Math.min(state.lastSelectedIndex, visualIndex);
      const end = Math.max(state.lastSelectedIndex, visualIndex);
      for (let index = start; index <= end; index += 1) {
        const tab = state.visualTabs[index];
        if (tab) next.add(tab.id);
      }
      state.lastSelectedIndex = visualIndex;
      setSelection(next);
      return;
    }

    const removing = state.selected.has(tabId);
    const baseSelection = new Set(state.selected);
    if (!removing && !event.ctrlKey && !event.metaKey) baseSelection.clear();

    state.drag.active = true;
    state.drag.mode = removing ? "remove" : "add";
    state.drag.originIndex = visualIndex;
    state.drag.lastIndex = visualIndex;
    state.drag.baseSelection = baseSelection;
    applyDragSelection(visualIndex);
    state.drag.animationFrame = requestAnimationFrame(autoScrollSelection);
  }

  function applyDragSelection(visualIndex) {
    if (!state.drag.active || state.drag.originIndex == null) return;
    if (!state.visualTabs[visualIndex]) return;

    const next = new Set(state.drag.baseSelection);
    const start = Math.min(state.drag.originIndex, visualIndex);
    const end = Math.max(state.drag.originIndex, visualIndex);

    for (let index = start; index <= end; index += 1) {
      const tab = state.visualTabs[index];
      if (!tab) continue;
      if (state.drag.mode === "add") next.add(tab.id);
      else next.delete(tab.id);
    }

    state.drag.lastIndex = visualIndex;
    state.lastSelectedIndex = visualIndex;
    setSelection(next);
  }

  function autoScrollSelection() {
    if (!state.drag.active) return;

    const rect = dom.scrollContainer.getBoundingClientRect();
    const { x, y } = state.pointer;
    let scrolled = false;

    if (y < rect.top + AUTO_SCROLL_EDGE) {
      dom.scrollContainer.scrollTop -= AUTO_SCROLL_SPEED;
      scrolled = true;
    } else if (y > rect.bottom - AUTO_SCROLL_EDGE) {
      dom.scrollContainer.scrollTop += AUTO_SCROLL_SPEED;
      scrolled = true;
    }

    if (scrolled) {
      const element = document.elementFromPoint(x, y);
      const row = element?.closest?.("[data-visual-index]");
      if (row) {
        const index = Number(row.dataset.visualIndex);
        if (index !== state.drag.lastIndex) applyDragSelection(index);
      }
    }

    state.drag.animationFrame = requestAnimationFrame(autoScrollSelection);
  }

  function endDragSelection() {
    state.drag.active = false;
    state.drag.originIndex = null;
    state.drag.lastIndex = null;
    if (state.drag.animationFrame != null) {
      cancelAnimationFrame(state.drag.animationFrame);
      state.drag.animationFrame = null;
    }
  }

  function openRowContextMenu(tabId, x, y) {
    if (!state.selected.has(tabId)) setSelection(new Set([tabId]));
    const ids = state.selected.has(tabId) ? [...state.selected] : [tabId];
    openContextMenu(ids, tabId, x, y);
  }

  function openContextMenu(ids, tabId, x, y) {
    endDragSelection();
    hideRowOverlays();
    closeMoveSubmenu();
    state.contextIds = [...ids];
    state.contextTabId = tabId;
    updateContextMenuLabels();

    dom.contextLayer.hidden = false;
    dom.contextMenu.style.left = "0px";
    dom.contextMenu.style.top = "0px";
    const rect = dom.contextMenu.getBoundingClientRect();
    const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
    dom.contextMenu.style.left = `${left}px`;
    dom.contextMenu.style.top = `${top}px`;
  }

  function updateContextMenuLabels() {
    const ids = state.contextIds;
    const isBulk = ids.length > 1;
    const tabs = ids.map(getTab).filter(Boolean);
    const single = isBulk ? null : getTab(state.contextTabId);

    dom.menuPin.querySelector(".menu-label").textContent = isBulk
      ? t("pinBulk")
      : (single?.pinned ? t("unpin") : t("pin"));
    dom.menuMute.querySelector(".menu-label").textContent = isBulk
      ? t("muteBulk")
      : (single?.muted ? t("unmute") : t("mute"));
    dom.menuUnload.querySelector(".menu-label").textContent = isBulk ? t("unloadBulk") : t("unload");
    dom.menuMove.querySelector(".menu-label").textContent = isBulk ? t("moveBulk") : t("move");

    dom.menuMute.hidden = !tabs.some(tab => !tab.discarded);
    dom.menuUnload.hidden = !tabs.some(tab => !tab.discarded);
    dom.menuCopy.hidden = isBulk;
    dom.copySeparator.hidden = isBulk;
  }

  function closeContextMenu() {
    dom.contextLayer.hidden = true;
    state.contextIds = [];
    state.contextTabId = null;
    closeMoveSubmenu();
  }

  function openMoveSubmenu() {
    dom.moveMenuWrap.classList.add("open");
    dom.menuMove.setAttribute("aria-expanded", "true");
    const rect = dom.contextMenu.getBoundingClientRect();
    const openLeft = rect.right + 190 > window.innerWidth && rect.left - 190 >= 8;
    dom.moveMenuWrap.classList.toggle("open-left", openLeft);
  }

  function closeMoveSubmenu() {
    dom.moveMenuWrap.classList.remove("open", "open-left");
    dom.menuMove.setAttribute("aria-expanded", "false");
  }

  async function executeAction(ids, action) {
    if (state.actionRunning) return;
    const openIds = new Set(state.tabs.map(tab => tab.id));
    const validIds = [...new Set(ids)].filter(id => openIds.has(id));
    closeContextMenu();
    hideRowOverlays();
    if (!validIds.length) return;

    state.actionRunning = true;
    try {
      await action(validIds);
      await loadTabs();
    } catch (error) {
      showActionError(error);
    } finally {
      state.actionRunning = false;
    }
  }

  async function closeTabs(ids) {
    await browser.tabs.remove(ids);
  }

  async function pinTabs(ids) {
    for (const id of ids) {
      const tab = getTab(id);
      if (tab) await browser.tabs.update(id, { pinned: !tab.pinned });
    }
  }

  async function muteTabs(ids) {
    for (const id of ids) {
      const tab = getTab(id);
      if (tab && !tab.discarded) {
        await browser.tabs.update(id, { muted: !tab.muted });
      }
    }
  }

  async function unloadTabs(ids) {
    const candidates = ids.filter(id => {
      const tab = getTab(id);
      return tab && !tab.discarded && !tab.active;
    });
    const skipped = ids.length - candidates.length;

    if (candidates.length) await browser.tabs.discard(candidates);
    if (skipped > 0) showToast(t("activeUnloadSkipped", { count: skipped }));
    if (!candidates.length && !skipped) showToast(t("noUnloadableTabs"));
  }

  async function moveTabs(ids, direction) {
    const selected = new Set(ids);
    const ordered = [...state.tabs].sort((left, right) => left.index - right.index);
    const pinnedIds = ordered.filter(tab => tab.pinned && selected.has(tab.id)).map(tab => tab.id);
    const unpinnedIds = ordered.filter(tab => !tab.pinned && selected.has(tab.id)).map(tab => tab.id);
    const windowId = state.targetWindowId;

    if (direction === "start") {
      for (const id of [...pinnedIds].reverse()) {
        await browser.tabs.move(id, { windowId, index: 0 });
      }

      const currentTabs = await browser.tabs.query({ windowId });
      const pinnedCount = currentTabs.filter(tab => tab.pinned).length;
      for (const id of [...unpinnedIds].reverse()) {
        await browser.tabs.move(id, { windowId, index: pinnedCount });
      }
      return;
    }

    const currentTabs = await browser.tabs.query({ windowId });
    const pinnedCount = currentTabs.filter(tab => tab.pinned).length;
    for (const id of pinnedIds) {
      await browser.tabs.move(id, { windowId, index: Math.max(0, pinnedCount - 1) });
    }
    for (const id of unpinnedIds) {
      await browser.tabs.move(id, { windowId, index: -1 });
    }
  }

  async function copyContextLink() {
    const tab = getTab(state.contextTabId);
    closeContextMenu();
    if (!tab?.url) return;

    try {
      await copyText(tab.url);
      showToast(t("copied"));
    } catch (error) {
      showToast(t("copyFailed"));
      console.error("[VTM2] Copy failed:", error);
    }
  }

  async function copyText(text) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Use the selection-based fallback below.
      }
    }

    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (!copied) throw new Error("Copy command was rejected");
  }

  async function switchToTab(tabId) {
    const tab = getTab(tabId);
    if (!tab) return;

    hideRowOverlays();
    hideRandomToast();
    try {
      await browser.tabs.update(tabId, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
    } catch (error) {
      showActionError(error);
    }
  }

  function pickRandomTab() {
    const candidates = [...state.selected].map(getTab).filter(Boolean);
    if (!candidates.length) return;

    const tab = candidates[Math.floor(Math.random() * candidates.length)];
    state.randomTabId = tab.id;
    dom.randomTabTitle.textContent = tab.title;
    dom.randomTabUrl.textContent = formatUrl(tab.url);
    dom.randomToast.hidden = false;
    window.clearTimeout(state.randomTimer);
    state.randomTimer = window.setTimeout(hideRandomToast, 5000);
  }

  function hideRandomToast() {
    dom.randomToast.hidden = true;
    state.randomTabId = null;
    window.clearTimeout(state.randomTimer);
  }

  function showRowUrl(tab) {
    if (!tab.url || !dom.contextLayer.hidden) {
      if (state.urlStatusTabId !== null) hideRowUrl();
      return;
    }
    if (state.urlStatusTabId === tab.id) return;
    state.urlStatusTabId = tab.id;
    dom.tabUrlStatus.textContent = tab.url;
    dom.tabUrlStatus.hidden = false;
  }

  function hideRowUrl() {
    state.urlStatusTabId = null;
    dom.tabUrlStatus.textContent = "";
    dom.tabUrlStatus.hidden = true;
  }

  function hideRowOverlays() {
    hideRowUrl();
    hideThumbnail();
  }

  function showThumbnail(event, tab) {
    if (state.drag.active || !dom.contextLayer.hidden || !state.thumbnailsByTabId.has(tab.id)) {
      hideThumbnail();
      return;
    }

    state.pointer = { x: event.clientX, y: event.clientY };
    const wasHeld = state.previewModifierDown;
    state.previewModifierDown = event.getModifierState?.(state.previewModifier) ?? wasHeld;
    const changedTab = state.thumbnailTabId !== tab.id;
    if (changedTab) {
      state.thumbnailTabId = tab.id;
      state.thumbnailChoice = null;
      state.cycleArmed = false;
    }
    if (changedTab || (state.modifierOnly && wasHeld !== state.previewModifierDown)) refreshVisibleThumbnail();
    if (!dom.thumbnailOverlay.hidden) positionThumbnail(event.clientX, event.clientY);
  }

  function positionThumbnail(x, y) {
    const width = dom.thumbnailOverlay.offsetWidth || 240;
    const height = dom.thumbnailOverlay.offsetHeight || 150;
    let left = x + 16;
    let top = y + 16;

    if (left + width > window.innerWidth - 8) left = x - width - 16;
    const bottomInset = dom.tabUrlStatus.hidden ? 8 : dom.tabUrlStatus.offsetHeight + 8;
    if (top + height > window.innerHeight - bottomInset) top = y - height - 16;

    dom.thumbnailOverlay.style.left = `${Math.max(8, left)}px`;
    dom.thumbnailOverlay.style.top = `${Math.max(8, top)}px`;
  }

  function clearHoverImage() {
    dom.thumbnailOverlay.hidden = true;
    dom.thumbnailImage.removeAttribute("src");
    hoverImage = null;
  }

  function hideThumbnail() {
    clearHoverImage();
    state.thumbnailTabId = null;
    state.thumbnailChoice = null;
    state.cycleArmed = false;
  }

  function getTab(id) {
    return state.tabs.find(tab => tab.id === Number(id)) || null;
  }

  function formatUrl(value) {
    if (!value) return "";
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return value;
      return `${url.host}${url.pathname === "/" ? "" : url.pathname}${url.search}${url.hash}`;
    } catch {
      return value;
    }
  }

  function formatLastAccessed(tab) {
    if (tab.active) return t("now");
    if (!tab.lastAccessed) return "—";

    const elapsed = Math.max(0, Date.now() - tab.lastAccessed);
    const minutes = Math.floor(elapsed / 60000);
    if (minutes < 1) return t("now");
    if (minutes < 60) return t("minutesAgo", { count: minutes });

    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t("hoursAgo", { count: hours });

    const days = Math.floor(hours / 24);
    if (days < 7) return t("daysAgo", { count: days });
    return t("weeksAgo", { count: Math.floor(days / 7) });
  }

  function updateTabTimes() {
    document.querySelectorAll(".tab-row").forEach(row => {
      const tab = getTab(Number(row.dataset.tabId));
      if (tab) row.querySelector(".tab-time").textContent = formatLastAccessed(tab);
    });
  }

  function showActionError(error) {
    console.error("[VTM2] Action failed:", error);
    showToast(t("actionFailed", { error: error?.message || String(error) }), "error");
  }

  function showToast(message, type = "") {
    const toast = document.createElement("div");
    toast.className = `toast${type ? ` ${type}` : ""}`;
    toast.textContent = message;
    dom.toastContainer.appendChild(toast);
    window.setTimeout(() => toast.remove(), 3200);
  }

  init().catch(showActionError);
})();
