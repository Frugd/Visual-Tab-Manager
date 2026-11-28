const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { createHarness, sender } = require('./background-harness.cjs');

function manager(h, message) {
  return h.context.handleMessage(message, { id: h.browser.runtime.id, url: h.browser.runtime.getURL('manager/manager.html') });
}

test('list, search metadata and retention do not read any thumbnail or embedded favicon', async () => {
  const h = createHarness();
  const favIconUrl = 'data:image/png;base64,' + 'A'.repeat(10_000);
  await h.context.saveThumbnail({ id: 'first', url: 'https://one.test/', title: 'One', dataUrl: 'FIRST', favIconUrl });
  await h.context.saveThumbnail({ id: 'second', url: 'https://two.test/', title: 'Two', dataUrl: 'SECOND' });
  const reads = [];
  const original = h.context.auditDb.transaction.bind(h.context.auditDb);
  h.context.auditDb.transaction = (names, mode) => {
    const tx = original(names, mode);
    if (!names.includes('thumbnailImages')) return tx;
    const images = tx.objectStore('thumbnailImages');
    const get = images.get;
    images.get = id => { reads.push(id); return get(id); };
    return tx;
  };
  const { thumbnails } = await manager(h, { type: 'GET_ALL_THUMBNAILS' });
  const first = thumbnails.find(row => row.id === 'first');
  assert.equal(first.title, 'One');
  assert.equal(first.hasImage, true);
  assert.equal(first.favIconUrl, '');
  for (const meta of h.records.values()) {
    assert.equal('dataUrl' in meta, false);
    assert.ok(!meta.favIconUrl?.startsWith('data:'));
  }
  await h.context.reconcileThumbnailRetention(() => false, 1000, 500);
  assert.deepEqual(reads, []);
  const reply = await manager(h, { type: 'GET_THUMBNAIL_IMAGE', id: first.id });
  assert.equal(reply.dataUrl, 'FIRST');
  assert.equal(reply.imageRevision, first.imageRevision);
  assert.equal(reply.favIconUrl, favIconUrl);
  assert.deepEqual(reads, ['first']);
  // A URL is not a fallback for an ID, including when exactly one record would match.
  assert.equal((await manager(h, { type: 'GET_THUMBNAIL_IMAGE', id: first.url })).dataUrl, null);
  await h.context.reconcileThumbnailRetention(() => false, 1500, 500);
  assert.equal(h.images.size, 0);
  assert.equal(h.records.size, 0);
  assert.equal((await manager(h, { type: 'GET_THUMBNAIL_IMAGE', id: 'first' })).imageRevision, null);
  assert.deepEqual(reads, ['first']);
});

test('image reads require a manager document and a record ID', async () => {
  const h = createHarness();
  const message = { type: 'GET_THUMBNAIL_IMAGE', id: 'private-id' };
  await h.context.saveThumbnail({ id: message.id, url: 'https://one.test/', dataUrl: 'PIXELS' });
  const page = { id: 42, url: 'https://one.test/' };
  for (const source of [sender(page), { id: h.browser.runtime.id, url: h.browser.runtime.getURL('popup/popup.html') }]) {
    const denied = await h.context.handleMessage(message, source);
    assert.equal(denied.ok, false);
    assert.equal('dataUrl' in denied, false);
  }
  assert.equal((await manager(h, { type: message.type })).ok, false);
  assert.equal((await h.context.handleMessage(message, { id: h.browser.runtime.id,
    url: h.browser.runtime.getURL('manager2/manager2.html?window=9') })).dataUrl, 'PIXELS');
});

test('image revisions distinguish same-millisecond replacements and survive metadata-only touches', async () => {
  const h = createHarness();
  vm.runInContext('Date.now = () => 4000', h.context);
  const source = { id: 'live', url: 'https://one.test/', sourceTabId: 7, cookieStoreId: 'firefox-default', captureSession: 'one' };
  await h.context.saveThumbnail({ ...source, dataUrl: 'OLD' });
  await h.context.saveThumbnail({ ...source, dataUrl: 'NEW' });
  const first = await manager(h, { type: 'GET_THUMBNAIL_IMAGE', id: 'live' });
  assert.equal(first.dataUrl, 'NEW');
  assert.equal(first.imageRevision, 4001);
  assert.equal(h.records.get('live').capturedAt, 4000);
  vm.runInContext('Date.now = () => 5000', h.context);
  await h.context.touchThumbnail(source.id);
  const [meta] = (await manager(h, { type: 'GET_ALL_THUMBNAILS' })).thumbnails;
  assert.equal(meta.imageRevision, first.imageRevision);
  assert.equal(meta.timestamp, 5000);
  assert.equal(h.records.get('live').capturedAt, 4000);
});

test('a failed multi-store write rolls back pixels and metadata together', async () => {
  const h = createHarness();
  await h.context.saveThumbnail({ id: 'one', url: 'https://one.test/', dataUrl: 'ORIGINAL' });
  const original = h.context.auditDb.transaction.bind(h.context.auditDb);
  let pixelsWritten = false;
  h.context.auditDb.transaction = (names, mode) => {
    const tx = original(names, mode);
    if (mode === 'readwrite') {
      const pixels = tx.objectStore('thumbnailImages');
      const put = pixels.put;
      pixels.put = image => {
        const request = put(image);
        request.onsuccess = () => {
          pixelsWritten = true;
          tx.abort(); // Interrupt after the first store write has succeeded.
        };
        return request;
      };
    }
    return tx;
  };
  await assert.rejects(h.context.saveThumbnail({ id: 'one', url: 'https://one.test/', dataUrl: 'SMALL' }), /transaction aborted/i);
  assert.equal(pixelsWritten, true);
  assert.equal(h.images.get('one').dataUrl, 'ORIGINAL');
  assert.equal(h.records.get('one').imageLength, 'ORIGINAL'.length);
});
