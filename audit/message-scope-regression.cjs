"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHarness, sender } = require("./background-harness.cjs");

const tab = {
  id: 4, windowId: 1, url: "https://site.test/page", title: "Current tab title",
  cookieStoreId: "firefox-default", incognito: false
};

function setup() {
  const h = createHarness({ session: { vtm_capture_session: "scope-test" } });
  h.tabState.set(tab.id, { ...tab });
  const sync = {
    "vtm_sel:site.test": "#selected",
    vtm_rules: [{ hostname: "site.test", keyword: "current tab" }]
  };
  h.browser.storage.sync = {
    get: async () => structuredClone(sync),
    set: async () => assert.fail("VTM must no longer write to Firefox Sync")
  };
  // Run the registered runtime listener and copy the response across the VM boundary.
  const request = (message, source = sender(tab)) => new Promise(resolve => {
    h.browser.runtime.onMessage.emit(message, source, response => resolve(structuredClone(response)));
  });
  return { ...h, request, sync };
}

test("popup and both manager URLs keep administrative access, including managers opened in tabs", async () => {
  const h = setup();
  for (const path of ["popup/popup.html", "manager/manager.html?window=1", "manager2/manager2.html#cards"]) {
    const url = h.browser.runtime.getURL(path);
    const source = path.startsWith("popup/") ? { id: h.browser.runtime.id, url } : sender({ ...tab, url });
    assert.deepEqual(await h.request({ type: "GET_ALL_THUMBNAILS" }, source), { ok: true, thumbnails: [] });
    const response = await h.request({ type: "GET_SETTINGS" }, source);
    assert.equal(response.settings.managerMode, "tab");
  }
});

test("commands reject unknown extension resources, external IDs and incomplete sender metadata", async () => {
  const h = setup();
  const popup = h.browser.runtime.getURL("popup/popup.html");
  for (const source of [
    { id: "other", url: popup }, { id: h.browser.runtime.id }, { ...sender(tab), tab: undefined },
    { ...sender(tab), frameId: 1 }, { ...sender(tab), frameId: undefined },
    sender({ ...tab, url: popup + ".old" }), sender({ ...tab, url: h.browser.runtime.getURL("icons/icon.svg") }),
    { ...sender(tab), origin: "null" }, { ...sender(tab), url: "about:blank" }
  ]) {
    assert.equal((await h.request({ type: "GET_SETTINGS" }, source)).ok, false);
  }
});

test("a top-level content script gets picker settings and its own selector, with no administrative access", async () => {
  const h = setup();
  for (const type of ["GET_ALL_THUMBNAILS", "GET_THUMBNAIL", "GET_THUMBNAIL_IMAGE", "DELETE_THUMBNAILS_BATCH",
    "GET_ALL_SELECTORS", "GET_ALL_RULES", "SAVE_DOMAIN_CONFIG", "SAVE_SETTING", "UNKNOWN_COMMAND"]) {
    assert.equal((await h.request({ type })).ok, false, type);
  }
  const response = await h.request({ type: "GET_SETTINGS" });
  assert.deepEqual(Object.keys(response.settings).sort(),
    ["captureDelay", "autoCaptureEnabled", "backgroundCaptureEnabled", "theme", "language"].sort());
  assert.deepEqual(await h.request({ type: "GET_SELECTOR", hostname: "site.test" }), { ok: true, selector: "#selected" });
  assert.equal((await h.request({ type: "GET_SELECTOR", hostname: "other.test" })).ok, false);
  assert.equal((await h.request({ type: "SELECTOR_PICKED", hostname: "other.test", selector: "#new" })).ok, false);
  assert.equal(h.sync["vtm_sel:other.test"], undefined);
  assert.equal((await h.request({ type: "SELECTOR_PICKED", hostname: "site.test", selector: "#new" })).ok, true);
  assert.equal((await h.browser.storage.local.get("vtm_sel:site.test"))["vtm_sel:site.test"], "#new");
  assert.equal(h.sync["vtm_sel:site.test"], "#selected");
});

test("rules use the current browser title and URL after pushState and return only booleans", async () => {
  const h = setup();
  const current = { ...tab, url: "https://site.test/updated" };
  h.tabState.set(tab.id, current);
  const source = { ...sender(tab), origin: "https://site.test" };
  const ask = url => h.request({ type: "CHECK_RULES", url, title: "current tab" }, source);
  assert.deepEqual(await ask(current.url), { ok: true, ruleMatched: true, hasRules: true });
  current.title = "Another title";
  assert.deepEqual(await ask(current.url), { ok: true, ruleMatched: false, hasRules: true });
  await h.browser.storage.local.set({ vtm_rules: [{ hostname: "*", keyword: "/updated" }] });
  assert.deepEqual(await ask(current.url), { ok: true, ruleMatched: true, hasRules: true });
  for (const url of [undefined, tab.url, "https://other.test/updated"]) {
    assert.equal((await ask(url)).ok, false);
  }
  current.url = "https://site.test:8443/updated";
  assert.equal((await ask(current.url)).ok, false);
});

test("thumbnail existence returns a boolean only for the current tab, container, session and URL", async () => {
  const h = setup();
  const request = { type: "HAS_THUMBNAIL", url: tab.url };
  const record = {
    id: "current", url: tab.url, timestamp: 100, dataUrl: "image-marker",
    cookieStoreId: tab.cookieStoreId, sourceTabId: tab.id, captureSession: "scope-test"
  };
  const absent = { ok: true, exists: false };
  for (const fields of [{ sourceTabId: tab.id + 1 }, { cookieStoreId: "firefox-container-1" },
    { captureSession: "previous" }, { dataUrl: "" }]) {
    await h.context.saveThumbnail({ ...record, ...fields }, { replaceExisting: false });
    assert.deepEqual(await h.request(request), absent);
  }
  await h.context.saveThumbnail(record, { replaceExisting: false });
  assert.deepEqual(await h.request(request), { ok: true, exists: true });
  assert.equal((await h.request({ ...request, url: tab.url + "/other" })).ok, false);
});

test("private sender or live tab cannot use content commands, before a picker writes anything", async () => {
  const h = setup();
  const request = { type: "SELECTOR_PICKED", hostname: "site.test", selector: "#new" };
  const privateTab = { ...tab, incognito: true };
  assert.match((await h.request(request, sender(privateTab))).error, /private/i);
  h.tabState.set(tab.id, privateTab);
  assert.match((await h.request(request, sender(tab))).error, /private/i);
  assert.equal(h.sync["vtm_sel:site.test"], "#selected");
});

test("a local file can query its own page but a different file does not share its scope", async () => {
  const h = setup();
  const file = { ...tab, url: "file:///example/page.html" };
  h.tabState.set(file.id, file);
  const source = sender(file);
  assert.deepEqual(await h.request({ type: "HAS_THUMBNAIL", url: file.url }, source), { ok: true, exists: false });
  const next = { ...file, url: "file:///example/next.html" };
  h.tabState.set(file.id, next);
  assert.equal((await h.request({ type: "HAS_THUMBNAIL", url: next.url }, source)).ok, false);
});
