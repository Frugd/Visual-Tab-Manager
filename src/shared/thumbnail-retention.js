const DEFAULT_CLOSED_TAB_TTL = 30 * 60 * 1000;

/** Coordinates retention sweeps; record changes are committed by the adapter. */
export function createThumbnailRetention({
  getSettings,
  getOpenTabs,
  getSession = async () => null,
  reconcileRecords,
  notifyChanged = () => {},
  now = () => Date.now()
}) {
  let running = false;
  let pending = [];
  let generation = 0;
  let invalidateActiveSweep = null;

  async function sweep(validity) {
    const [settings, tabs, session] = await Promise.all([getSettings(), getOpenTabs(), getSession()]);
    if (!validity.isCurrent()) return;
    const configuredTTL = settings?.closedTabTTL;
    const ttl = Number.isFinite(configuredTTL) && configuredTTL >= 0
      ? configuredTTL
      : DEFAULT_CLOSED_TAB_TTL;
    const byId = new Map();
    const urls = new Set();
    const containerUrls = new Set();
    for (const tab of tabs) {
      if (tab.incognito || !tab.url) continue;
      byId.set(tab.id, tab);
      urls.add(tab.url);
      if (tab.cookieStoreId) containerUrls.add(JSON.stringify([tab.cookieStoreId, tab.url]));
    }
    function isOpen(record) {
      if (session && record.captureSession === session && Number.isInteger(record.sourceTabId)) {
        const tab = byId.get(record.sourceTabId);
        return Boolean(tab && tab.url === record.url && (tab.cookieStoreId || null) === record.cookieStoreId);
      }
      if (record.cookieStoreId) return containerUrls.has(JSON.stringify([record.cookieStoreId, record.url]));
      // A legacy snapshot has no container provenance. Preserve the earlier
      // retention rule for it without linking it to a tab in the interface.
      return urls.has(record.url);
    }
    const changed = await reconcileRecords(isOpen, now(), ttl, validity);
    if (changed) await notifyChanged();
  }

  async function drain() {
    while (pending.length) {
      // Calls received during this sweep share one subsequent fresh snapshot.
      const batch = pending;
      pending = [];
      const expectedGeneration = generation;
      const invalidationListeners = new Set();
      const validity = {
        isCurrent: () => expectedGeneration === generation,
        onInvalidated(listener) {
          if (!this.isCurrent()) {
            listener();
            return () => {};
          }
          invalidationListeners.add(listener);
          return () => invalidationListeners.delete(listener);
        }
      };
      invalidateActiveSweep = () => {
        for (const listener of [...invalidationListeners]) listener();
      };
      try {
        await sweep(validity);
        if (validity.isCurrent()) {
          for (const waiter of batch) waiter.resolve();
        } else {
          // An observed tab/settings event invalidated this snapshot. Complete
          // the original callers only after the fresh follow-up sweep succeeds.
          pending.unshift(...batch);
        }
      } catch (error) {
        // A failed transaction does not consume a close time. The next event or
        // alarm retries against the same persisted records, including expired ones.
        if (validity.isCurrent()) {
          for (const waiter of batch) waiter.reject(error);
        } else {
          pending.unshift(...batch);
        }
      } finally {
        invalidateActiveSweep = null;
      }
    }
    running = false;
  }

  function requestSweep() {
    const completion = new Promise((resolve, reject) => pending.push({ resolve, reject }));
    generation++;
    invalidateActiveSweep?.();
    if (!running) {
      running = true;
      void drain();
    }
    return completion;
  }

  return Object.freeze({ requestSweep });
}
