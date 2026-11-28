// In-memory adapters for the actual background source. No browser/profile access.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const packageDir = path.join(__dirname, '..', 'src');
const clone = value => value === undefined ? undefined : structuredClone(value);
const noop = () => {};

function event() {
  const listeners = new Set();
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    emit: (...args) => [...listeners].forEach(listener => listener(...args)),
    size: () => listeners.size
  };
}

const livePreviewFields = ["captureSession", "sourceTabId", "liveStore", "url", "imageRevision", "capturedAt", "imageLength", "quotaBytes"];
const keyRange = { bound: (lower, upper) => ({ lower, upper }) };

function compareKeys(left, right) {
  if (!Array.isArray(left)) return left < right ? -1 : left > right ? 1 : 0;
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const order = compareKeys(left[i], right[i]);
    if (order) return order;
  }
  return left.length - right.length;
}

function indexEntries(records, name, range, direction) {
  const rows = [];
  for (const record of records.values()) {
    const key = name === "livePreview" ? livePreviewFields.map(field => record[field]) : record[name];
    if (key == null || (Array.isArray(key) && key.some(component => component == null))) continue;
    if (range && (compareKeys(key, range.lower) < 0 || compareKeys(key, range.upper) > 0)) continue;
    rows.push({ key, primaryKey: record.id });
  }
  rows.sort((a, b) => compareKeys(a.key, b.key) || compareKeys(a.primaryKey, b.primaryKey));
  return direction === "prev" ? rows.reverse() : rows;
}

function memoryDatabase(records, images = new Map()) {
  const waiting = [];
  let busy = false;
  const startNext = () => {
    if (busy || !waiting.length) return;
    busy = true;
    waiting.shift()();
  };
  return {
    transaction(stores, mode) {
      let values;
      let imageValues;
      let started = false;
      const beforeStart = [];
      let pending = 0;
      let finished = false;
      const schedule = callback => started ? queueMicrotask(callback) : beforeStart.push(callback);
      const release = () => { busy = false; queueMicrotask(startNext); };
      const transaction = {
        abort() {
          if (finished) return;
          finished = true;
          queueMicrotask(() => { transaction.onabort?.(); release(); });
        },
        objectStore(name = 'thumbs_v2') {
          if (!stores.includes(name)) throw new Error('Store is outside the transaction: ' + name);
          return name === 'thumbnailImages' ? imageStore : store;
        }
      };
      const finish = () => queueMicrotask(() => {
        if (finished || pending) return;
        finished = true;
        if (mode === 'readwrite') {
          records.clear();
          for (const [id, value] of values) records.set(id, value);
          images.clear();
          for (const [id, value] of imageValues) images.set(id, value);
        }
        transaction.oncomplete?.();
        release();
      });
      function request(action, existingRequest = {}) {
        pending++;
        schedule(() => {
          if (finished) return;
          try {
            existingRequest.result = clone(action());
            existingRequest.onsuccess?.({ target: existingRequest });
          } catch (error) {
            transaction.error = error;
            existingRequest.error = error;
            existingRequest.onerror?.();
            transaction.onerror?.();
            transaction.abort();
          }
          pending--;
          finish();
        });
        return existingRequest;
      }
      const imageStore = {
        transaction,
        put(image) { return request(() => { imageValues.set(image.id, clone(image)); return image.id; }); },
        get(id) { return request(() => imageValues.get(id)); },
        delete(id) { return request(() => { imageValues.delete(id); }); },
        clear() { return request(() => imageValues.clear()); }
      };
      const store = {
        transaction,
        put(record) { return request(() => { values.set(record.id, clone(record)); return record.id; }); },
        get(id) { return request(() => values.get(id)); },
        getAll() { return request(() => [...values.values()]); },
        delete(id) { return request(() => { values.delete(id); }); },
        clear() { return request(() => values.clear() && undefined); },
        index(key) {
          return {
            getAll: value => request(() => [...values.values()].filter(record => record[key] === value)),
            openKeyCursor: (range, direction) => cursorRequest(key, range, direction)
          };
        },
        openCursor: () => cursorRequest()
      };
      function cursorRequest(indexKey, range, direction) {
        let keys;
        let index = 0;
        const req = {};
        function advance() {
          pending++;
          schedule(() => {
            if (finished) return;
            keys ||= indexKey ? indexEntries(values, indexKey, range, direction) :
              [...values.keys()].map(primaryKey => ({ primaryKey }));
            const entry = keys[index++];
            const id = entry?.primaryKey;
            req.result = id === undefined ? null : indexKey ? {
              ...entry, continue: advance
            } : {
              value: clone(values.get(id)),
              update: value => store.put(value),
              delete: () => store.delete(id),
              continue: advance
            };
            req.onsuccess?.({ target: req });
            pending--;
            finish();
          });
        }
        advance();
        return req;
      }
      waiting.push(() => {
        values = mode === 'readwrite' ? new Map(records) : records;
        imageValues = mode === 'readwrite' ? new Map(images) : images;
        started = true;
        beforeStart.forEach(callback => queueMicrotask(callback));
        if (!pending) finish();
      });
      queueMicrotask(startNext);
      return transaction;
    }
  };
}

