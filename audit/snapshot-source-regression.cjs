const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarness, sender, captureMessage } = require('./background-harness.cjs');

const url = 'https://example.test/account';
const ordinary = 'firefox-default';
const work = 'firefox-container-1';
const session = () => ({ vtm_capture_session: 'first-session' });

function openTab(h, id, cookieStoreId, changes = {}) {
  const tab = { url, id, windowId: id, cookieStoreId, active: true, incognito: false, title: 'Account', ...changes };
  h.tabState.set(id, tab);
  return tab;
}

function ui(h, message) {
  return h.context.handleMessage(message, {
    id: h.browser.runtime.id, url: h.browser.runtime.getURL('manager/manager.html')
  });
}

function capture(h, tab, source, changes = {}) {
  return h.context.handleMessage({ ...captureMessage(tab, source), ...changes }, sender(tab));
}

function has(h, tab) {
  return h.context.handleMessage({ type: 'HAS_THUMBNAIL', url }, sender(tab));
}

test('parallel auto captures at one URL keep distinct live previews for duplicate tabs and containers', async () => {
  const h = createHarness({ session: session(), settings: { autoCaptureEnabled: true } });
  const tabs = [openTab(h, 1, ordinary), openTab(h, 2, work), openTab(h, 3, work)];
  const results = await Promise.all(tabs.map(tab => capture(h, tab, 'auto',
    { cookieStoreId: 'untrusted', sourceTabId: 100, captureSession: 'untrusted' })));
  assert.equal(new Set(results.map(result => result.id)).size, 3);
  for (const [i, tab] of tabs.entries()) {
    assert.equal(results[i].ok, true);
    const stored = h.records.get(results[i].id);
    assert.deepEqual([stored.sourceTabId, stored.cookieStoreId, stored.captureSession],
      [tab.id, tab.cookieStoreId, 'first-session']);
    assert.equal(h.images.get(stored.id).dataUrl, `data:image/jpeg;base64,TAB_${tab.id}_TEST_MARKER`);
    assert.equal((await has(h, tab)).exists, true);
    assert.equal((await capture(h, tab, 'auto')).skipped, true);
  }
  const fourth = openTab(h, 4, ordinary);
  assert.equal((await has(h, fourth)).exists, false);
  assert.equal(h.records.size, 3);
});

test('manual element and area snapshots survive live preview creation and replacement', async () => {
  const h = createHarness({ settings: { autoCaptureEnabled: true } });
  const tab = openTab(h, 1, work);
  const archives = [];
  for (const source of ['manual-area', 'manual-element']) {
    const reply = await capture(h, tab, source);
    assert.ok(reply.ok);
    archives.push(await h.context.getThumbnailById(reply.id));
  }
  assert.equal((await has(h, tab)).exists, false);
  const live = await capture(h, tab, 'auto');
  h.browser.tabs.captureTab = async () => 'data:image/jpeg;base64,UPDATED';
  const refreshed = await capture(h, tab, 'manual');
  assert.ok(refreshed.ok);
  assert.equal(refreshed.id, live.id);
  assert.equal(h.images.get(live.id).dataUrl, 'data:image/jpeg;base64,UPDATED');
  assert.equal(h.records.size, 3);
  for (const archive of archives) assert.deepEqual(await h.context.getThumbnailById(archive.id), archive);
});

test('existence checks, automatic dedup and live replacements use index keys without fetching stored images', async () => {
  const h = createHarness({ session: session(), settings: { autoCaptureEnabled: true } });
  const tab = openTab(h, 1, null);
  const record = { url, captureSession: 'first-session', sourceTabId: tab.id, cookieStoreId: null };
  await h.context.saveThumbnail({ ...record, id: 'empty', dataUrl: '' });
  await h.context.saveThumbnail({ ...record, id: 'manual', manualSnapshot: true, dataUrl: 'archive' });
  await h.context.saveThumbnail({ ...record, id: 'other', cookieStoreId: work, dataUrl: 'other-container' });
  const db = h.context.auditDb;
  const originalTransaction = db.transaction.bind(db);
  const keyReads = [];
  db.transaction = (...args) => {
    const tx = originalTransaction(...args);
    const store = tx.objectStore();
    for (const operation of ['get', 'getAll', 'openCursor']) {
      store[operation] = () => assert.fail(`Unexpected record read via ${operation}`);
    }
    const originalIndex = store.index.bind(store);
    store.index = name => {
      const index = originalIndex(name);
      assert.ok(['livePreview', 'quotaBytes'].includes(name), `Unexpected lookup on ${name}`);
      const openKeyCursor = index.openKeyCursor;
      return { openKeyCursor(...args) { keyReads.push(name); return openKeyCursor(...args); } };
    };
    return tx;
  };
  assert.equal((await has(h, tab)).exists, false, 'empty live and unrelated images must not count');
  const populated = await capture(h, tab, 'manual');
  assert.equal(populated.id, 'empty');
  assert.equal(h.records.size, 3);
  assert.equal((await has(h, tab)).exists, true);
  assert.equal((await capture(h, tab, 'auto')).reason, 'fresh');
  assert.equal(keyReads.filter(name => name === 'livePreview').length, 4);
  assert.equal(h.images.get('manual').dataUrl, 'archive');
  assert.equal(h.images.get('other').dataUrl, 'other-container');
});

