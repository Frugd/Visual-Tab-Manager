// Runs the actual capture handler with in-memory browser/IndexedDB adapters.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { createHarness, sender, captureMessage } = require('./background-harness.cjs');

function setup(options = {}) {
  const h = createHarness(options);
  const tab = { id: 1, windowId: 10, active: true, incognito: false, url: 'https://example.com/a', title: 'Page A', status: 'complete' };
  h.tabState.set(1, { ...tab });
  h.tabState.set(2, { ...tab, id: 2, active: false, url: 'https://other.example/b' });
  const events = ['onActivated', 'onUpdated', 'onRemoved', 'onAttached', 'onDetached', 'onZoomChange'];
  const baseline = events.map(name => h.browser.tabs[name].size());
  return { ...h, tab,
    run: (overrides = {}, senderOverrides = {}) => h.context.handleMessage({ ...captureMessage(tab), ...overrides }, { ...sender(tab), ...senderOverrides }),
    assertReleased: () => assert.deepEqual(events.map(name => h.browser.tabs[name].size()), baseline),
    activate(id) {
      for (const value of h.tabState.values()) value.active = value.id === id;
      h.browser.tabs.onActivated.emit({ tabId: id, windowId: 10 });
    }
  };
}

test('all_urls captures the requested tab ID even when another tab becomes active', async () => {
  const h = setup({ settings: { backgroundCaptureEnabled: true } });
  let captureId;
  h.browser.tabs.captureVisibleTab = () => assert.fail('Visible-tab API must not be used with all_urls');
  h.browser.tabs.captureTab = async id => {
    captureId = id;
    h.activate(2);
    return 'data:image/jpeg;base64,TAB_A';
  };
  const result = await h.run();
  assert.equal(result.ok, true);
  assert.equal(captureId, 1);
  assert.equal([...h.images.values()][0].dataUrl, 'data:image/jpeg;base64,TAB_A');
  assert.equal([...h.records.values()][0].url, h.tab.url);
  assert.ok(h.notifications.some(message => message.type === 'THUMBNAILS_CHANGED'));
  h.assertReleased();
});

test('activeTab-only capture works without requesting host permissions', async () => {
  const h = setup({ allUrls: false });
  h.browser.tabs.captureTab = () => assert.fail('captureTab requires all_urls');
  const result = await h.run();
  assert.equal(result.ok, true);
  assert.equal(h.records.size, 1);
  h.assertReleased();
});

for (const returnToOriginal of [false, true]) {
  test(`activeTab-only capture rejects tab switching${returnToOriginal ? ' including A-B-A' : ''}`, async () => {
    const h = setup({ allUrls: false });
    h.browser.tabs.captureVisibleTab = async () => {
      h.activate(2);
      if (returnToOriginal) h.activate(1);
      return 'data:image/jpeg;base64,WRONG_TAB';
    };
    await assert.rejects(h.run(), /tab changed/i);
    assert.equal(h.records.size, 0);
    h.assertReleased();
  });
}

