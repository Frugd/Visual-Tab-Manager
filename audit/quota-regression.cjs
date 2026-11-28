const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { createHarness } = require('./background-harness.cjs');

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_COUNT = 2000;
const limited = { name: 'ThumbnailQuotaError', message: /delete thumbnails/i };
const thumb = (id, url = 'https://site.test/' + id, image = 'image') =>
  ({ id, url, title: 'Example', dataUrl: image });
const additional = { replaceExisting: false };

// A precharged fixture stands in for a large previously indexed representation.
// The write path reads its index key, not its data URL.
function seedBulk(h, bytes) {
  h.records.set('bulk', { ...thumb('bulk'), quotaBytes: bytes });
}

for (const fromVersion of [2, 3, 4]) test(`v${fromVersion} upgrade separates images and indexes captures, including duplicate URLs`, async () => {
  const { context } = createHarness();
  const legacy = [thumb('one'), { ...thumb('two', 'https://site.test/one'), title: 'Работа', closedAt: 12 }];
  if (fromVersion >= 3) {
    legacy.push({ ...thumb('live'), captureSession: 'session-A', sourceTabId: 1, cookieStoreId: null, timestamp: 100 });
    legacy.push({ ...legacy.at(-1), id: 'manual', manualSnapshot: true });
  }
  const before = structuredClone(legacy);
  const indexes = [];
  const images = new Map();
  const finished = new Promise((resolve, reject) => {
    const store = {
      indexNames: { contains: name => (fromVersion >= 3 && name === 'quotaBytes') || (fromVersion === 4 && name === 'livePreview') },
      deleteIndex: name => assert.equal(name, 'livePreview'),
      createIndex: (name, keyPath) => indexes.push([name, structuredClone(keyPath)]),
      openCursor() {
        const req = {};
        let i = 0;
        const next = () => queueMicrotask(() => {
          try {
            req.result = i < legacy.length ? {
              value: structuredClone(legacy[i]),
              update: record => { legacy[i] = { ...record }; },
              continue: () => { i++; next(); }
            } : null;
            req.onsuccess();
            if (!req.result) resolve();
          } catch (error) { reject(error); }
        });
        next();
        return req;
      }
    };
    context.upgradeThumbnailStorage({
      objectStoreNames: { contains: key => key === 'thumbs_v2' },
      createObjectStore: name => { assert.equal(name, 'thumbnailImages'); return { put: image => images.set(image.id, { ...image }) }; }
    }, { objectStore: () => store });
  });
  await finished;
  assert.deepEqual(indexes.map(([name]) => name), fromVersion >= 3 ? ['livePreview'] : ['quotaBytes', 'livePreview']);
  assert.deepEqual(indexes.at(-1)[1], ['captureSession', 'sourceTabId', 'liveStore', 'url', 'imageRevision', 'capturedAt', 'imageLength', 'quotaBytes']);
  assert.equal(vm.runInContext('DB_VERSION', context), 5);
  for (let i = 0; i < legacy.length; i++) {
    const { quotaBytes, liveStore, imageRevision, capturedAt, imageLength, ...rest } = legacy[i];
    assert.ok(!('dataUrl' in rest));
    assert.equal(imageRevision, before[i].timestamp || 0);
    assert.equal(capturedAt, before[i].timestamp || 0);
    assert.equal(imageLength, before[i].dataUrl.length);
    assert.deepEqual({ ...rest, ...images.get(rest.id) }, before[i]);
    assert.equal(liveStore, rest.id === 'live' ? '' : undefined);
    assert.equal(quotaBytes, context.thumbnailStorageBytes({ ...legacy[i], ...images.get(rest.id) }));
  }
});

test('direct upgrade from URL-keyed v1 keeps the old snapshot and builds the quota index', async () => {
  const { context } = createHarness();
  const old = { title: 'Older capture', dataUrl: 'IMAGE', timestamp: 1000 };
  let migrated, pixels, dropped = false;
  const finished = new Promise((resolve, reject) => {
    const db = {
      objectStoreNames: { contains: name => name === 'thumbs' },
      createObjectStore: name => name === 'thumbnailImages' ? { put: row => { pixels = { ...row }; } } :
        ({ indexNames: { contains: () => false }, createIndex() {}, add: record => { migrated = { ...record }; } }),
      deleteObjectStore(name) { assert.equal(name, 'thumbs'); dropped = true; resolve(); }
    };
    const source = { openCursor() {
      const req = {};
      queueMicrotask(() => {
        try {
          req.result = { value: old, primaryKey: 'https://site.test/old', continue: () => queueMicrotask(() => { req.result = null; req.onsuccess(); }) };
          req.onsuccess();
        } catch (error) { reject(error); }
      });
      return req;
    } };
    context.upgradeThumbnailStorage(db, { objectStore: () => source });
  });
  await finished;
  assert.equal(dropped, true);
  assert.ok(migrated.id);
  assert.equal(migrated.url, 'https://site.test/old');
  assert.equal(pixels.dataUrl, old.dataUrl);
  assert.equal(pixels.id, migrated.id);
  assert.equal(migrated.timestamp, old.timestamp);
  assert.equal(migrated.quotaBytes, context.thumbnailStorageBytes({ ...migrated, ...pixels }));
});

