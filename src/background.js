/**
 * background.js - Firefox background event page for Visual Tab Manager
 */

import { createThumbnailRetention } from "./shared/thumbnail-retention.js";

/* ═══════════════════════════════════════════════
   IndexedDB
   ═══════════════════════════════════════════════ */

let db = null;
const DB_NAME = "vtm-thumbnails";
const DB_VERSION = 5;
const STORE = "thumbs_v2";
const IMAGE_STORE = "thumbnailImages";
const MAX_THUMBNAIL_BYTES = 64 * 1024 * 1024;
const MAX_THUMBNAIL_COUNT = 2000;
const AUTO_PREVIEW_MAX_AGE_MS = 5 * 60 * 1000;
const inFlightAutoCaptures = new Set();
const CAPTURE_SESSION_KEY = "vtm_capture_session";
let captureSessionPromise;

function getCaptureSession() {
  if (!captureSessionPromise) {
    captureSessionPromise = (async () => {
      const stored = await browser.storage.session.get(CAPTURE_SESSION_KEY);
      if (typeof stored[CAPTURE_SESSION_KEY] === "string" && stored[CAPTURE_SESSION_KEY]) {
        return stored[CAPTURE_SESSION_KEY];
      }
      const token = crypto.randomUUID();
      await browser.storage.session.set({ [CAPTURE_SESSION_KEY]: token });
      return token;
    })().catch(error => {
      captureSessionPromise = null;
      throw error;
    });
  }
  return captureSessionPromise;
}

function sourceOfTab(tab, captureSession) {
  return {
    captureSession,
    sourceTabId: tab.id,
    cookieStoreId: tab.cookieStoreId || null
  };
}

function splitThumbnailRecord(record, imageRevision) {
  // A missing index component excludes manual and legacy snapshots. The empty
  // string is the indexable representation of a live tab with no store ID.
  if (record.captureSession && Number.isInteger(record.sourceTabId) && record.manualSnapshot !== true) {
    record.liveStore = record.cookieStoreId || "";
  } else {
    delete record.liveStore;
  }
  record.quotaBytes = thumbnailStorageBytes(record);
  const { dataUrl, favIconUrl, ...metadata } = record;
  const image = { id: record.id, dataUrl };
  // An embedded favicon can itself be a large image. Keep it with the pixels.
  if (typeof favIconUrl === "string" && favIconUrl.length <= 2048 && !/^data:/i.test(favIconUrl)) {
    metadata.favIconUrl = favIconUrl;
  } else if (favIconUrl !== undefined) {
    image.favIconUrl = favIconUrl;
  }
  metadata.imageLength = typeof dataUrl === "string" ? dataUrl.length : 0;
  metadata.imageRevision = imageRevision;
  metadata.capturedAt = Number.isFinite(record.capturedAt) ? record.capturedAt : (Number.isFinite(record.timestamp) ? record.timestamp : 0);
  return { metadata, image };
}

function newestLivePreviewKey(store, source, url) {
  const scope = [source.captureSession, source.sourceTabId, source.cookieStoreId || "", url];
  // Revision, capture time, string length and quota bytes are numeric. Read only the newest
  // matching index entry even if two archived live previews were rebound.
  const range = IDBKeyRange.bound(scope, [...scope, Infinity, Infinity, Infinity, Infinity]);
  return store.index("livePreview").openKeyCursor(range, "prev");
}

function createThumbnailStore(database) {
  const store = database.createObjectStore(STORE, { keyPath: "id" });
  store.createIndex("hostname", "hostname", { unique: false });
  store.createIndex("timestamp", "timestamp", { unique: false });
  store.createIndex("url", "url", { unique: false });
  return store;
}

