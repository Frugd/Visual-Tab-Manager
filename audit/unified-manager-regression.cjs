const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const { createHarness, packageDir } = require("./background-harness.cjs");

test("popup entries reuse one manager tab and select the correct section and source window", async () => {
  const { context, browser } = createHarness();
  const tabs = new Map();
  const base = browser.runtime.getURL("manager/manager.html");
  browser.windows.get = async id => ({ id, type: "normal" });
  browser.windows.getLastFocused = async () => ({ id: 7, type: "normal" });
  browser.windows.update = async () => {};
  browser.tabs.query = async () => [...tabs.values()];
  browser.tabs.create = async ({ url }) => tabs.set(tabs.size + 1, { id: tabs.size + 1, url, windowId: 7 });
  browser.tabs.update = async (id, changes) => Object.assign(tabs.get(id), changes);
  const popup = { id: browser.runtime.id, url: browser.runtime.getURL("popup/popup.html") };
  const open = (type, params, openerWindowId) => context.handleMessage({ type, params, openerWindowId }, popup);
  await Promise.all([open("OPEN_MANAGER", ""), open("OPEN_MANAGER2", "", 11)]);
  assert.equal(tabs.size, 1);
  assert.equal(tabs.get(1).url, base + "#tab=vtm2&sourceWindowId=11");
  await open("OPEN_MANAGER", "tab=settings");
  assert.equal(tabs.get(1).url, base + "#tab=settings&sourceWindowId=7");
  await open("OPEN_MANAGER", "host=site.test");
  assert.equal(tabs.get(1).url, base + "#tab=manager&host=site.test&sourceWindowId=7");
  assert.equal(tabs.size, 1);
});

test("the area command activates only the existing area picker in an ordinary page", async () => {
  const { browser, tabState } = createHarness();
  const injections = [];
  browser.scripting.executeScript = async options => injections.push(options);
  const normal = { id: 1, url: "https://site.test/" };
  const privateTab = { id: 2, url: "https://site.test/", incognito: true };
  const settingsTab = { id: 3, url: "about:config" };
  for (const tab of [normal, privateTab, settingsTab]) {
    tabState.set(tab.id, tab);
    browser.commands.onCommand.emit("capture-area", tab);
  }
  browser.commands.onCommand.emit("unknown", normal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(injections.length, 1);
  assert.equal(injections[0].target.tabId, normal.id);
  assert.deepEqual(Array.from(injections[0].files), ["shared/ui.js", "content/content-area-picker.js"]);
});

test("the shell detaches VTM2 and releases archive images when changing sections", () => {
  const nodes = new Map();
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, {
      firstElementChild: null,
      replaceChildren(child) { this.firstElementChild = child || null; },
      classList: { toggle() {} }
    });
    return nodes.get(selector);
  };
  const calls = [];
  const window = { location: { hash: "#tab=vtm2&sourceWindowId=8", search: "", pathname: "/manager/manager.html" } };
  const context = vm.createContext({
    window, URL, URLSearchParams, clearTimeout,
    history: { replaceState(_state, _title, url) { window.location.hash = url.slice(url.indexOf("#")); } },
    browser: { runtime: { getURL: file => `moz-extension://test/${file}` } },
    document: { querySelector: node, querySelectorAll: () => [], body: node("body"), createElement: tag => ({ tag }) },
    VTM_UI: {}, VTM_THUMBNAIL_TABS: { indexTabs: () => ({}) },
    calls
  });
  const source = fs.readFileSync(path.join(packageDir, "manager", "manager.js"), "utf8");
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, ""), context);
  vm.runInContext(`
    loadAllThumbnails = () => calls.push("archive");
    loadSelectorsList = () => calls.push("settings");
    syncPermissionControls = loadAreaShortcut = () => {};
    resetCardImages = keep => calls.push(keep ? "keep" : "release");
    applyManagerLocation();
  `, context);
  const frame = node("#tab-vtm2").firstElementChild;
  assert.equal(frame.tag, "iframe");
  assert.match(frame.src, /manager2\.html\?embedded=1&sourceWindowId=8$/);
  assert.deepEqual(calls, ["release"]);
  context.switchTab("settings");
  assert.equal(node("#tab-vtm2").firstElementChild, null);
  context.switchTab("manager");
  assert.deepEqual(calls, ["release", "release", "settings", "archive"]);
  assert.equal(window.location.hash, "#tab=manager&sourceWindowId=8");
});