test('byte limit permits an exact fit, then rejects new writes without eviction', async () => {
  const h = createHarness();
  const sample = thumb('a');
  const cost = h.context.thumbnailStorageBytes(h.context.normalizeThumbnailRecord(sample));
  seedBulk(h, MAX_BYTES - cost);
  await h.context.saveThumbnail(sample, additional);
  await assert.rejects(h.context.saveThumbnail(thumb('b'), additional), limited);
  assert.deepEqual([...h.records.keys()], ['bulk', 'a']);
  await h.context.deleteThumbnail('bulk');
  await h.context.saveThumbnail(thumb('b'), additional);
  assert.equal(h.images.get('b').dataUrl, 'image');
});

test('count limit rejects another capture and does not delete existing snapshots', async () => {
  const h = createHarness();
  for (let i = 0; i < MAX_COUNT; i++) {
    const record = thumb('legacy-' + i);
    h.records.set(record.id, { ...record, quotaBytes: h.context.thumbnailStorageBytes(record) });
  }
  await assert.rejects(h.context.saveThumbnail(thumb('new'), additional), limited);
  assert.equal(h.records.size, MAX_COUNT);
  await h.context.clearAllThumbnails();
  await h.context.saveThumbnail(thumb('new'), additional);
  assert.deepEqual([...h.records.keys()], ['new']);
});

test('over-budget legacy databases permit reads and non-growing replacements, checking touches too', async () => {
  const h = createHarness();
  await h.context.saveThumbnail(thumb('a'), additional);
  seedBulk(h, MAX_BYTES + 1);
  assert.equal((await h.context.getThumbnailById('a')).dataUrl, 'image');
  await h.context.saveThumbnail(thumb('a', undefined, 'im'), additional);
  assert.equal(h.images.get('a').dataUrl, 'im');
  await h.context.touchThumbnail('a');
  await assert.rejects(h.context.touchThumbnail('a', { dataUrl: 'longer' }), limited);
  assert.equal(h.images.get('a').dataUrl, 'im');
  assert.equal(h.records.has('bulk'), true);
});

test('concurrent writes compete atomically for the last available bytes', async () => {
  const h = createHarness();
  const left = thumb('a');
  const right = thumb('b');
  const cost = h.context.thumbnailStorageBytes(h.context.normalizeThumbnailRecord(left));
  seedBulk(h, MAX_BYTES - cost);
  const results = await Promise.allSettled([h.context.saveThumbnail(left, additional), h.context.saveThumbnail(right, additional)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(r => r.status === 'rejected').reason.name, 'ThumbnailQuotaError');
  assert.equal(h.records.size, 2);
});

test('numeric retention metadata does not change quota, deletion by TTL releases space', async () => {
  const h = createHarness();
  const sample = thumb('a');
  await h.context.saveThumbnail(sample, additional);
  const initial = h.records.get('a');
  seedBulk(h, MAX_BYTES - initial.quotaBytes);
  const isOpen = record => record.url === h.records.get('bulk').url;
  await h.context.reconcileThumbnailRetention(isOpen, 1000, 10);
  assert.equal(h.records.get('a').closedAt, 1000);
  assert.equal(h.records.get('a').quotaBytes, h.context.thumbnailStorageBytes({ ...h.records.get('a'), ...h.images.get('a') }));
  await h.context.reconcileThumbnailRetention(isOpen, 1010, 10);
  assert.equal(h.records.has('a'), false);
  await h.context.saveThumbnail(thumb('b'), additional);
  assert.deepEqual([...h.records.keys()], ['bulk', 'b']);
});

test('the browser quota error at transaction commit also gives a recovery action', async () => {
  const h = createHarness();
  h.context.fullDb = { transaction() {
    const transaction = { objectStore: () => ({ transaction, clear: () => ({}) }) };
    queueMicrotask(() => {
      transaction.error = Object.assign(new Error('Disk quota reached'), { name: 'QuotaExceededError' });
      transaction.onabort();
    });
    return transaction;
  } };
  vm.runInContext('db = fullDb', h.context);
  await assert.rejects(h.context.clearAllThumbnails(), limited);
});

test('unexpected structured metadata cannot hide a payload from the application budget', async () => {
  const h = createHarness();
  const malformed = { ...thumb('a'), title: { nested: 'unexpected' } };
  assert.ok(h.context.thumbnailStorageBytes(malformed) > MAX_BYTES);
  await assert.rejects(h.context.saveThumbnail(malformed, additional), /Invalid thumbnail metadata/);
  assert.equal(h.records.size, 0);
});