function createHarness(options = {}) {
  const records = options.records || new Map();
  const images = options.images || new Map();
  const notifications = [];
  const tabState = new Map();
  const settings = { backgroundCaptureEnabled: false, closedTabTTL: 1800000, ...options.settings };
  const documentToken = 'audit-document-token';
  const session = options.session || {};
  const local = {};
  const browser = {
    runtime: {
      id: 'audit-extension', getURL: p => `moz-extension://audit/${p}`, onMessage: event(), onStartup: event(),
      sendMessage: async message => { notifications.push(clone(message)); }
    },
    windows: { onRemoved: event() },
    commands: { onCommand: event() },
    tabs: {
      onActivated: event(), onUpdated: event(), onRemoved: event(), onAttached: event(), onDetached: event(), onCreated: event(), onZoomChange: event(),
      getZoom: async () => options.zoom || 1,
      get: async id => { if (!tabState.has(id)) throw new Error('Tab disappeared'); return clone(tabState.get(id)); },
      query: async query => [...tabState.values()].filter(tab =>
        (query.windowId === undefined || query.windowId === tab.windowId) && (!query.active || tab.active)).map(clone),
      captureTab: async id => `data:image/jpeg;base64,TAB_${id}_TEST_MARKER`,
      captureVisibleTab: async windowId => `data:image/jpeg;base64,TAB_${[...tabState.values()].find(tab => tab.windowId === windowId && tab.active)?.id}_TEST_MARKER`
    },
    scripting: { executeScript: async () => [{ frameId: 0, result: documentToken }], getRegisteredContentScripts: async () => [] },
    permissions: { onAdded: event(), onRemoved: event(), contains: async () => options.allUrls !== false },
    alarms: { onAlarm: event(), get: async () => ({ periodInMinutes: 1 }), create: async () => {} },
    storage: { session: {
      get: async key => ({ [key]: session[key] }),
      set: async value => Object.assign(session, value)
    }, local: {
      get: async keys => Object.fromEntries(
        Object.entries({ ...local, vtm_runtime_settings: { ...settings } })
          .filter(([key]) => keys == null || [].concat(keys).includes(key))),
      set: async ({ vtm_runtime_settings, ...values }) => {
        if (vtm_runtime_settings) Object.assign(settings, vtm_runtime_settings);
        Object.assign(local, clone(values));
      },
      remove: async keys => { for (const key of [].concat(keys)) delete local[key]; }
    }, sync: { get: async () => ({}) } }
  };
  const context = vm.createContext({
    browser, URL, URLSearchParams, IDBKeyRange: keyRange, console: { log: noop, error: noop },
    setInterval: noop, self: { addEventListener: noop },
    crypto: { randomUUID }, auditDb: memoryDatabase(records, images)
  });
  const retentionSource = fs.readFileSync(path.join(packageDir, 'shared', 'thumbnail-retention.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(retentionSource, context, { filename: 'thumbnail-retention.js' });
  const backgroundSource = fs.readFileSync(path.join(packageDir, 'background.js'), 'utf8')
    .replace(/^import .*;\r?$/gm, '')
    .replace(/^initializeExtension\(\)\.catch.*$/m, '// Startup disabled in audit harness.');
  vm.runInContext(backgroundSource, context, { filename: 'background.js' });
  vm.runInContext('db = auditDb; initDB = async () => db; getImageDimensions = async () => ({ width: 100, height: 100 });', context);
  return { context, browser, records, images, tabState, settings, notifications, documentToken };
}

function sender(tab) { return { id: 'audit-extension', url: tab.url, tab: clone(tab), frameId: 0 }; }
function captureMessage(tab, source = 'manual-element', documentToken = 'audit-document-token') {
  return {
    type: 'CAPTURE_AND_SAVE', source, documentToken,
    url: tab.url, hostname: new URL(tab.url).hostname, title: tab.title,
    documentRect: { x: 0, y: 0, width: 100, height: 100, dpr: 1 }
  };
}
module.exports = { createHarness, sender, captureMessage, packageDir, clone, memoryDatabase, keyRange, indexEntries };
