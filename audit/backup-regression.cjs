const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHarness, sender } = require("./background-harness.cjs");

const settingsKey = "vtm_runtime_settings";
const shortcutKey = "vtm_area_page_shortcut";
const viewSettings = { pageSize: 60, cardSize: 300 };
const pixels = "data:image/jpeg;base64,AQID";

function memoryStorage(initial) {
  const entries = new Map(Object.entries(initial || {}));
  return {
    get: async keys => structuredClone(Object.fromEntries(
      [...entries].filter(([key]) => keys == null || [].concat(keys).includes(key)))),
    set: async values => {
      for (const [key, value] of Object.entries(values)) entries.set(key, structuredClone(value));
    },
    remove: async keys => { for (const key of [].concat(keys)) entries.delete(key); }
  };
}

function harness({ local = {}, sync = {}, native = "", records } = {}) {
  const h = createHarness({ records, allUrls: false });
  h.context.Blob = Blob;
  h.browser.storage.local = memoryStorage(local);
  h.browser.storage.sync = memoryStorage(sync);
  h.browser.commands.getAll = async () => [{ name: "capture-area", shortcut: native }];
  h.browser.commands.update = async options => { native = options.shortcut; };
  h.browser.permissions.request = () => assert.fail("Import must not grant browser permissions");
  const manager = { id: h.browser.runtime.id, url: h.browser.runtime.getURL("manager/manager.html") };
  return { ...h, manager, native: () => native,
    request: (type, fields = {}, source = manager) => h.context.handleMessage({ type, ...fields }, source) };
}

async function sample() {
  const h = harness({
    local: { [settingsKey]: { theme: "light", closedTabTTL: 0 }, [shortcutKey]: "G",
      vtm_window_state: { width: 900, height: 600, left: 2, top: 4 } },
    sync: { "vtm_sel:example.test": "#story", vtm_rules: [{ hostname: "example.test", keyword: "example" }] }
  });
  await h.context.saveThumbnail({
    id: "thumb", url: "https://example.test/story", title: "Пример", dataUrl: pixels,
    favIconUrl: "data:image/png;base64,AQID", selector: "#story", manualSnapshot: true,
    captureSession: "old-session", sourceTabId: 42, cookieStoreId: "firefox-container-2"
  });
  return (await h.request("EXPORT_BACKUP", { viewSettings })).file;
}

test("export collects archive pixels, preferences, local window bounds and domain configuration", async () => {
  const file = await sample();
  assert.ok(file instanceof Blob);
  const json = JSON.parse(await file.text());
  assert.deepEqual(json.viewSettings, viewSettings);
  assert.deepEqual(json.shortcut, { native: "", page: "G" });
  assert.equal(json.settings.theme, "light");
  assert.equal(json.windowBounds.width, 900);
  assert.equal(json.selectors["example.test"], "#story");
  assert.equal(json.rules[0].keyword, "example");
  assert.equal(json.thumbnails[0].title, "Пример");
  assert.equal(json.thumbnails[0].dataUrl, pixels);
  assert.equal(json.thumbnails[0].favIconUrl, "data:image/png;base64,AQID");
  assert.equal(json.thumbnails[0].sourceTabId, undefined);
});

test("import merges backups without duplicates, preserves existing images and grants no access", async () => {
  const h = harness({
    local: { [settingsKey]: { theme: "dark" } },
    sync: { "vtm_sel:existing.test": "article", vtm_rules: [{ hostname: "existing.test", keyword: "keep" }] },
    native: "Ctrl+Alt+8"
  });
  await h.context.saveThumbnail({ id: "existing", url: "https://existing.test/", dataUrl: pixels });
  const file = await sample();
  const first = await h.request("IMPORT_BACKUP", { file });
  assert.equal(first.ok, true);
  assert.equal(first.added, 1);
  assert.equal(first.skipped, 0);
  assert.deepEqual(structuredClone(first.viewSettings), viewSettings);
  const record = h.records.get("thumb");
  assert.equal(record.sourceTabId, null);
  assert.equal(record.closedAt, null);
  assert.equal(record.cookieStoreId, "firefox-container-2");
  assert.equal(h.images.get(record.id).dataUrl, pixels);
  assert.equal(h.images.get("existing").dataUrl, pixels);
  assert.equal(h.records.size, 2);
  const local = await h.browser.storage.local.get(null);
  assert.equal(local[settingsKey].theme, "light");
  assert.equal(local[shortcutKey], "G");
  assert.notEqual(local.vtm_area_page_shortcut_enabled, true);
  assert.equal(h.native(), "");
  assert.equal(local["vtm_sel:existing.test"], "article");
  assert.equal(local["vtm_sel:example.test"], "#story");
  assert.deepEqual(local.vtm_rules.map(rule => rule.keyword), ["keep", "example"]);
  assert.equal((await h.browser.storage.sync.get(null))["vtm_sel:example.test"], undefined);
  const second = await h.request("IMPORT_BACKUP", { file });
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
  assert.equal(h.records.size, 2);
});