function buildThumbnailId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  return `thumb-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function thumbnailStorageBytes(record) {
  // Application budget for encoded images and metadata, independent of how
  // IndexedDB compresses pages. Reserve fixed space for keys/numeric fields.
  let bytes = 256;
  for (const value of Object.values(record)) {
    // Persist legacy records even if their payload was not the normal string
    // format. Treat an unknown representation as over budget until removed.
    if (value !== null && typeof value === "object") return MAX_THUMBNAIL_BYTES + 1;
    if (typeof value !== "string") continue;
    // JPEG data URLs are ASCII. For other strings budget up to 3 UTF-8 bytes
    // per UTF-16 code unit without allocating another copy of the image.
    bytes += value.length * (/[^\x00-\x7f]/.test(value) ? 3 : 1);
  }
  return bytes;
}

function thumbnailQuotaError() {
  const error = new Error("Thumbnail storage is full. Delete thumbnails in the manager and try again.");
  error.name = "ThumbnailQuotaError";
  return error;
}

function upgradeThumbnailStorage(database, transaction) {
  const hasCurrentStore = database.objectStoreNames.contains(STORE);
  const store = hasCurrentStore ? transaction.objectStore(STORE) : createThumbnailStore(database);
  if (!store.indexNames.contains("quotaBytes")) store.createIndex("quotaBytes", "quotaBytes");
  if (store.indexNames.contains("livePreview")) store.deleteIndex("livePreview");
  store.createIndex("livePreview", ["captureSession", "sourceTabId", "liveStore", "url", "imageRevision", "capturedAt", "imageLength", "quotaBytes"]);
  const images = database.createObjectStore(IMAGE_STORE, { keyPath: "id" });
  function migrate(record) {
    const { metadata, image } = splitThumbnailRecord(record, Number.isFinite(record.timestamp) ? record.timestamp : 0);
    images.put(image);
    return metadata;
  }

  if (!hasCurrentStore && database.objectStoreNames.contains("thumbs")) {
    // Direct upgrade from v1 (URL keys). Copy first; all schema/data changes
    // roll back together if any write or the versionchange commit fails.
    const request = transaction.objectStore("thumbs").openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        database.deleteObjectStore("thumbs");
        return;
      }
      const record = { ...cursor.value, id: buildThumbnailId(), url: cursor.value.url || String(cursor.primaryKey) };
      store.add(migrate(record));
      cursor.continue();
    };
  } else if (hasCurrentStore) {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      cursor.update(migrate(cursor.value));
      cursor.continue();
    };
  }
}

function normalizeThumbnailRecord(data, overrides = {}) {
  const url = overrides.url ?? data.url ?? String(Date.now());
  const timestamp = overrides.timestamp ?? data.timestamp ?? Date.now();
  const closedAt = Object.prototype.hasOwnProperty.call(overrides, "closedAt")
    ? overrides.closedAt
    : data.closedAt;

  return {
    id: overrides.id ?? data.id ?? buildThumbnailId(),
    url,
    captureSession: data.captureSession ?? null,
    sourceTabId: data.sourceTabId ?? null,
    cookieStoreId: data.cookieStoreId ?? null,
    manualSnapshot: data.manualSnapshot === true,
    hostname: overrides.hostname ?? data.hostname ?? "unknown",
    title: overrides.title ?? data.title ?? url ?? "Untitled",
    dataUrl: overrides.dataUrl ?? data.dataUrl ?? "",
    favIconUrl: overrides.favIconUrl ?? data.favIconUrl ?? "",
    selector: overrides.selector ?? data.selector ?? "",
    imageWidth: overrides.imageWidth ?? data.imageWidth ?? 0,
    imageHeight: overrides.imageHeight ?? data.imageHeight ?? 0,
    timestamp,
    closedAt: Number.isFinite(closedAt) && closedAt >= 0 ? closedAt : null
  };
}

async function initDB() {
  if (db) return db;
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const connection = req.result;
      db = connection;
      connection.onversionchange = () => {
        connection.close();
        if (db === connection) db = null;
      };
      resolve(connection);
    };
    req.onupgradeneeded = () => upgradeThumbnailStorage(req.result, req.transaction);
  });
}

function idbTransaction(mode) {
  return db.transaction([STORE], mode).objectStore(STORE);
}

function runThumbnailWrite(operation) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE, IMAGE_STORE], "readwrite");
    let result;
    let failure;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => {
      const error = failure || transaction.error || new Error("Thumbnail transaction aborted");
      reject(error.name === "QuotaExceededError" ? thumbnailQuotaError() : error);
    };
    transaction.onerror = event => { failure ||= event?.target?.error || transaction.error; };
    const abort = error => {
      failure = error;
      transaction.abort();
    };
    try {
      operation(transaction.objectStore(STORE), value => { result = value; }, abort);
    } catch (error) {
      abort(error);
    }
  });
}

function latestThumbnail(records) {
  return (records || []).reduce((latest, record) =>
    !latest || (record.timestamp || 0) > (latest.timestamp || 0) ? record : latest, null);
}

function findThumbnailInStore(store, identifier, onFound) {
  const request = store.get(identifier);
  request.onsuccess = () => {
    if (request.result) {
      onFound(request.result);
      return;
    }
    const byUrl = store.index("url").getAll(identifier);
    byUrl.onsuccess = () => onFound(latestThumbnail(byUrl.result));
  };
}

function putThumbnailWithinQuota(store, record, existing, imageRevision, complete, abort) {
  if (Object.values(record).some(value => value !== null && typeof value === "object")) {
    throw new TypeError("Invalid thumbnail metadata");
  }
  const { metadata, image } = splitThumbnailRecord(record, imageRevision);
  const put = () => {
    store.transaction.objectStore(IMAGE_STORE).put(image);
    store.put(metadata).onsuccess = () => complete(metadata);
  };
  if (existing && existing.id === record.id && record.quotaBytes <= existing.quotaBytes) {
    put();
    return;
  }

  // Only iterate numeric index keys. Concurrent writes to this store are
  // serialized by the enclosing readwrite transaction, including TTL deletes.
  let otherCount = 0;
  let otherBytes = 0;
  let previousBytes = 0;
  let isReplacement = false;
  const request = store.index("quotaBytes").openKeyCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor) {
      if (cursor.primaryKey === record.id) {
        previousBytes = cursor.key;
        isReplacement = true;
      } else {
        otherCount++;
        otherBytes += cursor.key;
      }
      cursor.continue();
      return;
    }
    const addsTooMany = !isReplacement && otherCount >= MAX_THUMBNAIL_COUNT;
    const growsBeyondBudget = record.quotaBytes > previousBytes && otherBytes + record.quotaBytes > MAX_THUMBNAIL_BYTES;
    if (addsTooMany || growsBeyondBudget) {
      abort(thumbnailQuotaError());
      return;
    }
    put();
  };
}

async function saveThumbnail(data, options = {}) {
  await initDB();
  const replaceExisting = options.replaceExisting !== false;
  return runThumbnailWrite((store, complete, abort) => {
    const write = existing => {
      try {
        const overrides = { timestamp: Date.now() };
        if (existing) overrides.id = existing.id;
        const record = normalizeThumbnailRecord(data, overrides);
        const imageRevision = Math.max(record.timestamp, (existing?.imageRevision ?? -1) + 1);
        putThumbnailWithinQuota(store, record, existing, imageRevision, complete, abort);
      } catch (error) {
        abort(error);
      }
    };
    if (replaceExisting && data.url && data.captureSession && Number.isInteger(data.sourceTabId) && !data.manualSnapshot) {
      const request = newestLivePreviewKey(store, data, data.url);
      request.onsuccess = () => {
        const cursor = request.result;
        // An auto capture can be rendering while a manager deletes the preview
        // or a manual capture replaces it. Check again inside the write transaction.
        if (options.expectedPreview !== undefined) {
          const current = cursor?.key.at(-2) > 0 ? cursor : null;
          if (current?.primaryKey !== options.expectedPreview?.id ||
              current?.key.at(-4) !== options.expectedPreview?.revision) {
            complete(null);
            return;
          }
        }
        write(cursor ? { id: cursor.primaryKey, imageRevision: cursor.key.at(-4), quotaBytes: cursor.key.at(-1) } : null);
      };
    } else if (data.id) {
      const request = store.get(data.id);
      request.onsuccess = () => write(request.result);
    } else {
      write(null);
    }
  });
}

async function getThumbnailMetadataById(id) {
  await initDB();
  if (!id) return null;

  return new Promise((resolve, reject) => {
    const req = idbTransaction("readonly").get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

// Legacy trusted-UI reads return the complete record. New lists only read
// STORE; images are loaded separately by exact id.
async function readFullThumbnails(key, indexName) {
  await initDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE, IMAGE_STORE], "readonly");
    const metadata = transaction.objectStore(STORE);
    const images = transaction.objectStore(IMAGE_STORE);
    const req = indexName ? metadata.index(indexName).getAll(key) :
      key === undefined ? metadata.getAll() : metadata.get(key);
    let records = [];
    req.onsuccess = () => {
      records = Array.isArray(req.result) ? req.result : (req.result ? [req.result] : []);
      for (const record of records) {
        const image = images.get(record.id);
        image.onsuccess = () => Object.assign(record, image.result);
      }
    };
    transaction.oncomplete = () => resolve(records);
    transaction.onabort = () => reject(transaction.error || new Error("Thumbnail read aborted"));
  });
}

async function getThumbnailById(id) {
  return id ? (await readFullThumbnails(id))[0] ?? null : null;
}

async function touchThumbnail(identifier, updates = {}) {
  await initDB();
  if (!identifier) return null;
  return runThumbnailWrite((store, complete, abort) => {
    findThumbnailInStore(store, identifier, existing => {
      if (!existing) { complete(null); return; }
      const image = store.transaction.objectStore(IMAGE_STORE).get(existing.id);
      image.onsuccess = () => {
        try {
          const record = normalizeThumbnailRecord({ ...existing, ...image.result, ...updates }, {
            id: existing.id,
            url: existing.url,
            timestamp: Date.now()
          });
          const pixelsChanged = updates.dataUrl !== undefined && updates.dataUrl !== image.result?.dataUrl;
          record.capturedAt = pixelsChanged ? record.timestamp : existing.capturedAt;
          const imageRevision = pixelsChanged
            ? Math.max(record.timestamp, existing.imageRevision + 1) : existing.imageRevision;
          putThumbnailWithinQuota(store, record, existing, imageRevision, complete, abort);
        } catch (error) {
          abort(error);
        }
      };
    });
  });
}

async function getAllThumbnails() {
  await initDB();
  return new Promise((resolve, reject) => {
    const req = idbTransaction("readonly").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function getThumbnailsForHost(hostname) {
  return readFullThumbnails(hostname, "hostname");
}

async function getThumbnail(url) {
  return url ? latestThumbnail(await readFullThumbnails(url, "url")) : null;
}

async function readLivePreviewVersion(url, tab) {
  if (!url || !Number.isInteger(tab?.id) || tab.incognito || tab.url !== url) return null;
  const source = sourceOfTab(tab, await getCaptureSession());
  await initDB();
  return new Promise((resolve, reject) => {
    const request = newestLivePreviewKey(idbTransaction("readonly"), source, url);
    request.onsuccess = () => {
      const key = request.result?.key;
      resolve(key && key.at(-2) > 0
        ? { id: request.result.primaryKey, revision: key.at(-4), capturedAt: key.at(-3) }
        : null);
    };
    request.onerror = () => reject(request.error);
  });
}

async function managerThumbnails() {
  const [records, session] = await Promise.all([getAllThumbnails(), getCaptureSession()]);
  return records.map(record => ({
    id: record.id, url: record.url, hostname: record.hostname, title: record.title,
    favIconUrl: record.favIconUrl || "", imageWidth: record.imageWidth, imageHeight: record.imageHeight,
    hasImage: record.imageLength > 0, imageRevision: record.imageRevision,
    timestamp: Number.isFinite(record.timestamp) ? record.timestamp : 0,
    manualSnapshot: record.manualSnapshot === true, closedAt: record.closedAt ?? null,
    cookieStoreId: record.cookieStoreId || null,
    sourceTabId: record.captureSession === session && Number.isInteger(record.sourceTabId) ? record.sourceTabId : null
  }));
}

async function bindRestoredThumbnail(id, restoredTabId) {
  if (typeof id !== "string" || !Number.isInteger(restoredTabId)) return null;
  const [record, tab, session] = await Promise.all([
    getThumbnailMetadataById(id), browser.tabs.get(restoredTabId), getCaptureSession()
  ]);
  if (!record?.cookieStoreId || tab.incognito || tab.url !== record.url ||
      tab.cookieStoreId !== record.cookieStoreId) return null;
  return touchThumbnail(id, { ...sourceOfTab(tab, session), closedAt: null });
}

async function deleteThumbnail(identifier) {
  await initDB();
  if (!identifier) return false;
  return runThumbnailWrite((store, complete) => {
    findThumbnailInStore(store, identifier, existing => {
      if (!existing?.id) { complete(false); return; }
      store.transaction.objectStore(IMAGE_STORE).delete(existing.id);
      store.delete(existing.id).onsuccess = () => complete(true);
    });
  });
}

async function clearAllThumbnails() {
  await initDB();
  return runThumbnailWrite((store, complete) => {
    store.transaction.objectStore(IMAGE_STORE).clear();
    store.clear().onsuccess = () => complete(true);
  });
}

async function reconcileThumbnailRetention(isOpen, now, ttl, validity = null) {
  await initDB();
  if (validity && !validity.isCurrent()) return false;
  let stopWatching = () => {};
  try {
    return await runThumbnailWrite((store, complete, abort) => {
      let cancelled = false;
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        try {
          abort(new Error("Thumbnail retention snapshot became stale"));
        } catch (error) {
          // The browser may have committed before delivering the tab event.
          // A finished transaction cannot be rolled back; the next sweep still
          // uses fresh state. Never let that platform race break event dispatch.
          if (error.name !== "InvalidStateError" && error.name !== "TransactionInactiveError") throw error;
        }
      };
      if (validity) stopWatching = validity.onInvalidated(cancel);
      if (cancelled) return;
      let changed = false;
      const request = store.openCursor();
      request.onsuccess = () => {
        if (cancelled || (validity && !validity.isCurrent())) {
          cancel();
          return;
        }
        const cursor = request.result;
        if (!cursor) { complete(changed); return; }
        try {
          // Read and mutate the current value within this one transaction. A
          // concurrent capture cannot be overwritten using a stale getAll result.
          const record = cursor.value;
          const closedAt = Number.isFinite(record.closedAt) && record.closedAt >= 0
            ? record.closedAt
            : null;
          if (isOpen(record)) {
            if (record.closedAt != null) {
              cursor.update({ ...record, closedAt: null });
              changed = true;
            }
          } else if (closedAt === null) {
            cursor.update({ ...record, closedAt: now });
            changed = true;
          } else if (ttl > 0 && now - closedAt >= ttl) {
            store.transaction.objectStore(IMAGE_STORE).delete(record.id);
            cursor.delete();
            changed = true;
          }
          cursor.continue();
        } catch (error) {
          abort(error);
        }
      };
    });
  } finally {
    stopWatching();
  }
}

/* ═══════════════════════════════════════════════
   Local Domain Configuration
   ═══════════════════════════════════════════════ */

const SEL_PREFIX = "vtm_sel:";
const RULES_KEY = "vtm_rules";
const DOMAIN_CONFIG_MIGRATED_KEY = "vtm_domain_config_local";
let domainStorageReady;
let pendingDomainConfigWrite = Promise.resolve();

function normalizeHostname(hostname) {
  return String(hostname || "").trim().toLowerCase();
}

function getSelectorKeys(hostname) {
  const raw = String(hostname || "").trim();
  const normalized = normalizeHostname(hostname);
  return [...new Set([raw, normalized].filter(Boolean).map(value => SEL_PREFIX + value))];
}

async function migrateDomainConfig() {
  const local = browser.storage.local;
  const marker = await local.get(DOMAIN_CONFIG_MIGRATED_KEY);
  if (marker[DOMAIN_CONFIG_MIGRATED_KEY] === true) return local;

  const [stored, legacy] = await Promise.all([local.get(null), browser.storage.sync.get(null)]);
  const localHosts = new Set(Object.keys(stored).filter(key => key.startsWith(SEL_PREFIX))
    .map(key => normalizeHostname(key.slice(SEL_PREFIX.length))));
  const changes = { [DOMAIN_CONFIG_MIGRATED_KEY]: true };
  for (const [key, value] of Object.entries(legacy)) {
    if (!key.startsWith(SEL_PREFIX) || typeof value !== "string" || !value.trim()) continue;
    const host = normalizeHostname(key.slice(SEL_PREFIX.length));
    if (!host || localHosts.has(host)) continue;
    const normalizedKey = SEL_PREFIX + host;
    if (key === normalizedKey || !Object.hasOwn(changes, normalizedKey)) changes[normalizedKey] = value;
  }
  changes[RULES_KEY] = dedupeRules([
    ...(Array.isArray(stored[RULES_KEY]) ? stored[RULES_KEY] : []),
    ...(Array.isArray(legacy[RULES_KEY]) ? legacy[RULES_KEY] : [])
  ]);
  await local.set(changes);
  return local;
}

function getDomainStorage() {
  domainStorageReady ??= migrateDomainConfig().catch(error => {
    domainStorageReady = undefined;
    throw error;
  });
  return domainStorageReady;
}

function queueDomainConfigWrite(operation) {
  const next = pendingDomainConfigWrite.then(operation);
  pendingDomainConfigWrite = next.catch(() => {});
  return next;
}

async function saveSelector(hostname, selector) {
  const keys = getSelectorKeys(hostname);
  if (!keys.length) return;
  const storage = await getDomainStorage();
  await storage.set({ [keys[0]]: selector });
}

async function getSelector(hostname) {
  const keys = getSelectorKeys(hostname);
  if (!keys.length) return null;
  const storage = await getDomainStorage();
  const result = await storage.get(keys);
  for (const key of keys) {
    if (result[key]) return result[key];
  }
  return null;
}

async function getAllSelectors() {
  const storage = await getDomainStorage();
  const all = await storage.get(null);
  const out = {};
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith(SEL_PREFIX)) out[k.slice(SEL_PREFIX.length)] = v;
  }
  return out;
}

async function deleteSelector(hostname) {
  const keys = getSelectorKeys(hostname);
  if (!keys.length) return;
  const storage = await getDomainStorage();
  await storage.remove(keys);
}

/* ═══════════════════════════════════════════════
   Capture Rules Storage
   ═══════════════════════════════════════════════ */

function normalizeRule(rule) {
  const hostname = normalizeHostname(rule?.hostname);
  const keyword = String(rule?.keyword || "").trim();
  if (!hostname || !keyword) return null;
  return { hostname, keyword };
}

function dedupeRules(rules) {
  const seen = new Set();
  const out = [];

  for (const rule of Array.isArray(rules) ? rules : []) {
    const normalized = normalizeRule(rule);
    if (!normalized) continue;

    const key = `${normalized.hostname}::${normalized.keyword.toLowerCase()}`;
    if (seen.has(key)) continue;

    seen.add(key);
    out.push(normalized);
  }

  return out;
}

function hostnameMatchesRule(ruleHostname, currentHostname) {
  const rule = normalizeHostname(ruleHostname);
  const host = normalizeHostname(currentHostname);

  if (!rule || !host) return false;
  if (rule === "*") return true;

  const subdomainsOnly = rule.startsWith("*.");
  const domain = subdomainsOnly ? rule.slice(2) : rule;
  if (!domain || domain.includes("*")) return false;

  // Plain domains include their subdomains, but never unrelated suffix matches.
  return (!subdomainsOnly && host === domain) || host.endsWith(`.${domain}`);
}

function buildRuleHaystack(title, url) {
  const parts = [String(title || ""), String(url || "")];

  try {
    const parsed = new URL(url);
    parts.push(parsed.pathname || "");
    parts.push(parsed.search || "");
  } catch {
    // Ignore malformed URLs and fall back to the raw value above.
  }

  return parts.join("\n").toLowerCase();
}

async function inspectRules(hostname, title, url) {
  const rules = (await getAllRules()).filter(rule => hostnameMatchesRule(rule.hostname, hostname));
  const haystack = buildRuleHaystack(title, url);
  const matching = rules.filter(rule => haystack.includes(rule.keyword.toLowerCase()));
  return { rules, matching };
}

async function getAllRules() {
  const storage = await getDomainStorage();
  const r = await storage.get(RULES_KEY);
  return dedupeRules(r[RULES_KEY]);
}

async function saveRule(hostname, keyword) {
  const normalized = normalizeRule({ hostname, keyword });
  if (!normalized) return;

  const rules = await getAllRules();
  rules.push(normalized);
  const storage = await getDomainStorage();
  await storage.set({ [RULES_KEY]: dedupeRules(rules) });
}

async function deleteRule(index) {
  const rules = await getAllRules();
  rules.splice(index, 1);
  const storage = await getDomainStorage();
  await storage.set({ [RULES_KEY]: rules });
}

async function getMatchingRules(hostname, title, url) {
  const { matching } = await inspectRules(hostname, title, url);
  return matching;
}

/* ═══════════════════════════════════════════════
   Combined Domain Config Storage
   ═══════════════════════════════════════════════ */

async function saveDomainConfig(hostname, selector, keywordStr) {
  const host = normalizeHostname(hostname);
  if (!host) return;

  if (selector) {
    await saveSelector(host, selector);
  } else {
    await deleteSelector(host);
  }

  let rules = await getAllRules();
  rules = rules.filter(r => r.hostname !== host);

  if (keywordStr) {
    const kws = keywordStr.split(",").map(s => s.trim()).filter(Boolean);
    for (const kw of kws) {
      rules.push({ hostname: host, keyword: kw });
    }
  }
  const storage = await getDomainStorage();
  await storage.set({ [RULES_KEY]: dedupeRules(rules) });
}

async function deleteDomainConfig(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return;

  await deleteSelector(host);
  const rules = await getAllRules();
  const kept = rules.filter(r => r.hostname !== host);
  const storage = await getDomainStorage();
  await storage.set({ [RULES_KEY]: kept });
}

async function clearAllDomainConfigs() {
  const storage = await getDomainStorage();
  const all = await storage.get(null);
  const keysToRemove = Object.keys(all).filter(k => k.startsWith(SEL_PREFIX));
  if (keysToRemove.length > 0) {
    await storage.remove(keysToRemove);
  }
  await storage.set({ [RULES_KEY]: [] });
}

/* ═══════════════════════════════════════════════
   Settings Storage (browser.storage.local)
   ═══════════════════════════════════════════════ */

const SETTINGS_KEY = "vtm_runtime_settings";
const AUTO_CAPTURE_SCRIPT_ID = "vtm-auto-capture";
const AREA_SHORTCUT_SCRIPT_ID = "vtm-area-shortcut";
const AREA_SHORTCUT_KEY = "vtm_area_page_shortcut";
const AREA_SHORTCUT_ENABLED_KEY = "vtm_area_page_shortcut_enabled";
const AREA_SHORTCUT_FILES = ["shared/area-shortcut.js", "content/content-area-shortcut.js"];
const AREA_SHORTCUT_HOSTS = { origins: ["<all_urls>"] };
const AREA_CAPTURE_COMMAND = "capture-area";
const WEB_PAGES = ["http://*/*", "https://*/*"];
const VTM2_MODIFIERS = ["Shift", "Control", "Alt", "Meta"];
let pendingSettingsWrite = Promise.resolve();
let pendingAreaShortcutWrite = Promise.resolve();
const DEFAULT_SETTINGS = Object.freeze({
  managerMode: "tab",
  theme: "mrrobot",
  language: "en",
  captureDelay: 100,
  closedTabTTL: 30 * 60 * 1000,
  autoCaptureEnabled: false,
  backgroundCaptureEnabled: false,
  hideCardInfoUntilHover: false,
  vtm2CollapsePinned: false,
  vtm2PreviewModifierOnly: false,
  vtm2PreviewModifier: "Shift",
  vtm2CycleModifier: "Control"
});

async function readStoredSettings() {
  const result = await browser.storage.local.get(SETTINGS_KEY);
  return result[SETTINGS_KEY] || null;
}

function normalizeSettings(stored) {
  const settings = {
    ...DEFAULT_SETTINGS,
    ...stored
  };
  settings.closedTabTTL = normalizeRetentionTTL(settings.closedTabTTL);
  for (const key of ["hideCardInfoUntilHover", "vtm2CollapsePinned", "vtm2PreviewModifierOnly"]) {
    settings[key] = settings[key] === true;
  }
  for (const key of ["vtm2PreviewModifier", "vtm2CycleModifier"]) {
    if (key === "vtm2CycleModifier" && settings[key] === "None") continue;
    if (!VTM2_MODIFIERS.includes(settings[key])) settings[key] = DEFAULT_SETTINGS[key];
  }
  return settings;
}

async function getSettings() {
  return normalizeSettings(await readStoredSettings());
}

async function capturePermissions() {
  const [settings, allUrls] = await Promise.all([
    getSettings(), browser.permissions.contains({ origins: ["<all_urls>"] }).catch(() => false)
  ]);
  return {
    allUrls,
    automatic: settings.autoCaptureEnabled === true && allUrls,
    requireActive: !(settings.backgroundCaptureEnabled && allUrls)
  };
}

function normalizeRetentionTTL(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(Math.min(525600 * 60000, Math.max(0, value)))
    : DEFAULT_SETTINGS.closedTabTTL;
}

function queueSettingsWrite(operation) {
  const write = pendingSettingsWrite.then(operation);
  pendingSettingsWrite = write.catch(() => {});
  return write;
}

function ensureDefaultSettings() {
  return queueSettingsWrite(ensureStoredSettings);
}

async function ensureStoredSettings() {
  const stored = await readStoredSettings();

  if (!stored) {
    const initialSettings = {
      ...DEFAULT_SETTINGS,
      autoCaptureDefaultApplied: true
    };

    try {
      await browser.permissions.remove({ origins: ["<all_urls>"] });
    } catch {
      // Ignore when the browser keeps static host permissions enabled.
    }

    await browser.storage.local.set({ [SETTINGS_KEY]: initialSettings });
    return initialSettings;
  }

  const mergedSettings = normalizeSettings(stored);

  if (!Object.prototype.hasOwnProperty.call(stored, "autoCaptureDefaultApplied")) {
    mergedSettings.autoCaptureDefaultApplied = true;
  }

  if (JSON.stringify(mergedSettings) !== JSON.stringify(stored)) {
    await browser.storage.local.set({ [SETTINGS_KEY]: mergedSettings });
  }

  return mergedSettings;
}

async function saveSetting(key, value) {
  if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new Error("Unknown setting");
  if (key === "closedTabTTL") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error("Invalid closed tab lifetime");
    }
    value = normalizeRetentionTTL(value);
  }
  await queueSettingsWrite(async () => {
    const current = await getSettings();
    const settings = normalizeSettings({ ...current, [key]: value });
    await browser.storage.local.set({ [SETTINGS_KEY]: settings });
    if (key === "autoCaptureEnabled") await syncAutoCaptureContentScript();
  });
  if (key === "closedTabTTL") await queueThumbnailRetentionSweep();
}

async function getRegisteredAutoCaptureScripts() {
  try {
    return await browser.scripting.getRegisteredContentScripts({ ids: [AUTO_CAPTURE_SCRIPT_ID] });
  } catch {
    return [];
  }
}

async function syncAutoCaptureContentScript() {
  const [settings, hasPermission, registered] = await Promise.all([
    getSettings(),
    browser.permissions.contains({ origins: ["<all_urls>"] }).catch(() => false),
    getRegisteredAutoCaptureScripts()
  ]);

  const shouldRegister = Boolean(hasPermission && settings.autoCaptureEnabled);
  const isRegistered = registered.length > 0;

  if (shouldRegister && !isRegistered) {
    await browser.scripting.registerContentScripts([{
      id: AUTO_CAPTURE_SCRIPT_ID,
      js: ["content/content-autocapture.js"],
      matches: ["<all_urls>"],
      runAt: "document_idle",
      persistAcrossSessions: true
    }]);
    return;
  }

  if (!shouldRegister && isRegistered) {
    await browser.scripting.unregisterContentScripts({ ids: [AUTO_CAPTURE_SCRIPT_ID] });
  }
}

function queueAreaShortcutWrite(operation) {
  const write = pendingAreaShortcutWrite.then(operation);
  pendingAreaShortcutWrite = write.catch(() => {});
  return write;
}

async function reconcileAreaShortcutScript() {
  const [stored, hasPermission, registered] = await Promise.all([
    browser.storage.local.get([AREA_SHORTCUT_KEY, AREA_SHORTCUT_ENABLED_KEY]),
    browser.permissions.contains(AREA_SHORTCUT_HOSTS),
    browser.scripting.getRegisteredContentScripts({ ids: [AREA_SHORTCUT_SCRIPT_ID] })
  ]);
  const enabled = Boolean(stored[AREA_SHORTCUT_KEY] && hasPermission);
  if (!enabled) {
    if (stored[AREA_SHORTCUT_ENABLED_KEY] === true) {
      await browser.storage.local.set({ [AREA_SHORTCUT_ENABLED_KEY]: false });
    }
    if (registered.length) {
      await browser.scripting.unregisterContentScripts({ ids: [AREA_SHORTCUT_SCRIPT_ID] });
    }
    return;
  }

  if (!registered.length) {
    await browser.scripting.registerContentScripts([{
      id: AREA_SHORTCUT_SCRIPT_ID,
      js: AREA_SHORTCUT_FILES,
      matches: WEB_PAGES,
      runAt: "document_start",
      persistAcrossSessions: true
    }]);
  }
  if (stored[AREA_SHORTCUT_ENABLED_KEY] !== true) {
    await browser.storage.local.set({ [AREA_SHORTCUT_ENABLED_KEY]: true });
  }

  if (!registered.length) {
    // Registration applies to future documents. Add the listener to pages already open.
    const tabs = await browser.tabs.query({ url: WEB_PAGES });
    await Promise.allSettled(tabs
      .filter(tab => Number.isInteger(tab.id) && !tab.incognito && !tab.discarded && isWebPage(tab.url))
      .map(tab => browser.scripting.executeScript({ target: { tabId: tab.id }, files: AREA_SHORTCUT_FILES })));
  }
}

function syncAreaShortcutScript() {
  return queueAreaShortcutWrite(reconcileAreaShortcutScript);
}

function setAreaPageShortcut(shortcut) {
  if (typeof shortcut !== "string" || shortcut.length > 96 ||
      (shortcut && !/^[A-Za-z0-9]+(?:\+[A-Za-z0-9]+){0,4}$/.test(shortcut))) {
    throw new Error("Invalid area-capture shortcut");
  }
  return queueAreaShortcutWrite(async () => {
    if (shortcut && !await browser.permissions.contains(AREA_SHORTCUT_HOSTS)) {
      throw new Error("Site access is required for this shortcut");
    }
    const stored = await browser.storage.local.get(AREA_SHORTCUT_KEY);
    const previous = stored[AREA_SHORTCUT_KEY] || "";
    const nativeShortcut = shortcut
      ? (await browser.commands.getAll()).find(command => command.name === AREA_CAPTURE_COMMAND)?.shortcut
      : "";
    if (nativeShortcut) await browser.commands.update({ name: AREA_CAPTURE_COMMAND, shortcut: "" });
    try {
      await browser.storage.local.set({ [AREA_SHORTCUT_KEY]: shortcut });
      await reconcileAreaShortcutScript();
    } catch (error) {
      await browser.storage.local.set({ [AREA_SHORTCUT_KEY]: previous }).catch(() => {});
      if (nativeShortcut) {
        await browser.commands.update({ name: AREA_CAPTURE_COMMAND, shortcut: nativeShortcut }).catch(() => {});
      }
      await reconcileAreaShortcutScript().catch(() => {});
      throw error;
    }
  });
}

const BACKUP_FORMAT = "visual-tab-manager";
const BACKUP_VERSION = 1;
const MAX_BACKUP_BYTES = 96 * 1024 * 1024;

function requireBackup(condition) {
  if (condition) return;
  const error = new Error("Invalid or unsupported Visual Tab Manager backup");
  error.name = "InvalidBackupError";
  throw error;
}

function portableThumbnail(record) {
  const { id, url, hostname, title, dataUrl, favIconUrl, selector, imageWidth, imageHeight,
    timestamp, capturedAt, cookieStoreId, manualSnapshot } = record;
  return { id, url, hostname, title, dataUrl, favIconUrl, selector, imageWidth, imageHeight,
    timestamp, capturedAt, cookieStoreId, manualSnapshot };
}

function portableSettings(settings) {
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, settings[key]]));
}

async function exportBackup(viewSettings) {
  const [settings, selectors, rules, thumbnails, commands, local] = await Promise.all([
    getSettings(), getAllSelectors(), getAllRules(), readFullThumbnails(),
    browser.commands.getAll(), browser.storage.local.get([WIN_STATE_KEY, AREA_SHORTCUT_KEY])
  ]);
  const data = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    installation: browser.runtime.getURL(""),
    settings: portableSettings(settings),
    viewSettings,
    windowBounds: local[WIN_STATE_KEY] || null,
    shortcut: {
      native: commands.find(command => command.name === AREA_CAPTURE_COMMAND)?.shortcut || "",
      page: local[AREA_SHORTCUT_KEY] || ""
    },
    selectors, rules,
    thumbnails: thumbnails.map(portableThumbnail)
  };
  return new Blob([JSON.stringify(data)], { type: "application/json" });
}

function validateBackup(data) {
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  const shortcut = value => typeof value === "string" && value.length <= 96 &&
    (!value || /^[A-Za-z0-9]+(?:\+[A-Za-z0-9]+){0,4}$/.test(value));
  requireBackup(object(data) && data.format === BACKUP_FORMAT && data.version === BACKUP_VERSION &&
    object(data.settings) && object(data.viewSettings) && object(data.shortcut) &&
    object(data.selectors) && Array.isArray(data.rules) && Array.isArray(data.thumbnails));
  requireBackup(shortcut(data.shortcut.page) && shortcut(data.shortcut.native));
  const view = data.viewSettings;
  requireBackup(Number.isInteger(view.pageSize) && view.pageSize >= 1 && view.pageSize <= 1000 &&
    [180, 240, 300, 360].includes(view.cardSize));
  requireBackup(Object.entries(DEFAULT_SETTINGS).every(([key, value]) => typeof data.settings[key] === typeof value) &&
    ["tab", "window"].includes(data.settings.managerMode) &&
    ["dark", "light", "mrrobot"].includes(data.settings.theme) &&
    ["en", "ru"].includes(data.settings.language) &&
    Number.isFinite(data.settings.closedTabTTL) && Number.isFinite(data.settings.captureDelay));
  const validHost = host => typeof host === "string" && host.length > 0 && host.length <= 512 &&
    !/\s|[/?#]/.test(host) && !["__proto__", "prototype", "constructor"].includes(host.toLowerCase());
  const selectors = Object.entries(data.selectors);
  requireBackup(selectors.every(([host, value]) => validHost(host) && typeof value === "string" && value.length <= 8192));
  requireBackup(data.rules.every(rule => object(rule) && validHost(rule.hostname) &&
    typeof rule.keyword === "string" && rule.keyword.trim() && rule.keyword.length <= 8192));

  const sameInstallation = data.installation === browser.runtime.getURL("");
  const ids = new Set();
  const thumbnails = data.thumbnails.map(record => {
    requireBackup(object(record) && typeof record.id === "string" && record.id.length > 0 &&
      record.id.length <= 128 && !ids.has(record.id) && typeof record.url === "string");
    ids.add(record.id);
    const parsed = parseMessageURL(record.url);
    requireBackup(parsed && ["http:", "https:", "file:"].includes(parsed.protocol));
    requireBackup(record.dataUrl == null || record.dataUrl === "" ||
      (typeof record.dataUrl === "string" && /^data:image\/(?:jpeg|png|webp|gif|avif|bmp);base64,/i.test(record.dataUrl)));
    const cookieStoreId = record.cookieStoreId === "firefox-default" ||
      (sameInstallation && /^firefox-container-\d+$/.test(record.cookieStoreId)) ? record.cookieStoreId : null;
    const favicon = typeof record.favIconUrl === "string" &&
      /^(https?:\/\/|data:image\/(?:png|jpeg|webp|gif|avif|svg\+xml|x-icon|vnd\.microsoft\.icon|bmp)[;,])/i.test(record.favIconUrl)
      ? record.favIconUrl : "";
    const displaySize = value => Number.isInteger(value) && value > 0 && value <= 32768 ? value : 0;
    const timestamp = Number.isFinite(record.timestamp) && record.timestamp >= 0 ? record.timestamp : 0;
    return {
      ...normalizeThumbnailRecord({
        id: record.id, url: record.url, cookieStoreId, manualSnapshot: record.manualSnapshot === true,
        hostname: parsed.hostname || "unknown",
        title: typeof record.title === "string" ? record.title : record.url,
        dataUrl: record.dataUrl || "", favIconUrl: favicon,
        selector: typeof record.selector === "string" ? record.selector : "",
        imageWidth: displaySize(record.imageWidth), imageHeight: displaySize(record.imageHeight),
        timestamp
      }),
      capturedAt: Number.isFinite(record.capturedAt) && record.capturedAt >= 0 ? record.capturedAt : timestamp
    };
  });
  const bounds = data.windowBounds;
  const windowBounds = hasValidWindowBounds(bounds)
    ? { width: bounds.width, height: bounds.height, left: Number.isInteger(bounds.left) ? bounds.left : undefined,
        top: Number.isInteger(bounds.top) ? bounds.top : undefined }
    : null;
  return { settings: normalizeSettings(portableSettings(data.settings)),
    viewSettings: { pageSize: view.pageSize, cardSize: view.cardSize },
    shortcut: { native: data.shortcut.native, page: data.shortcut.page },
    selectors, rules: dedupeRules(data.rules), thumbnails, windowBounds };
}

async function mergeBackupThumbnails(records) {
  if (!records.length) return 0;
  await initDB();
  return runThumbnailWrite((store, complete, abort) => {
    const pending = new Map(records.map(record => [record.id, record]));
    let used = 0;
    let count = 0;
    const request = store.index("quotaBytes").openKeyCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        pending.delete(cursor.primaryKey);
        used += cursor.key;
        count++;
        cursor.continue();
        return;
      }
      if (pending.size && (count + pending.size > MAX_THUMBNAIL_COUNT ||
          used + [...pending.values()].reduce((total, record) => total + thumbnailStorageBytes(record), 0) > MAX_THUMBNAIL_BYTES)) {
        abort(thumbnailQuotaError());
        return;
      }
      const images = store.transaction.objectStore(IMAGE_STORE);
      for (const record of pending.values()) {
        const { metadata, image } = splitThumbnailRecord(record, record.timestamp);
        store.put(metadata);
        images.put(image);
      }
      complete(pending.size);
    };
  });
}

async function importBackup(file) {
  requireBackup(file instanceof Blob && file.size > 0 && file.size <= MAX_BACKUP_BYTES);
  let raw;
  try { raw = JSON.parse(await file.text()); } catch { requireBackup(false); }
  const backup = validateBackup(raw);
  return queueDomainConfigWrite(() => queueSettingsWrite(() => queueAreaShortcutWrite(async () => {
    const storage = await getDomainStorage();
    const domains = Object.fromEntries(backup.selectors.map(([host, value]) => [SEL_PREFIX + host, value]));
    const local = await storage.get([SETTINGS_KEY, WIN_STATE_KEY, AREA_SHORTCUT_KEY, RULES_KEY, ...Object.keys(domains)]);
    const commands = await browser.commands.getAll();
    const nativeBefore = commands.find(command => command.name === AREA_CAPTURE_COMMAND)?.shortcut || "";
    domains[RULES_KEY] = dedupeRules([...await getAllRules(), ...backup.rules]);
    const localChanges = {
      ...domains,
      [SETTINGS_KEY]: { ...local[SETTINGS_KEY], ...backup.settings },
      [AREA_SHORTCUT_KEY]: backup.shortcut.page
    };
    if (backup.windowBounds) localChanges[WIN_STATE_KEY] = backup.windowBounds;
    const native = backup.shortcut.page ? "" : backup.shortcut.native;
    const rollback = [];
    try {
      await browser.commands.update({ name: AREA_CAPTURE_COMMAND, shortcut: native });
      rollback.push(() => browser.commands.update({ name: AREA_CAPTURE_COMMAND, shortcut: nativeBefore }));
      await storage.set(localChanges);
      rollback.push(() => restoreBackupKeys(storage, local, localChanges));
      await reconcileAreaShortcutScript();
      await syncAutoCaptureContentScript();
      const added = await mergeBackupThumbnails(backup.thumbnails);
      if (added) await notifyThumbnailsChanged();
      return { added, skipped: backup.thumbnails.length - added, viewSettings: backup.viewSettings };
    } catch (error) {
      if (rollback.length) {
        const results = await Promise.allSettled(rollback.map(restore => restore()));
        await Promise.allSettled([reconcileAreaShortcutScript(), syncAutoCaptureContentScript()]);
        if (results.some(result => result.status === "rejected")) {
          console.error("[VTM] Could not restore settings after an import failed");
          throw new Error("Import failed and some settings could not be restored");
        }
      }
      throw error;
    }
  })));
}

async function restoreBackupKeys(storage, before, changes) {
  const keys = Object.keys(changes);
  const oldValues = Object.fromEntries(keys.filter(key => Object.hasOwn(before, key)).map(key => [key, before[key]]));
  if (Object.keys(oldValues).length) await storage.set(oldValues);
  const created = keys.filter(key => !Object.hasOwn(before, key));
  if (created.length) await storage.remove(created);
}

function isWebPage(url) {
  return /^https?:\/\//i.test(url || "");
}

/* ═══════════════════════════════════════════════
   Screenshot Capture
   ═══════════════════════════════════════════════ */

const CAPTURE_MAX_WIDTH = 1600;
const CAPTURE_MAX_HEIGHT = 2400;
const CAPTURE_MAX_SOURCE_DIMENSION = 100000;
const CAPTURE_MAX_DOCUMENT_COORDINATE = 10000000;

function getDocumentCaptureOptions(documentRect, zoom = 1) {
  if (!documentRect) throw new Error("Missing capture rectangle");

  const x = Number(documentRect.x);
  const y = Number(documentRect.y);
  const width = Number(documentRect.width);
  const height = Number(documentRect.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      width > CAPTURE_MAX_SOURCE_DIMENSION || height > CAPTURE_MAX_SOURCE_DIMENSION ||
      Math.abs(x) > CAPTURE_MAX_DOCUMENT_COORDINATE || Math.abs(y) > CAPTURE_MAX_DOCUMENT_COORDINATE) {
    throw new Error("Invalid or oversized capture rectangle");
  }

  const dpr = documentRect.dpr == null ? 1 : Number(documentRect.dpr);
  if (!Number.isFinite(dpr) || dpr <= 0) throw new Error("Invalid capture scale");
  if (!Number.isFinite(zoom) || zoom <= 0) throw new Error("Invalid tab zoom");
  const captureWidth = Math.max(1, Math.ceil(width));
  const captureHeight = Math.max(1, Math.ceil(height));
  // Firefox applies its tab zoom to ImageDetails.scale internally.
  const scale = Math.min(dpr, CAPTURE_MAX_WIDTH / captureWidth, CAPTURE_MAX_HEIGHT / captureHeight) / zoom;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error("Invalid capture scale");
  return {
    // Firefox captures this document-relative rectangle even outside the viewport.
    rect: {
      x: Math.max(0, Math.floor(x)),
      y: Math.max(0, Math.floor(y)),
      width: captureWidth,
      height: captureHeight
    },
    scale
  };
}

function watchCaptureTarget(tabId, windowId) {
  let documentChanged = false;
  let activeChanged = false;
  const updated = (id, change) => {
    if (id === tabId && (change.url !== undefined || change.status === "loading")) documentChanged = true;
  };
  const removedOrMoved = id => { if (id === tabId) documentChanged = true; };
  const zoomChanged = info => { if (info.tabId === tabId) documentChanged = true; };
  const activated = info => {
    if (info.windowId === windowId && info.tabId !== tabId) activeChanged = true;
  };
  const listeners = [
    [browser.tabs.onUpdated, updated],
    [browser.tabs.onRemoved, removedOrMoved],
    [browser.tabs.onDetached, removedOrMoved],
    [browser.tabs.onAttached, removedOrMoved],
    [browser.tabs.onActivated, activated],
    [browser.tabs.onZoomChange, zoomChanged]
  ];
  for (const [event, listener] of listeners) event.addListener(listener);
  return {
    assertCurrent(requireActive) {
      if (documentChanged || (requireActive && activeChanged)) {
        throw new Error("The tab changed during capture. Please try again.");
      }
    },
    dispose() {
      for (const [event, listener] of listeners) event.removeListener(listener);
    }
  };
}

async function verifyCaptureTarget(tabId, windowId, url, documentToken, guard, requireActive) {
  guard.assertCurrent(requireActive);
  const tab = await browser.tabs.get(tabId);
  if (tab.incognito || tab.windowId !== windowId || tab.url !== url ||
      tab.status === "loading" || tab.discarded || (requireActive && !tab.active)) {
    throw new Error("The tab changed during capture. Please try again.");
  }
  if (requireActive) {
    const activeTabs = await browser.tabs.query({ windowId, active: true });
    if (activeTabs.length !== 1 || activeTabs[0].id !== tabId) {
      throw new Error("The active tab changed during capture. Please try again.");
    }
  }
  const frames = await browser.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => globalThis.__VTM_CAPTURE_DOCUMENT_TOKEN
  });
  if (!frames.some(frame => frame.frameId === 0 && frame.result === documentToken)) {
    throw new Error("The page was reloaded during capture. Please try again.");
  }
  guard.assertCurrent(requireActive);
  return tab;
}

async function captureTab(tabId, windowId, documentRect, useTabId) {
  try {
    const zoom = await browser.tabs.getZoom(tabId);
    const options = {
      format: "jpeg",
      quality: 88,
      ...getDocumentCaptureOptions(documentRect, zoom)
    };

    return useTabId
      ? await browser.tabs.captureTab(tabId, options)
      : await browser.tabs.captureVisibleTab(windowId, options);
  } catch (err) {
    console.error("[VTM] Capture failed:", err.message);
    return null;
  }
}

async function getImageDimensions(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve({ width: 0, height: 0 });
    img.src = dataUrl;
  });
}

/* ═══════════════════════════════════════════════
   Image Cropping (Canvas API)
   ═══════════════════════════════════════════════ */

async function cropImage(dataUrl, rect) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const { x, y, width, height, dpr = 1 } = rect;
      const sx = Math.max(0, Math.round(x * dpr));
      const sy = Math.max(0, Math.round(y * dpr));
      const sw = Math.max(1, Math.round(width * dpr));
      const sh = Math.max(1, Math.round(height * dpr));

      const cw = Math.min(sw, img.width - sx);
      const ch = Math.min(sh, img.height - sy);
      if (cw <= 0 || ch <= 0) return resolve(dataUrl);

      const scale = Math.min(1, 400 / cw);
      const ow = Math.round(cw * scale);
      const oh = Math.round(ch * scale);

      const canvas = document.createElement("canvas");
      canvas.width = ow;
      canvas.height = oh;
      const ctx = canvas.getContext("2d");

      ctx.drawImage(img, sx, sy, cw, ch, 0, 0, ow, oh);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = (err) => {
      console.error("[VTM] Image load error:", err);
      // Fallback to original image if failing
      resolve(dataUrl);
    };
    img.src = dataUrl;
  });
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

/* ═══════════════════════════════════════════════
   Picker Activation
   ═══════════════════════════════════════════════ */

async function activatePicker(tabId) {
  try {
    if ((await browser.tabs.get(tabId)).incognito) {
      throw new Error("Capturing private tabs is disabled");
    }
    await browser.scripting.insertCSS({
      target: { tabId },
      files: ["content/content-picker.css"]
    });
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["shared/ui.js", "content/content-picker.js"]
    });
  } catch (err) {
    console.error("[VTM] Picker activation failed:", err);
    throw err;
  }
}

async function activateAreaPicker(tabId, expectedUrl) {
  try {
    const tab = await browser.tabs.get(tabId);
    if (tab.incognito) {
      throw new Error("Capturing private tabs is disabled");
    }
    if (expectedUrl !== undefined && (!tab.active || tab.url !== expectedUrl)) {
      throw new Error("The page changed before opening the area picker");
    }
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["shared/ui.js", "content/content-area-picker.js"]
    });
  } catch (err) {
    console.error("[VTM] Area picker activation failed:", err);
    throw err;
  }
}

browser.commands?.onCommand.addListener(async (command, tab) => {
  if (command !== AREA_CAPTURE_COMMAND || !Number.isInteger(tab?.id) || tab.incognito || !isWebPage(tab.url)) return;
  try {
    const stored = await browser.storage.local.get(AREA_SHORTCUT_ENABLED_KEY);
    if (stored[AREA_SHORTCUT_ENABLED_KEY] === true) return;
    await activateAreaPicker(tab.id);
  } catch {
    // Firefox can refuse script injection on protected pages.
  }
});

/* ═══════════════════════════════════════════════
   Manager Opening (Tab or Window)
   ═══════════════════════════════════════════════ */

const WIN_STATE_KEY = "vtm_window_state";
const MANAGER_PAGE_URL = browser.runtime.getURL("manager/manager.html");
const MANAGER_PAGE_PATTERN = `${MANAGER_PAGE_URL}*`;
let managerWindowId = null;

async function getWindowState() {
  const r = await browser.storage.local.get(WIN_STATE_KEY);
  return r[WIN_STATE_KEY] || null;
}

async function saveWindowState(state) {
  await browser.storage.local.set({ [WIN_STATE_KEY]: state });
}

function hasValidWindowBounds(win) {
  return Number.isFinite(win?.width) && win.width > 50 &&
    Number.isFinite(win?.height) && win.height > 50;
}

async function persistManagerWindowBounds(win) {
  if (!win || win.type !== "popup" || !hasValidWindowBounds(win)) return;

  await saveWindowState({
    left: win.left,
    top: win.top,
    width: win.width,
    height: win.height
  });
}

async function getManagerPopupWindows() {
  const managerTabs = await browser.tabs.query({ url: MANAGER_PAGE_PATTERN });
  const popupWindows = [];
  const seenWindowIds = new Set();

  for (const tab of managerTabs) {
    if (seenWindowIds.has(tab.windowId)) continue;
    seenWindowIds.add(tab.windowId);

    try {
      const win = await browser.windows.get(tab.windowId);
      if (win?.type === "popup") {
        popupWindows.push(win);
      }
    } catch {
      // Window disappeared while iterating.
    }
  }

  return popupWindows;
}

async function closeManagerPopupWindows() {
  const popupWindows = await getManagerPopupWindows();

  for (const win of popupWindows) {
    await persistManagerWindowBounds(win);

    try {
      await browser.windows.remove(win.id);
    } catch {
      // Ignore if the popup window is already closing.
    }

    if (managerWindowId === win.id) {
      managerWindowId = null;
    }
  }
}

async function closeManagerPopupWindowsIfBrowserClosed() {
  const windows = await browser.windows.getAll({ populate: false });
  const hasNormalBrowserWindows = windows.some(win => win.type === "normal");

  if (!hasNormalBrowserWindows) {
    await closeManagerPopupWindows();
  }
}

async function getManagerContext() {
  const managerTabs = await browser.tabs.query({ url: MANAGER_PAGE_PATTERN });
  if (!managerTabs.length) {
    managerWindowId = null;
    return null;
  }

  const preferredTabs = managerWindowId
    ? [
        ...managerTabs.filter(tab => tab.windowId === managerWindowId),
        ...managerTabs.filter(tab => tab.windowId !== managerWindowId)
      ]
    : managerTabs;

  for (const tab of preferredTabs) {
    try {
      const win = await browser.windows.get(tab.windowId);
      managerWindowId = win?.type === "popup" ? win.id : null;
      return { tab, win };
    } catch {
      // Try next manager tab if this one disappeared.
    }
  }

  managerWindowId = null;
  return null;
}

async function focusManagerContext(context, url) {
  if (!context?.tab) return false;

  if (url && context.tab.url !== url) {
    await browser.tabs.update(context.tab.id, { url });
  }

  await browser.tabs.update(context.tab.id, { active: true });

  if (context.win?.id != null) {
    await browser.windows.update(context.win.id, { focused: true });
  }

  managerWindowId = context.win?.type === "popup" ? context.win.id : null;
  return true;
}

let openingManager = Promise.resolve();

function openManager(params, openerWindowId, view) {
  const request = openingManager.then(() => showManager(params, openerWindowId, view));
  openingManager = request.catch(() => {});
  return request;
}

async function showManager(params = "", openerWindowId = null, requestedView = null) {
  const settings = await getSettings();
  const previousRoute = new URLSearchParams(params);
  const route = new URLSearchParams({ tab: requestedView || (previousRoute.get("tab") === "settings" ? "settings" : "manager") });
  const host = previousRoute.get("host");
  if (host) route.set("host", host);
  const targetWindowId = await resolveManagerTargetWindow(openerWindowId);
  if (targetWindowId != null) route.set("sourceWindowId", String(targetWindowId));
  const managerURL = `${MANAGER_PAGE_URL}#${route}`;

  const existingManager = await getManagerContext();
  if (existingManager) {
    await focusManagerContext(existingManager, managerURL);
    return;
  }

  if (settings.managerMode === "window") {
    // Restore saved window state or use defaults
    const saved = await getWindowState();
    const createOpts = {
      url: managerURL,
      type: "popup",
      width: saved?.width || 1100,
      height: saved?.height || 750
    };

    // Restore position if we have it
    if (saved?.left != null && saved?.top != null) {
      createOpts.left = saved.left;
      createOpts.top = saved.top;
    }

    try {
      const win = await browser.windows.create(createOpts);
      managerWindowId = win.id;

      // Save state when window is closed
      // (position/size are saved in the onRemoved listener below)
    } catch (err) {
      console.error("[VTM] Window create failed, falling back to tab:", err);
      await openManagerInTab(managerURL);
    }
  } else {
    await openManagerInTab(managerURL);
  }
}

