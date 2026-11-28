const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHarness, sender } = require("./background-harness.cjs");

const key = "vtm_area_page_shortcut";
const enabled = "vtm_area_page_shortcut_enabled";
const scriptId = "vtm-area-shortcut";
const normal = { id: 1, active: true, url: "https://site.test/a" };

function setup() {
  const h = createHarness();
  const { browser, context, tabState } = h;
  const scripts = new Map();
  const injections = [];
  const local = { vtm_runtime_settings: {} };
  let hostPermission = true;
  let native = "Ctrl+Shift+Y";
  const manager = { id: browser.runtime.id, url: browser.runtime.getURL("manager/manager.html") };
  tabState.set(normal.id, { ...normal });
  browser.storage.local = {
    get: async keys => Object.fromEntries([keys].flat().map(name => [name, local[name]])),
    set: async values => Object.assign(local, values)
  };
  browser.permissions.contains = async () => hostPermission;
  browser.commands.getAll = async () => [{ name: "capture-area", shortcut: native }];
  browser.commands.update = async command => { native = command.shortcut; };
  browser.scripting.getRegisteredContentScripts = async ({ ids }) => ids.map(id => scripts.get(id)).filter(Boolean);
  browser.scripting.registerContentScripts = async entries => {
    for (const entry of entries) {
      assert.ok(!scripts.has(entry.id));
      scripts.set(entry.id, entry);
    }
  };
  browser.scripting.unregisterContentScripts = async ({ ids }) => ids.forEach(id => scripts.delete(id));
  browser.scripting.executeScript = async options => injections.push(options);
  const request = (message, source = manager) => new Promise(resolve => {
    browser.runtime.onMessage.emit(message, source, response => resolve(structuredClone(response)));
  });
  return {
    ...h, scripts, injections, local, manager,
    native: () => native,
    setPermission: granted => { hostPermission = granted; },
    setShortcut: (shortcut, source) => request({ type: "SET_AREA_PAGE_SHORTCUT", shortcut }, source),
    trigger: (source = sender(normal), url = normal.url) =>
      request({ type: "ACTIVATE_AREA_PAGE_SHORTCUT", url }, source)
  };
}

test("page shortcuts require the manager and site access, and replace the native shortcut", async () => {
  const h = setup();
  const { browser } = h;
  for (const source of [
    sender(normal), { id: browser.runtime.id, url: browser.runtime.getURL("popup/popup.html") }
  ]) assert.equal((await h.setShortcut("G", source)).ok, false);
  assert.equal((await h.setShortcut("G\n")).ok, false);
  h.setPermission(false);
  assert.equal((await h.setShortcut("G")).ok, false);
  assert.equal(h.native(), "Ctrl+Shift+Y");
  assert.equal(h.scripts.size, 0);

  h.setPermission(true);
  h.tabState.set(2, { ...normal, id: 2, incognito: true });
  h.tabState.set(3, { ...normal, id: 3, discarded: true });
  assert.deepEqual(await h.setShortcut("G"), { ok: true });
  assert.equal(h.native(), "");
  assert.equal(h.local[key], "G");
  assert.equal(h.local[enabled], true);
  const script = structuredClone(h.scripts.get(scriptId));
  assert.deepEqual(script.matches, ["http://*/*", "https://*/*"]);
  assert.deepEqual(script.js, ["shared/area-shortcut.js", "content/content-area-shortcut.js"]);
  assert.equal(script.persistAcrossSessions, true);
  assert.deepEqual(h.injections.map(call => call.target.tabId), [1], "Private and discarded pages stay untouched");
  await h.setShortcut("Shift+Alt+Ctrl+X");
  assert.equal(h.scripts.size, 1);
  assert.equal(h.injections.length, 1, "Updating a shortcut uses the installed listener");

  await h.setShortcut("");
  assert.equal(h.local[key], "");
  assert.equal(h.local[enabled], false);
  assert.equal(h.scripts.size, 0);
});

test("activation is scoped to an active ordinary top-level web tab at the live URL", async () => {
  const h = setup();
  assert.equal((await h.trigger()).ok, false);
  await h.setShortcut("G");
  h.injections.length = 0;
  assert.equal((await h.trigger(h.manager)).ok, false);
  assert.equal((await h.trigger({ ...sender(normal), frameId: 1 })).ok, false);
  assert.equal((await h.trigger(sender(normal), normal.url + "/other")).ok, false);
  for (const tab of [
    { ...normal, active: false },
    { ...normal, incognito: true },
    { ...normal, url: "file:///x.html" }
  ]) {
    h.tabState.set(normal.id, tab);
    assert.equal((await h.trigger(sender(tab), tab.url)).ok, false);
  }
  h.tabState.set(normal.id, normal);
  h.browser.commands.onCommand.emit("capture-area", normal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.injections.length, 0, "A stale native binding gives way to the enabled page shortcut");
  assert.deepEqual(await h.trigger(), { ok: true });
  assert.deepEqual(structuredClone(h.injections.at(-1)), {
    target: { tabId: 1 }, files: ["shared/ui.js", "content/content-area-picker.js"]
  });

  h.browser.permissions.contains = async () => {
    h.tabState.set(normal.id, { ...normal, url: normal.url + "/new" });
    return true;
  };
  assert.equal((await h.trigger()).ok, false);
  assert.equal(h.injections.length, 1, "A navigation during permission lookup must not open the picker in the replacement document");
});

test("revocation disables keyboard handling in running content scripts, and a new grant restores the binding", async () => {
  const h = setup();
  await h.setShortcut("G");
  h.setPermission(false);
  assert.equal((await h.trigger()).ok, false, "Permission is checked before synchronization completes");
  h.browser.permissions.onRemoved.emit({ origins: ["<all_urls>"] });
  await h.context.syncAreaShortcutScript();
  assert.equal(h.local[key], "G");
  assert.equal(h.local[enabled], false);
  assert.equal(h.scripts.size, 0);

  h.setPermission(true);
  h.browser.permissions.onAdded.emit({ origins: ["<all_urls>"] });
  await h.context.syncAreaShortcutScript();
  assert.equal(h.local[enabled], true);
  assert.equal(h.scripts.size, 1);
  assert.deepEqual(await h.trigger(), { ok: true });
});

test("a failed page script registration restores the previous assignment", async () => {
  const h = setup();
  h.browser.scripting.registerContentScripts = async () => { throw new Error("Registration failed"); };
  const failed = await h.setShortcut("G");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /registration failed/i);
  assert.equal(h.native(), "Ctrl+Shift+Y");
  assert.equal(h.local[key], "");
  assert.notEqual(h.local[enabled], true);
  assert.equal(h.injections.length, 0);
});
