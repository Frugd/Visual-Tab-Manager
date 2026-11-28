// Exercises the shipped controller and IndexedDB adapter without browser/profile access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { keyRange, indexEntries } = require('./background-harness.cjs');

const packageDir = path.join(__dirname, '..', 'src');
const background = fs.readFileSync(path.join(packageDir, 'background.js'), 'utf8');
const retention = fs.readFileSync(path.join(packageDir, 'shared', 'thumbnail-retention.js'), 'utf8');
const copy = value => value === undefined ? undefined : structuredClone(value);
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// Read/write transactions are queued, operate on their own current snapshot,
// and publish changes only on commit. An aborted transaction rolls them back.
function createDatabase(initial = []) {
  let committed = new Map(initial.map(({ dataUrl, ...record }) => [record.id, copy(record)]));
  let images = new Map(initial.filter(record => record.dataUrl !== undefined).map(({ id, dataUrl }) => [id, { id, dataUrl }]));
  const queued = [];
  let active = false;
  const db = {
    failNextCommit: false,
    beforeNextCommit: null,
    records: () => [...committed.values()].map(value => copy({ ...value, ...images.get(value.id) })),
    transaction(stores, mode) {
      let snapshot;
      let imageSnapshot;
      let started = false;
      let ended = false;
      let scheduled = false;
      const requests = [];
      const transaction = {
        error: null,
        objectStore: name => name === 'thumbnailImages' ? imageStore : store,
        abort(error = new Error('Transaction aborted')) {
          if (ended) return;
          ended = true;
          transaction.error = error;
          transaction.onabort?.({ target: transaction });
          if (started) {
            active = false;
            setImmediate(startNext);
          }
        }
      };
      const enqueue = operation => {
        const request = {};
        requests.push(() => {
          request.result = operation(request);
          request.onsuccess?.({ target: request });
        });
        schedule();
        return request;
      };
      const imageStore = {
        transaction,
        get: key => enqueue(() => copy(imageSnapshot.get(key))),
        put: image => enqueue(() => { imageSnapshot.set(image.id, copy(image)); return image.id; }),
        delete: key => enqueue(() => { imageSnapshot.delete(key); }),
        clear: () => enqueue(() => { imageSnapshot.clear(); })
      };
      const store = {
        transaction,
        get: key => enqueue(() => copy(snapshot.get(key))),
        getAll: () => enqueue(() => [...snapshot.values()].map(copy)),
        put: record => enqueue(() => { snapshot.set(record.id, copy(record)); return record.id; }),
        delete: key => enqueue(() => { snapshot.delete(key); }),
        clear: () => enqueue(() => { snapshot.clear(); }),
        index: key => ({
          getAll: value => enqueue(() => [...snapshot.values()].filter(record => record[key] === value).map(copy)),
          openKeyCursor: (range, direction) => store.openCursor(key, range, direction)
        }),
        openCursor(indexKey, range, direction) {
          const request = {};
          let keys;
          let index = 0;
          const deliver = () => {
            keys ||= indexKey ? indexEntries(snapshot, indexKey, range, direction) :
              [...snapshot.keys()].map(primaryKey => ({ primaryKey }));
            while (index < keys.length && !snapshot.has(keys[index].primaryKey)) index++;
            const key = keys[index]?.primaryKey;
            request.result = index >= keys.length ? null : indexKey ? {
              ...keys[index],
              continue() { index++; requests.push(deliver); schedule(); }
            } : {
              value: copy(snapshot.get(key)),
              update: record => enqueue(() => { snapshot.set(key, copy(record)); return key; }),
              delete: () => enqueue(() => { snapshot.delete(key); }),
              continue() { index++; requests.push(deliver); schedule(); }
            };
            request.onsuccess?.({ target: request });
          };
          requests.push(deliver);
          schedule();
          return request;
        }
      };
      function schedule() {
        if (!started || ended || scheduled) return;
        scheduled = true;
        setImmediate(async () => {
          scheduled = false;
          if (ended) return;
          if (requests.length) {
            try { requests.shift()(); } catch (error) { transaction.abort(error); }
            schedule();
            return;
          }
          const beforeCommit = db.beforeNextCommit;
          db.beforeNextCommit = null;
          if (beforeCommit) await beforeCommit();
          if (ended) return;
          if (db.failNextCommit) {
            db.failNextCommit = false;
            transaction.abort(new Error('Simulated commit failure'));
            return;
          }
          ended = true;
          if (mode === 'readwrite') { committed = snapshot; images = imageSnapshot; }
          transaction.oncomplete?.({ target: transaction });
          active = false;
          startNext();
        });
      }
      queued.push(() => {
        if (ended) { active = false; setImmediate(startNext); return; }
        snapshot = new Map([...committed].map(([key, record]) => [key, copy(record)]));
        imageSnapshot = new Map(images);
        started = true;
        schedule();
      });
      setImmediate(startNext);
      return transaction;
    }
  };
  function startNext() {
    if (active || !queued.length) return;
    active = true;
    queued.shift()();
  }
  return db;
}