async function openManagerInTab(url) {
  const existingManager = await getManagerContext();
  if (existingManager) {
    await focusManagerContext(existingManager, url);
    return;
  }

  await browser.tabs.create({ url });
}

async function resolveManagerTargetWindow(openerWindowId) {
  const candidateId = Number(openerWindowId);
  if (Number.isInteger(candidateId) && candidateId > 0) {
    try {
      const openerWindow = await browser.windows.get(candidateId);
      if (openerWindow?.type === "normal") return openerWindow.id;
    } catch {
      // Fall back to the last focused normal browser window.
    }
  }

  try {
    const lastFocused = await browser.windows.getLastFocused({ windowTypes: ["normal"] });
    return lastFocused?.id ?? null;
  } catch {
    return null;
  }
}

// Track window position/size changes for the manager window
browser.windows.onRemoved.addListener(async (windowId) => {
  if (windowId === managerWindowId) {
    managerWindowId = null;
  }

  try {
    await closeManagerPopupWindowsIfBrowserClosed();
  } catch {
    // Ignore transient shutdown errors.
  }
});

// Periodically save manager window bounds (Firefox doesn't have onBoundsChanged)
let lastSavedWindowBounds = null;

setInterval(async () => {
  if (!managerWindowId) return;
  try {
    const win = await browser.windows.get(managerWindowId);
    if (!win || win.type !== "popup" || !hasValidWindowBounds(win)) return;

    const boundsKey = `${win.left}:${win.top}:${win.width}:${win.height}`;
    if (boundsKey === lastSavedWindowBounds) return;

    await persistManagerWindowBounds(win);
    lastSavedWindowBounds = boundsKey;
  } catch {
    managerWindowId = null;
  }
}, 3000);