test('background reload preserves exact binding while browser restart invalidates reused tab ids', async () => {
  const sharedSession = {};
  const h = createHarness({ session: sharedSession, settings: { autoCaptureEnabled: true } });
  const existing = openTab(h, 42, work);
  const { id } = await capture(h, existing, 'auto');
  h.records.set('legacy', { id: 'legacy', url, dataUrl: 'legacy' });
  const resumed = createHarness({ records: h.records, images: h.images, session: sharedSession });
  const list = async instance => (await ui(instance, { type: 'GET_ALL_THUMBNAILS' })).thumbnails;
  const current = (await list(resumed)).find(record => record.id === id);
  assert.equal(current.sourceTabId, 42);
  assert.equal(Object.hasOwn(current, 'captureSession'), false);
  const restarted = createHarness({ records: h.records, images: h.images, settings: { autoCaptureEnabled: true } });
  const recycled = openTab(restarted, 42, work);
  const old = await list(restarted);
  assert.ok(old.every(record => record.sourceTabId === null));
  assert.equal(old.find(record => record.id === 'legacy').cookieStoreId, null);
  assert.equal((await has(restarted, recycled)).exists, false);
  assert.ok((await capture(restarted, recycled, 'auto')).id !== id);
  assert.equal(h.records.size, 3);
});

test('restore rebinds only a verified normal tab at the saved URL and container', async () => {
  const h = createHarness({ settings: { autoCaptureEnabled: true } });
  const tab = openTab(h, 3, work);
  const { id } = await capture(h, tab, 'auto');
  h.tabState.delete(3);
  const restore = (id, restoredTabId) => ui(h, { type: 'TOUCH_THUMBNAIL', id, restoredTabId });
  const targets = [
    openTab(h, 6, ordinary), openTab(h, 7, work, { url: url + '/other' }),
    openTab(h, 8, work, { incognito: true })
  ];
  for (const target of targets) assert.equal((await restore(id, target.id)).ok, false);
  assert.equal(h.records.get(id).sourceTabId, 3);
  h.records.set('legacy', { id: 'legacy', url, dataUrl: 'preserved' });
  const replacement = openTab(h, 11, work);
  assert.equal((await restore('legacy', replacement.id)).ok, false);
  assert.equal((await restore(id, replacement.id)).ok, true);
  assert.equal(h.records.get(id).sourceTabId, 11);
  assert.equal(h.records.get(id).closedAt, null);
  assert.equal((await has(h, replacement)).exists, true);
  await ui(h, { type: 'TOUCH_THUMBNAIL', id, updates: { sourceTabId: 6, cookieStoreId: ordinary } });
  assert.equal(h.records.get(id).cookieStoreId, work);
  assert.equal(h.records.get(id).sourceTabId, 11);
});

test('retention distinguishes two same-URL tabs, a reused id, another container and legacy records', async () => {
  const h = createHarness({ session: session() });
  openTab(h, 1, ordinary);
  openTab(h, 9, work, { incognito: true });
  const cases = [
    ['open', 1, ordinary, 'first-session', true],
    ['other-tab', 2, ordinary, 'first-session', false],
    ['other-container', 1, work, 'first-session', false],
    ['after-restart', 15, ordinary, 'past-session', true],
    ['past-container', 15, work, 'past-session', false],
    ['legacy', null, null, null, true]
  ];
  for (const [id, sourceTabId, cookieStoreId, captureSession] of cases) {
    h.records.set(id, { id, url, sourceTabId, cookieStoreId, captureSession, closedAt: null });
  }
  await h.context.requestThumbnailRetentionSweep();
  for (const [id, , , , shouldBeOpen] of cases) {
    assert.equal(h.records.get(id).closedAt === null, shouldBeOpen, id);
  }
});