test("foreign container IDs are unbound and malformed files cannot modify existing settings", async () => {
  const h = harness({ local: { [settingsKey]: { theme: "dark" } } });
  const backup = JSON.parse(await (await sample()).text());
  backup.installation = "moz-extension://another-profile/";
  backup.thumbnails[0].url = "javascript:alert(1)";
  const file = () => new Blob([JSON.stringify(backup)]);
  assert.equal((await h.request("IMPORT_BACKUP", { file: file() })).code, "InvalidBackupError");
  assert.equal(h.records.size, 0);
  assert.equal((await h.browser.storage.local.get(settingsKey))[settingsKey].theme, "dark");
  backup.thumbnails[0].url = "https://example.test/";
  assert.equal((await h.request("IMPORT_BACKUP", { file: file() })).ok, true);
  assert.equal(h.records.get("thumb").cookieStoreId, null);
  const page = sender({ id: 1, url: "https://example.test/" });
  assert.equal((await h.request("EXPORT_BACKUP", { viewSettings }, page)).ok, false);
  assert.equal((await h.request("IMPORT_BACKUP", { file: file() }, page)).ok, false);
});

test("when the archive is full, the import leaves the database, rules and preferences as they were", async () => {
  const h = harness({
    local: { [settingsKey]: { theme: "dark" } },
    sync: { vtm_rules: [{ hostname: "existing.test", keyword: "keep" }] },
    native: "F13",
    records: new Map([["existing", { id: "existing", quotaBytes: 64 * 1024 * 1024 }]])
  });
  await h.context.getDomainStorage();
  const before = await h.browser.storage.local.get(null);
  const reply = await h.request("IMPORT_BACKUP", { file: await sample() });
  assert.equal(reply.code, "ThumbnailQuotaError");
  assert.equal(h.records.size, 1);
  assert.equal(h.images.size, 0);
  assert.deepEqual(await h.browser.storage.local.get(null), before);
  assert.deepEqual(await h.browser.storage.sync.get(null), {
    vtm_rules: [{ hostname: "existing.test", keyword: "keep" }]
  });
  assert.equal(h.native(), "F13");
});

test("upgrade merges domain settings once, preferring local values without modifying Firefox Sync", async () => {
  const h = harness({
    local: { "vtm_sel:common.test": "#local", vtm_rules: [{ hostname: "common.test", keyword: "Local" }] },
    sync: {
      unrelated: "skip",
      "vtm_sel:Common.test": "#remote",
      "vtm_sel:Older.test": "#old",
      vtm_rules: [{ hostname: "common.test", keyword: "local" }, { hostname: "older.test", keyword: "headline" }]
    }
  });
  let reads = 0;
  const readSync = h.browser.storage.sync.get;
  h.browser.storage.sync.get = async () => { reads++; return readSync(null); };
  const [selector, rules] = await Promise.all([h.context.getSelector("older.test"), h.context.getAllRules()]);
  assert.equal(selector, "#old");
  assert.deepEqual(structuredClone(rules.map(rule => rule.keyword)), ["Local", "headline"]);
  assert.equal(await h.context.getSelector("common.test"), "#local");
  assert.equal((await h.browser.storage.local.get(null)).unrelated, undefined);
  await h.context.clearAllDomainConfigs();
  require("node:vm").runInContext("domainStorageReady = undefined", h.context);
  assert.equal(await h.context.getSelector("older.test"), null);
  assert.equal(reads, 1);
  assert.equal((await readSync(null))["vtm_sel:Older.test"], "#old");
});

test("failed configuration migration is retried without marking the migration as complete", async () => {
  const h = harness({ sync: { "vtm_sel:older.test": "#old" } });
  const writeLocal = h.browser.storage.local.set;
  h.browser.storage.local.set = async () => { throw new Error("temporary IO error"); };
  await assert.rejects(h.context.getSelector("older.test"), /temporary IO error/);
  assert.equal((await h.browser.storage.local.get(null)).vtm_domain_config_local, undefined);
  h.browser.storage.local.set = writeLocal;
  assert.equal(await h.context.getSelector("older.test"), "#old");
});