test('same-URL reload is detected by the document token even without a navigation event', async () => {
  const h = setup();
  h.browser.tabs.captureTab = async () => {
    h.browser.scripting.executeScript = async () => [{ frameId: 0, result: 'new-document-token' }];
    return 'data:image/jpeg;base64,WRONG_DOCUMENT';
  };
  await assert.rejects(h.run(), /page was reloaded/);
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

test('stale document token is rejected before native capture', async () => {
  const h = setup();
  h.browser.scripting.executeScript = async () => [{ frameId: 0, result: 'other-document' }];
  h.browser.tabs.captureTab = () => assert.fail('No capture of a replacement document');
  await assert.rejects(h.run(), /page was reloaded/);
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

for (const eventName of ['onUpdated', 'onDetached', 'onAttached', 'onRemoved', 'onZoomChange']) {
  test(`capture rejects ${eventName} while the screenshot is pending`, async () => {
    const h = setup();
    h.browser.tabs.captureTab = async () => {
      if (eventName === 'onUpdated') h.browser.tabs.onUpdated.emit(1, { status: 'loading' }, h.tab);
      else if (eventName === 'onZoomChange') h.browser.tabs.onZoomChange.emit({ tabId: 1, newZoomFactor: 2 });
      else h.browser.tabs[eventName].emit(1, {});
      return 'data:image/jpeg;base64,STALE';
    };
    await assert.rejects(h.run(), /tab changed/i);
    assert.equal(h.records.size, 0);
    h.assertReleased();
  });
}

test('old content scripts and subframes cannot initiate a capture', async () => {
  const h = setup();
  assert.equal((await h.run({ documentToken: undefined })).ok, false);
  assert.equal((await h.run({}, { frameId: 2 })).ok, false);
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

test('background capture remains disabled unless its setting and permission are present', async () => {
  const h = setup();
  h.tabState.get(1).active = false;
  h.tabState.get(2).active = true;
  h.browser.tabs.captureTab = () => assert.fail('Inactive capture must remain opt-in');
  await assert.rejects(h.run(), /tab changed/i);
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

test('a failed native capture reports failure and removes its event listeners', async () => {
  const h = setup();
  h.browser.tabs.captureTab = async () => { throw new Error('Permission revoked'); };
  assert.equal((await h.run()).ok, false);
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

test('a failed document check removes listeners and does not save a screenshot', async () => {
  const h = setup();
  h.browser.scripting.executeScript = async () => { throw new Error('Document disappeared'); };
  await assert.rejects(h.run(), /Document disappeared/);
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

test('capture scaling includes Firefox zoom and rounded source dimensions', async () => {
  const h = setup({ zoom: 2 });
  let actualOptions;
  h.browser.tabs.captureTab = async (_id, options) => { actualOptions = options; return 'data:image/jpeg;base64,OK'; };
  const result = await h.run({ documentRect: { x: 0.4, y: 5.7, width: 4000.2, height: 8000.7, dpr: 2 } });
  assert.equal(result.ok, true);
  assert.equal(actualOptions.rect.width, 4001);
  assert.equal(actualOptions.rect.height, 8001);
  assert.ok(actualOptions.rect.width * actualOptions.scale * 2 <= 1600 + 1e-9);
  assert.ok(actualOptions.rect.height * actualOptions.scale * 2 <= 2400 + 1e-9);
});

test('invalid and excessive source rectangles fail before native capture', async () => {
  const h = setup();
  h.browser.tabs.captureTab = () => assert.fail('Invalid rectangle must never reach native capture');
  for (const documentRect of [null, {},
    { x: 0, y: 0, width: 1e8, height: 100 },
    { x: 0, y: 0, width: 100, height: 1e8 },
    { x: Infinity, y: 0, width: 100, height: 100 },
    { x: 0, y: 0, width: -1, height: 100 },
    { x: 0, y: 0, width: 0, height: 100 },
    { x: 0, y: 0, width: 100, height: 100, dpr: NaN }
  ]) {
    assert.equal((await h.run({ documentRect })).ok, false);
  }
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

test('decoded oversized image is discarded before storage', async () => {
  const h = setup();
  vm.runInContext('getImageDimensions = async () => ({width: 4000, height: 3000});', h.context);
  assert.equal((await h.run()).ok, false);
  assert.equal(h.records.size, 0);
});

test('concurrent automatic captures share a lock acquired before database lookup', async () => {
  const h = setup({ settings: { autoCaptureEnabled: true } });
  let resolveCapture;
  let startedCapture;
  const started = new Promise(resolve => { startedCapture = resolve; });
  let captureCalls = 0;
  h.browser.tabs.captureTab = () => {
    captureCalls++;
    return new Promise(resolve => { resolveCapture = resolve; startedCapture(); });
  };
  const first = h.run({ source: 'auto' });
  await Promise.race([started, first.then(() => assert.fail('First capture ended before native call'))]);
  const second = await h.run({ source: 'auto' });
  assert.equal(second.reason, 'in-flight');
  resolveCapture('data:image/jpeg;base64,AUTO');
  assert.equal((await first).ok, true);
  assert.equal(captureCalls, 1);
  assert.equal(h.records.size, 1);
  h.assertReleased();
});

test('a full archive reports a recoverable error and permits an immediate capture after freeing space', async () => {
  const h = setup({ settings: { autoCaptureEnabled: true } });
  h.records.set('older', { id: 'older', url: 'https://other.example/', dataUrl: 'KEEP', quotaBytes: 64 * 1024 * 1024 });
  const blocked = await h.run({ source: 'auto' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'THUMBNAIL_QUOTA');
  assert.equal(h.records.get('older').dataUrl, 'KEEP');
  assert.equal(h.records.size, 1);
  assert.equal(h.notifications.length, 0);
  h.assertReleased();
  await h.context.deleteThumbnail('older');
  const retry = await h.run({ source: 'auto' });
  assert.equal(retry.ok, true);
  assert.ok(h.records.has(retry.id));
  h.assertReleased();
});

test('the persisted age refreshes only the live image and honors the exact boundary after a background reload', async () => {
  const settings = { autoCaptureEnabled: true };
  const session = {};
  const h = setup({ settings, session });
  vm.runInContext('Date.now = () => 1000', h.context);
  const live = await h.run({ source: 'auto' });
  const manual = await h.run({ source: 'manual-element' });
  const archived = structuredClone(await h.context.getThumbnailById(manual.id));
  const reloaded = setup({ session, records: h.records, images: h.images, settings });
  let captures = 0;
  reloaded.browser.tabs.captureTab = async () => { captures++; return 'data:image/jpeg;base64,NEW_PIXELS'; };
  vm.runInContext('Date.now = () => 300999', reloaded.context);
  await reloaded.context.touchThumbnail(live.id); // A metadata update must not make old pixels newer.
  const fresh = await reloaded.run({ source: 'auto' });
  assert.equal(fresh.reason, 'fresh');
  assert.equal(fresh.refreshAfterMs, 1);
  assert.equal(captures, 0);
  vm.runInContext('Date.now = () => 301000', reloaded.context);
  const refreshed = await reloaded.run({ source: 'auto' });
  assert.equal(refreshed.id, live.id);
  assert.equal(refreshed.refreshAfterMs, 300000);
  assert.equal(captures, 1);
  assert.equal((await reloaded.context.getThumbnailById(live.id)).dataUrl, 'data:image/jpeg;base64,NEW_PIXELS');
  assert.deepEqual(structuredClone(await reloaded.context.getThumbnailById(manual.id)), archived);
  assert.equal((await reloaded.run({ source: 'auto' })).reason, 'fresh');
});

test('automatic capture requires both opt-ins, including after the screenshot has started', async () => {
  for (const [autoCaptureEnabled, allUrls] of [[false, true], [true, false]]) {
    const h = setup({ settings: { autoCaptureEnabled }, allUrls });
    h.browser.tabs.captureTab = h.browser.tabs.captureVisibleTab = () => assert.fail('Automatic screenshot not enabled');
    assert.equal((await h.run({ source: 'auto' })).reason, 'auto-disabled');
    assert.equal(h.records.size, 0);
    h.assertReleased();
  }
  const h = setup({ settings: { autoCaptureEnabled: true } });
  h.browser.tabs.captureTab = async () => {
    h.settings.autoCaptureEnabled = false;
    return 'data:image/jpeg;base64,DISABLED';
  };
  assert.equal((await h.run({ source: 'auto' })).reason, 'auto-disabled');
  assert.equal(h.records.size, 0);
  h.assertReleased();
});

test('an automatic refresh drops its pixels after concurrent manual replacement, deletion or re-creation', async () => {
  for (const action of ['replace', 'delete', 'recreate']) {
    const h = setup({ settings: { autoCaptureEnabled: true } });
    vm.runInContext('Date.now = () => 1000', h.context);
    const initial = await h.run({ source: 'auto' });
    vm.runInContext('Date.now = () => 301000', h.context);
    let recreatedId;
    h.browser.tabs.captureTab = async () => {
      if (action !== 'replace') await h.context.deleteThumbnail(initial.id);
      if (action === 'recreate') {
        // Different records can share a revision, including after a system-clock correction.
        vm.runInContext('Date.now = () => 1000', h.context);
      }
      if (action !== 'delete') {
        h.browser.tabs.captureTab = async () => 'data:image/jpeg;base64,MANUAL';
        const saved = await h.run({ source: 'manual' });
        if (action === 'replace') assert.equal(saved.id, initial.id);
        else {
          recreatedId = saved.id;
          assert.notEqual(recreatedId, initial.id);
          assert.equal(h.records.get(recreatedId).imageRevision, 1000);
        }
      }
      return 'data:image/jpeg;base64,STALE';
    };
    const result = await h.run({ source: 'auto' });
    assert.equal(result.reason, 'superseded');
    const final = await h.context.getThumbnailById(initial.id);
    if (action === 'replace') assert.equal(final.dataUrl, 'data:image/jpeg;base64,MANUAL');
    else assert.equal(final, null);
    if (action === 'recreate') assert.equal((await h.context.getThumbnailById(recreatedId)).dataUrl, 'data:image/jpeg;base64,MANUAL');
    h.assertReleased();
  }
});

test('a clock rollback refreshes a future-dated image once and preserves strictly increasing image revisions', async () => {
  const h = setup({ settings: { autoCaptureEnabled: true } });
  vm.runInContext('Date.now = () => 501000', h.context);
  const initial = await h.run({ source: 'auto' });
  const firstRevision = h.records.get(initial.id).imageRevision;
  vm.runInContext('Date.now = () => 1000', h.context);
  const refreshed = await h.run({ source: 'auto' });
  assert.equal(refreshed.id, initial.id);
  assert.ok(h.records.get(initial.id).imageRevision > firstRevision);
  assert.equal(h.records.get(initial.id).capturedAt, 1000);
  assert.equal((await h.run({ source: 'auto' })).reason, 'fresh');
});