browser.runtime.onStartup.addListener(() => {
  closeManagerPopupWindows().catch(err => {
    console.error("[VTM] Failed to close restored manager popup:", err);
  });
});

/* ═══════════════════════════════════════════════
   Message Handler
   ═══════════════════════════════════════════════ */

async function notifyThumbnailsChanged() {
  try {
    await browser.runtime.sendMessage({ type: "THUMBNAILS_CHANGED" });
  } catch {
    // No manager needs to be open for storage operations to succeed.
  }
}

browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then(sendResponse)
    .catch(err => sendResponse({ ok: false, error: err.message }));
  return true;
});

const managerPages = new Set([
  "manager/manager.html", "manager2/manager2.html"
].map(path => browser.runtime.getURL(path)));
const trustedUiPages = new Set([browser.runtime.getURL("popup/popup.html"), ...managerPages]);

const contentCommands = new Set([
  "GET_SETTINGS", "GET_SELECTOR", "CHECK_RULES", "HAS_THUMBNAIL", "SELECTOR_PICKED", "CAPTURE_AND_SAVE",
  "ACTIVATE_AREA_PAGE_SHORTCUT"
]);

function parseMessageURL(value) {
  try { return new URL(value); } catch { return null; }
}

async function handleMessage(msg, sender) {
  if (sender?.id !== browser.runtime.id || typeof msg?.type !== "string") {
    return { ok: false, error: "Unauthorized sender" };
  }

  const tabId = sender.tab?.id;
  const senderURL = parseMessageURL(sender.url);
  if (!senderURL) return { ok: false, error: "Unknown sender page" };
  const senderPage = senderURL.href.split(/[?#]/, 1)[0];
  const isTrustedUi = trustedUiPages.has(senderPage);
  if (!isTrustedUi) {
    const isFile = senderURL.protocol === "file:";
    if (!contentCommands.has(msg.type) || sender.frameId !== 0 || !Number.isInteger(tabId) ||
        (!isFile && senderURL.protocol !== "https:" && senderURL.protocol !== "http:")) {
      return { ok: false, error: "Not allowed from this page" };
    }
    if (sender.tab.incognito) return { ok: false, error: "Capturing private tabs is disabled" };

    const tab = await browser.tabs.get(tabId);
    if (tab.incognito) return { ok: false, error: "Capturing private tabs is disabled" };
    const currentURL = parseMessageURL(tab.url);
    const needsPageUrl = msg.type === "CHECK_RULES" || msg.type === "HAS_THUMBNAIL" ||
      msg.type === "CAPTURE_AND_SAVE" || msg.type === "ACTIVATE_AREA_PAGE_SHORTCUT";
    // Firefox can report the sender document's original path after pushState.
    // Authorize its origin, then use the live tab URL for page-specific reads and writes.
    if (currentURL?.protocol !== senderURL.protocol ||
        (isFile ? currentURL.href !== senderURL.href : currentURL.origin !== senderURL.origin) ||
        (!isFile && sender.origin != null && sender.origin !== senderURL.origin) ||
        ((needsPageUrl || msg.url != null) && parseMessageURL(msg.url)?.href !== currentURL.href) ||
        (msg.hostname != null && msg.hostname !== currentURL.hostname)) {
      return { ok: false, error: "The page changed before the request. Please try again." };
    }
    if (msg.type === "HAS_THUMBNAIL") {
      return { ok: true, exists: (await readLivePreviewVersion(tab.url, tab)) !== null };
    }
    if (msg.type === "ACTIVATE_AREA_PAGE_SHORTCUT") {
      const [stored, hasPermission] = await Promise.all([
        browser.storage.local.get([AREA_SHORTCUT_KEY, AREA_SHORTCUT_ENABLED_KEY]),
        browser.permissions.contains(AREA_SHORTCUT_HOSTS)
      ]);
      if (!isWebPage(tab.url) || !tab.active || !stored[AREA_SHORTCUT_KEY] ||
          stored[AREA_SHORTCUT_ENABLED_KEY] !== true || !hasPermission) {
        return { ok: false, error: "The area shortcut is unavailable on this page" };
      }
      await activateAreaPicker(tabId, tab.url);
      return { ok: true };
    }
    msg = { ...msg, url: tab.url, hostname: currentURL.hostname, title: tab.title || currentURL.pathname };
  }

  switch (msg.type) {

    /* ── Selectors ── */
    case "GET_SELECTOR":
      return { ok: true, selector: await getSelector(msg.hostname) };

    case "SAVE_SELECTOR":
      await queueDomainConfigWrite(() => saveSelector(msg.hostname, msg.selector));
      return { ok: true };

    case "GET_ALL_SELECTORS":
      return { ok: true, data: await getAllSelectors() };

    case "DELETE_SELECTOR":
      await queueDomainConfigWrite(() => deleteSelector(msg.hostname));
      return { ok: true };

    /* ── Domain Configs ── */
    case "SAVE_DOMAIN_CONFIG":
      await queueDomainConfigWrite(() => saveDomainConfig(msg.hostname, msg.selector, msg.keywords));
      return { ok: true };

    case "DELETE_DOMAIN_CONFIG":
      await queueDomainConfigWrite(() => deleteDomainConfig(msg.hostname));
      return { ok: true };

    case "CLEAR_ALL_DOMAIN_CONFIGS":
      await queueDomainConfigWrite(clearAllDomainConfigs);
      return { ok: true };

    /* ── Thumbnails ── */
    case "GET_ALL_THUMBNAILS":
      return { ok: true, thumbnails: await managerThumbnails() };

    case "GET_THUMBNAIL_IMAGE": {
      if (!managerPages.has(senderPage)) return { ok: false, error: "A thumbnail manager is required" };
      if (typeof msg.id !== "string" || !msg.id) return { ok: false, error: "Missing thumbnail ID" };
      const record = await getThumbnailById(msg.id);
      if (!record) return { ok: true, dataUrl: null, timestamp: null, imageRevision: null, favIconUrl: "" };
      return {
        ok: true,
        dataUrl: typeof record.dataUrl === "string" && record.dataUrl ? record.dataUrl : null,
        timestamp: Number.isFinite(record.timestamp) ? record.timestamp : 0,
        imageRevision: record.imageRevision,
        favIconUrl: typeof record.favIconUrl === "string" ? record.favIconUrl : ""
      };
    }

    case "GET_THUMBNAILS_FOR_HOST":
      return { ok: true, thumbnails: await getThumbnailsForHost(msg.hostname) };

    case "GET_THUMBNAIL":
      return { ok: true, thumbnail: await getThumbnail(msg.url) };

    case "TOUCH_THUMBNAIL": {
      const thumbnail = msg.restoredTabId == null
        ? await touchThumbnail(msg.id || msg.url)
        : await bindRestoredThumbnail(msg.id, msg.restoredTabId);
      if (msg.restoredTabId != null && !thumbnail) return { ok: false, error: "Restored tab no longer matches this snapshot" };
      if (thumbnail) await notifyThumbnailsChanged();
      return { ok: true, thumbnail };
    }

    case "DELETE_THUMBNAIL":
      await deleteThumbnail(msg.id || msg.url);
      await notifyThumbnailsChanged();
      return { ok: true };

    case "DELETE_THUMBNAILS_BATCH": {
      const ids = Array.isArray(msg.ids) ? msg.ids : [];
      for (const id of ids) {
        await deleteThumbnail(id);
      }
      if (ids.length) await notifyThumbnailsChanged();
      return { ok: true, deleted: ids.length };
    }

    case "CLEAR_ALL_THUMBNAILS":
      await clearAllThumbnails();
      await notifyThumbnailsChanged();
      return { ok: true };

    case "INJECT_AUTOCAPTURE": {
      const targetTabId = msg.tabId;
      if (!targetTabId) return { ok: false, error: "No tab ID" };
      await browser.scripting.executeScript({
        target: { tabId: targetTabId },
        files: ["content/content-autocapture.js"]
      });
      return { ok: true };
    }

    /* ── Capture ── */
    case "CAPTURE_AND_SAVE": {
      if (!tabId) return { ok: false, error: "No tab ID" };
      if (sender.tab.incognito) {
        return { ok: false, error: "Capturing private tabs is disabled" };
      }
      if (sender.frameId != null && sender.frameId !== 0) {
        return { ok: false, error: "Capture is only supported in the main frame" };
      }
      if (typeof msg.documentToken !== "string" || !msg.documentToken || msg.documentToken.length > 128) {
        return { ok: false, error: "Reload this page before capturing it" };
      }

      const targetUrl = msg.url || sender.tab?.url || "";
      const targetTitle = msg.title || targetUrl || "Untitled";
      const windowId = sender.tab.windowId;
      const isAutoCapture = msg.source === "auto";
      const guard = watchCaptureTarget(tabId, windowId);
      let ownsAutoCaptureLock = false;
      let autoScopeKey;
      let expectedPreview;

      try {
        // Reject private captures before any database/deduplication access.
        const initialTab = await browser.tabs.get(tabId);
        if (initialTab.incognito) {
          return { ok: false, error: "Capturing private tabs is disabled" };
        }
        if (initialTab.url !== targetUrl || initialTab.windowId !== windowId) {
          return { ok: false, error: "The page changed before capture. Please try again." };
        }

        const access = await capturePermissions();
        if (isAutoCapture) {
          if (!access.automatic) {
            return { ok: true, skipped: true, reason: "auto-disabled" };
          }
          autoScopeKey = JSON.stringify([tabId, initialTab.cookieStoreId || null, targetUrl]);
          if (inFlightAutoCaptures.has(autoScopeKey)) {
            return { ok: true, skipped: true, reason: "in-flight" };
          }
          inFlightAutoCaptures.add(autoScopeKey);
          ownsAutoCaptureLock = true;
          expectedPreview = await readLivePreviewVersion(targetUrl, initialTab);
          const age = expectedPreview ? Date.now() - expectedPreview.capturedAt : Infinity;
          if (age >= 0 && age < AUTO_PREVIEW_MAX_AGE_MS) {
            return { ok: true, skipped: true, reason: "fresh", refreshAfterMs: AUTO_PREVIEW_MAX_AGE_MS - age };
          }
        }
        const captureSession = await getCaptureSession();
        await verifyCaptureTarget(tabId, windowId, targetUrl, msg.documentToken, guard, access.requireActive);

        // With host access, always bind the screenshot to its tab ID. activeTab-only
        // capture uses the visible-tab API and rejects detected activation changes.
        const fullDataUrl = await captureTab(
          tabId,
          windowId,
          msg.documentRect || null,
          access.allUrls
        );
        if (!fullDataUrl) {
          console.log("[VTM] CAPTURE_AND_SAVE failed: Capture returned null");
          return { ok: false, error: "Capture failed" };
        }

        console.log("[VTM] Capture successful, length:", fullDataUrl.length);
        let finalDataUrl = fullDataUrl;
        if (!msg.documentRect && msg.rect && msg.rect.width > 0 && msg.rect.height > 0) {
          console.log("[VTM] Cropping image...", msg.rect);
          finalDataUrl = await cropImage(fullDataUrl, msg.rect);
          console.log("[VTM] Crop successful, new length:", finalDataUrl.length);
        }

        const imageDimensions = await getImageDimensions(finalDataUrl);
        if (imageDimensions.width <= 0 || imageDimensions.height <= 0 ||
            imageDimensions.width > CAPTURE_MAX_WIDTH || imageDimensions.height > CAPTURE_MAX_HEIGHT) {
          return { ok: false, error: "Captured image exceeds the supported size" };
        }
        // The user may disable automatic or background capture while Firefox renders the image.
        const finalAccess = isAutoCapture ? await capturePermissions() : access;
        if (isAutoCapture && !finalAccess.automatic) return { ok: true, skipped: true, reason: "auto-disabled" };
        const tab = await verifyCaptureTarget(tabId, windowId, targetUrl, msg.documentToken, guard, finalAccess.requireActive);
        const isAdditionalManualCapture = ["manual-area", "manual-element"].includes(msg.source);

        console.log("[VTM] Saving to IndexedDB...");
        let savedRecord;
        try {
          savedRecord = await saveThumbnail({
            url: targetUrl,
            ...sourceOfTab(tab, captureSession),
            manualSnapshot: isAdditionalManualCapture,
            hostname: new URL(targetUrl).hostname,
            title: targetTitle,
            dataUrl: finalDataUrl,
            favIconUrl: tab.favIconUrl || tab.iconUrl || "",
            selector: msg.selector || "",
            imageWidth: imageDimensions.width,
            imageHeight: imageDimensions.height
          }, {
            replaceExisting: !isAdditionalManualCapture,
            expectedPreview
          });
          if (!savedRecord) return { ok: true, skipped: true, reason: "superseded" };
          console.log("[VTM] IndexedDB save successful!");
        } catch (dbErr) {
          console.error("[VTM] IndexedDB save error:", dbErr);
          if (dbErr.name === "ThumbnailQuotaError" || dbErr.name === "QuotaExceededError") {
            return { ok: false, code: "THUMBNAIL_QUOTA", error: "Thumbnail storage is full. Delete thumbnails in the manager and try again." };
          }
          return { ok: false, error: "DB Error: " + dbErr.message };
        }

        await notifyThumbnailsChanged();

        return { ok: true, id: savedRecord.id, refreshAfterMs: AUTO_PREVIEW_MAX_AGE_MS };
      } finally {
        guard.dispose();
        if (ownsAutoCaptureLock) {
          inFlightAutoCaptures.delete(autoScopeKey);
        }
      }
    }



    /* ── Tabs ── */
    case "GET_TABS_FOR_HOST": {
      const tabs = await browser.tabs.query({});
      const filtered = tabs.filter(tab => {
        try { return new URL(tab.url).hostname === msg.hostname; }
        catch { return false; }
      });
      return { ok: true, tabs: filtered };
    }

    case "SWITCH_TO_TAB":
      try {
        await browser.tabs.update(msg.tabId, { active: true });
        if (msg.windowId) {
          await browser.windows.update(msg.windowId, { focused: true });
        }
      } catch (err) {
        console.error("[VTM] Tab switch failed:", err);
      }
      return { ok: true };

    case "GET_ACTIVE_HOSTNAME": {
      const tabs = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tabs.length || !tabs[0].url) return { ok: true, hostname: null };
      try {
        return { ok: true, hostname: new URL(tabs[0].url).hostname };
      } catch {
        return { ok: true, hostname: null };
      }
    }

    /* ── Picker ── */
    case "ACTIVATE_PICKER":
      await activatePicker(msg.tabId);
      return { ok: true };

    case "ACTIVATE_AREA_PICKER":
      await activateAreaPicker(msg.tabId);
      return { ok: true };

    case "SELECTOR_PICKED":
      if (isTrustedUi || typeof msg.selector !== "string" || !msg.selector.trim() || msg.selector.length > 8192) {
        return { ok: false, error: "Invalid picker selection" };
      }
      await queueDomainConfigWrite(() => saveSelector(msg.hostname, msg.selector));
      return { ok: true };

    /* ── Rules ── */
    case "SAVE_RULE":
      await queueDomainConfigWrite(() => saveRule(msg.hostname, msg.keyword));
      return { ok: true };

    case "GET_ALL_RULES":
      return { ok: true, rules: await getAllRules() };

    case "DELETE_RULE":
      await queueDomainConfigWrite(() => deleteRule(msg.index));
      return { ok: true };

    case "CHECK_RULES":
      {
        const { rules, matching } = await inspectRules(msg.hostname, msg.title, msg.url);
        if (!isTrustedUi) return { ok: true, ruleMatched: matching.length > 0, hasRules: rules.length > 0 };
        return {
          ok: true,
          matching,
          hasRules: rules.length > 0
        };
      }

    /* ── Settings ── */
    case "GET_SETTINGS": {
      const settings = await getSettings();
      if (isTrustedUi) return { ok: true, settings };
      const { captureDelay, autoCaptureEnabled, backgroundCaptureEnabled, theme, language } = settings;
      return { ok: true, settings: { captureDelay, autoCaptureEnabled, backgroundCaptureEnabled, theme, language } };
    }

    case "SAVE_SETTING":
      await saveSetting(msg.key, msg.value);
      return { ok: true, settings: await getSettings() };

    case "SET_AREA_PAGE_SHORTCUT":
      if (senderPage !== MANAGER_PAGE_URL) return { ok: false, error: "Manager settings are required" };
      await setAreaPageShortcut(msg.shortcut);
      return { ok: true };

    case "EXPORT_BACKUP":
    case "IMPORT_BACKUP": {
      if (senderPage !== MANAGER_PAGE_URL) return { ok: false, error: "Manager settings are required" };
      try {
        if (msg.type === "EXPORT_BACKUP") return { ok: true, file: await exportBackup(msg.viewSettings) };
        return { ok: true, ...await importBackup(msg.file) };
      } catch (error) {
        return { ok: false, code: error.name, error: error.message };
      }
    }

    /* ── Managers ── */
    case "OPEN_MANAGER":
      await openManager(msg.params || "", msg.openerWindowId ?? sender.tab?.windowId);
      return { ok: true };

    case "OPEN_MANAGER2":
      await openManager(msg.params || "", msg.openerWindowId ?? sender.tab?.windowId, "vtm2");
      return { ok: true };

    default:
      return { ok: false, error: "Unknown: " + msg.type };
  }
}

/* ═══════════════════════════════════════════════
   Badge
   ═══════════════════════════════════════════════ */

async function updateBadge() {
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tabs.length || !tabs[0].url) return;
    const hostname = new URL(tabs[0].url).hostname;
    if (!hostname) return;
    const selector = await getSelector(hostname);
    browser.action.setBadgeText({ text: selector ? "●" : "" });
    if (selector) {
      browser.action.setBadgeBackgroundColor({ color: "#4CAF50" });
    }
  } catch { /* ignore */ }
}