function harness(initial = []) {
  const db = createDatabase(initial);
  const state = { now: 1000, settings: { closedTabTTL: 1800000 }, tabs: [], notifications: 0 };
  let sequence = 0;
  const context = vm.createContext({
    console, Date, Set, Map, IDBKeyRange: keyRange, auditDb: db,
    crypto: { randomUUID: () => `generated-${++sequence}` }
  });
  const storageSource = background.slice(0, background.indexOf('const SEL_PREFIX'))
    .replace(/^import .*;\r?\n/gm, '');
  vm.runInContext(storageSource, context, { filename: 'background-storage.js' });
  vm.runInContext('db = auditDb;', context);
  vm.runInContext(retention.replace('export function ', 'function '), context, { filename: 'thumbnail-retention.js' });
  const createController = (overrides = {}) => context.createThumbnailRetention({
    getSettings: async () => state.settings,
    getOpenTabs: async () => state.tabs,
    reconcileRecords: (...args) => context.reconcileThumbnailRetention(...args),
    notifyChanged: () => { state.notifications++; },
    now: () => state.now,
    ...overrides
  });
  return { db, state, context, createController, controller: createController() };
}

async function main() {
  {
    const h = harness([{ id: 'legacy', url: 'https://closed.test', dataUrl: 'IMAGE' }]);
    h.state.settings = {};
    await h.controller.requestSweep();
    assert.equal(h.db.records()[0].closedAt, 1000);
    h.state.now += 1800000 - 1;
    await h.createController().requestSweep();
    assert.equal(h.db.records()[0].closedAt, 1000, 'restart must retain the original deadline');
    h.state.now++;
    await h.createController().requestSweep();
    assert.equal(h.db.records().length, 0, 'default TTL expires without any manager page');
    assert.equal(h.state.notifications, 2, 'only committed changes notify the UI');
    assert.equal(h.context.normalizeThumbnailRecord({ closedAt: 0 }).closedAt, 0);
    assert.equal(h.context.normalizeThumbnailRecord({}).closedAt, null);
    console.log('PASS: legacy migration, default TTL, persisted restart deadline and zero timestamp');
  }
  {
    const h = harness([
      { id: 'a', url: 'https://closed.test', closedAt: 0, dataUrl: 'A' },
      { id: 'b', url: 'https://closed.test', closedAt: 0, dataUrl: 'B' },
      { id: 'open', url: 'https://open.test', closedAt: 0, dataUrl: 'OPEN' }
    ]);
    h.state.now = 1800000;
    h.state.tabs = [
      { url: 'https://closed.test', incognito: true },
      { url: 'https://open.test', incognito: false }
    ];
    await h.controller.requestSweep();
    assert.deepEqual(h.db.records(), [{ id: 'open', url: 'https://open.test', closedAt: null, dataUrl: 'OPEN' }]);
    h.state.tabs = [];
    h.state.now += 100;
    await h.controller.requestSweep();
    assert.equal(h.db.records()[0].closedAt, 1800100);
    h.state.tabs = [{ url: 'https://open.test' }];
    await h.controller.requestSweep();
    assert.equal(h.db.records()[0].closedAt, null);
    h.state.tabs = [];
    h.state.now += 100;
    await h.controller.requestSweep();
    assert.equal(h.db.records()[0].closedAt, 1800200, 'reopening resets the next genuine closure');
    console.log('PASS: duplicate expiry, private tabs do not retain ordinary images, reopen and close');
  }
  {
    const h = harness([{ id: 'a', url: 'https://closed.test', closedAt: 0 }]);
    h.state.settings.closedTabTTL = 0;
    h.state.now = 1800001;
    await h.controller.requestSweep();
    assert.equal(h.db.records()[0].closedAt, 0, 'disabled deletion preserves the known close time');
    h.state.settings.closedTabTTL = 1800000;
    await h.controller.requestSweep();
    assert.equal(h.db.records().length, 0);
    console.log('PASS: TTL zero disables deletion and re-enabling applies the persisted deadline');
  }
  {
    const h = harness([{ id: 'a', url: 'https://closed.test', closedAt: 0 }]);
    h.state.now = 1800001;
    h.db.failNextCommit = true;
    await assert.rejects(h.controller.requestSweep(), /Simulated commit failure/);
    assert.equal(h.db.records()[0].closedAt, 0);
    assert.equal(h.state.notifications, 0);
    await h.controller.requestSweep();
    assert.equal(h.db.records().length, 0);
    const failedQuery = h.createController({ getOpenTabs: async () => { throw new Error('Tab query failed'); } });
    await assert.rejects(failedQuery.requestSweep(), /Tab query failed/);
    assert.equal(h.state.notifications, 1);
    console.log('PASS: commit/query failures reject safely; expiry retries without resetting closedAt');
  }
  {
    const h = harness([{ id: 'a', url: 'https://closed.test', closedAt: 0 }]);
    h.state.now = 1800001;
    const gate = deferred();
    const reachedCommit = deferred();
    h.db.beforeNextCommit = () => { reachedCommit.resolve(); return gate.promise; };
    let completed = false;
    const sweep = h.controller.requestSweep().then(() => { completed = true; });
    await reachedCommit.promise;
    assert.equal(completed, false);
    assert.equal(h.state.notifications, 0);
    assert.equal(h.db.records().length, 1);
    gate.resolve();
    await sweep;
    assert.equal(h.state.notifications, 1);
    assert.equal(h.db.records().length, 0);
    console.log('PASS: completion and notifications wait for transaction commit');
  }
  {
    const h = harness();
    const gate = deferred();
    let calls = 0;
    let active = 0;
    let peak = 0;
    const observedOpen = [];
    const controller = h.createController({ reconcileRecords: async isOpen => {
      calls++;
      peak = Math.max(peak, ++active);
      observedOpen.push(isOpen({ url: 'https://latest.test' }));
      if (calls === 1) await gate.promise;
      active--;
      return false;
    } });
    const first = controller.requestSweep();
    await tick();
    h.state.tabs = [{ url: 'https://latest.test' }];
    const pending = [controller.requestSweep(), controller.requestSweep(), controller.requestSweep()];
    gate.resolve();
    await Promise.all([first, ...pending]);
    assert.equal(calls, 2);
    assert.equal(peak, 1);
    assert.deepEqual(observedOpen, [false, true]);
    console.log('PASS: concurrent requests serialize and coalesce into one fresh follow-up snapshot');
  }
  {
    const h = harness([{ id: 'a', url: 'https://old.test', dataUrl: 'OLD', timestamp: 1, closedAt: 0 }]);
    h.state.now = 1800001;
    const capture = h.context.saveThumbnail({ id: 'a', url: 'https://new.test', title: 'New capture', dataUrl: 'NEW' }, { replaceExisting: false });
    const sweep = h.controller.requestSweep();
    await Promise.all([capture, sweep]);
    const [record] = h.db.records();
    assert.equal(record.url, 'https://new.test');
    assert.equal(record.dataUrl, 'NEW');
    assert.equal(record.title, 'New capture');
    assert.equal(record.closedAt, h.state.now);
    await h.context.touchThumbnail('a');
    assert.equal(h.db.records()[0].closedAt, h.state.now);
    console.log('PASS: queued captures retain current image/URL; touch preserves retention metadata');
  }
  {
    const h = harness([{ id: 'reopened', url: 'https://reopened.test', closedAt: 0, dataUrl: 'KEEP' }]);
    h.state.now = 1800001;
    const gate = deferred();
    const queryStarted = deferred();
    let queries = 0;
    const controller = h.createController({ getOpenTabs: async () => {
      const snapshot = h.state.tabs.map(copy);
      if (++queries === 1) { queryStarted.resolve(); await gate.promise; }
      return snapshot;
    } });
    const first = controller.requestSweep();
    await queryStarted.promise;
    h.state.tabs = [{ url: 'https://reopened.test' }];
    const reopened = controller.requestSweep();
    gate.resolve();
    await Promise.all([first, reopened]);
    assert.equal(queries, 2);
    assert.equal(h.db.records()[0].dataUrl, 'KEEP');
    assert.equal(h.db.records()[0].closedAt, null);
    console.log('PASS: tab event during a pending query discards the stale snapshot before deletion');
  }
  {
    const h = harness([{ id: 'reopened', url: 'https://reopened.test', closedAt: 0, dataUrl: 'KEEP' }]);
    h.state.now = 1800001;
    const gate = deferred();
    const reachedCommit = deferred();
    h.db.beforeNextCommit = () => { reachedCommit.resolve(); return gate.promise; };
    const first = h.controller.requestSweep();
    await reachedCommit.promise;
    h.state.tabs = [{ url: 'https://reopened.test' }];
    const reopened = h.controller.requestSweep();
    gate.resolve();
    await Promise.all([first, reopened]);
    assert.equal(h.db.records()[0].dataUrl, 'KEEP');
    assert.equal(h.db.records()[0].closedAt, null);
    assert.equal(h.state.notifications, 1, 'aborted stale deletion must not notify');
    console.log('PASS: reopen before commit aborts and rolls back an already queued deletion');
  }
  {
    const h = harness([{ id: 'queued', url: 'https://queued.test', closedAt: 0, dataUrl: 'KEEP' }]);
    h.state.now = 1800001;
    const gate = deferred();
    const blockerReached = deferred();
    h.db.beforeNextCommit = () => { blockerReached.resolve(); return gate.promise; };
    const blocker = h.context.saveThumbnail({ id: 'other', url: 'https://other.test', dataUrl: 'OTHER' }, { replaceExisting: false });
    await blockerReached.promise;
    const adapterReached = deferred();
    const controller = h.createController({ reconcileRecords: (...args) => {
      adapterReached.resolve();
      return h.context.reconcileThumbnailRetention(...args);
    } });
    const first = controller.requestSweep();
    await adapterReached.promise;
    await tick();
    h.state.tabs = [{ url: 'https://queued.test' }];
    const reopened = controller.requestSweep();
    gate.resolve();
    await Promise.all([blocker, first, reopened]);
    const saved = h.db.records().find(record => record.id === 'queued');
    assert.equal(saved.dataUrl, 'KEEP');
    assert.equal(saved.closedAt, null);
    console.log('PASS: tab event cancels a stale transaction waiting behind another database write');
  }
  {
    const h = harness([{ id: 'disabled', url: 'https://disabled.test', closedAt: 0 }]);
    h.state.now = 1800001;
    const gate = deferred();
    const reachedCommit = deferred();
    h.db.beforeNextCommit = () => { reachedCommit.resolve(); return gate.promise; };
    const first = h.controller.requestSweep();
    await reachedCommit.promise;
    h.state.settings.closedTabTTL = 0;
    const disabled = h.controller.requestSweep();
    gate.resolve();
    await Promise.all([first, disabled]);
    assert.equal(h.db.records()[0].closedAt, 0);
    assert.equal(h.state.notifications, 0);
    console.log('PASS: disabling TTL during deletion rolls back the pending transaction');
  }
  {
    const h = harness();
    const listeners = {};
    const event = name => ({ addListener: listener => { listeners[name] = listener; } });
    let alarm;
    let creates = 0;
    h.context.getSettings = async () => h.state.settings;
    h.context.getCaptureSession = async () => 'lifecycle-session';
    h.context.notifyThumbnailsChanged = () => { h.state.notifications++; };
    h.context.browser = {
      alarms: {
        get: async () => alarm,
        create: async (name, options) => { alarm = { name, ...options }; creates++; },
        onAlarm: event('alarm')
      },
      tabs: {
        query: async () => h.state.tabs,
        onCreated: event('created'), onRemoved: event('removed'), onUpdated: event('updated')
      },
      runtime: { onStartup: event('startup') }
    };
    const begin = background.indexOf('const THUMBNAIL_RETENTION_ALARM');
    const end = background.indexOf('async function initializeExtension()', begin);
    assert.ok(begin >= 0 && end > begin);
    vm.runInContext(background.slice(begin, end), h.context);
    await listeners.startup();
    assert.equal(creates, 1);
    assert.equal(alarm.periodInMinutes, 1);
    await h.context.ensureThumbnailRetentionAlarm();
    assert.equal(creates, 1, 'ordinary background wake must not postpone an existing alarm');
    alarm = undefined;
    await listeners.startup();
    assert.equal(creates, 2, 'alarm is recreated after browser restart');
    await h.context.saveThumbnail({ id: 'event', url: 'https://event.test', dataUrl: 'EVENT' }, { replaceExisting: false });
    await listeners.removed();
    assert.equal(Number.isFinite(h.db.records()[0].closedAt), true);
    h.state.tabs = [{ url: 'https://event.test' }];
    await listeners.created();
    assert.equal(h.db.records()[0].closedAt, null);
    h.state.tabs = [];
    await listeners.updated(1, { url: 'https://another.test' });
    assert.equal(Number.isFinite(h.db.records()[0].closedAt), true);
    await listeners.alarm({ name: 'vtm-thumbnail-retention' });
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'manifest.json'), 'utf8'));
    assert.ok(manifest.permissions.includes('alarms'));
    console.log('PASS: alarm recovery and tab create/remove/navigation listeners operate without manager UI');
  }
  console.log('Background TTL regression checks passed; no browser or user profile was accessed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