browser.tabs.onActivated.addListener(updateBadge);
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "complete" || changeInfo.url) {
    updateBadge();
  }
});
function onContentScriptPermissionsChanged() {
  void Promise.allSettled([syncAutoCaptureContentScript(), syncAreaShortcutScript()]).then(results => {
    for (const result of results) {
      if (result.status === "rejected") console.error("[VTM] Failed to sync content scripts:", result.reason);
    }
  });
}
browser.permissions.onAdded.addListener(onContentScriptPermissionsChanged);
browser.permissions.onRemoved.addListener(onContentScriptPermissionsChanged);

/* ═══════════════════════════════════════════════
   Durable thumbnail retention
   ═══════════════════════════════════════════════ */

const THUMBNAIL_RETENTION_ALARM = "vtm-thumbnail-retention";
const thumbnailRetention = createThumbnailRetention({
  getSettings,
  getSession: getCaptureSession,
  getOpenTabs: () => browser.tabs.query({}),
  reconcileRecords: reconcileThumbnailRetention,
  notifyChanged: () => notifyThumbnailsChanged()
});

function requestThumbnailRetentionSweep() {
  return thumbnailRetention.requestSweep();
}

function queueThumbnailRetentionSweep() {
  return requestThumbnailRetentionSweep().catch(error => {
    console.error("[VTM] Thumbnail retention failed; will retry:", error);
  });
}

async function ensureThumbnailRetentionAlarm() {
  const alarm = await browser.alarms.get(THUMBNAIL_RETENTION_ALARM);
  if (!alarm || alarm.periodInMinutes !== 1) {
    // Do not replace a valid alarm whenever an event wakes the background page.
    await browser.alarms.create(THUMBNAIL_RETENTION_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  }
}

browser.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === THUMBNAIL_RETENTION_ALARM) return queueThumbnailRetentionSweep();
});
browser.tabs.onCreated.addListener(queueThumbnailRetentionSweep);
browser.tabs.onRemoved.addListener(queueThumbnailRetentionSweep);
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) return queueThumbnailRetentionSweep();
});
browser.runtime.onStartup.addListener(() => {
  return ensureThumbnailRetentionAlarm()
    .then(requestThumbnailRetentionSweep)
    .catch(error => console.error("[VTM] Retention startup failed:", error));
});

/* ═══════════════════════════════════════════════
   Init
   ═══════════════════════════════════════════════ */

async function initializeExtension() {
  await initDB();
  await ensureDefaultSettings();
  await ensureThumbnailRetentionAlarm();
  await queueThumbnailRetentionSweep();
  await Promise.all([syncAutoCaptureContentScript(), syncAreaShortcutScript()]);
}

initializeExtension().catch(err => console.error("[VTM] Init failed:", err));

self.addEventListener("activate", () => {
  initializeExtension().catch(err => console.error("[VTM] Reinit failed:", err));
});
