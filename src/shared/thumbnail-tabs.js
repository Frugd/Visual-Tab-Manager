(() => {
  function indexTabs(tabs) {
    const byId = new Map();
    const uniqueByStore = new Map();
    for (const tab of tabs) {
      if (tab.incognito || !tab.cookieStoreId || !tab.url || !Number.isInteger(tab.id)) continue;
      byId.set(tab.id, tab);
      let urls = uniqueByStore.get(tab.cookieStoreId);
      if (!urls) {
        urls = new Map();
        uniqueByStore.set(tab.cookieStoreId, urls);
      }
      urls.set(tab.url, urls.has(tab.url) ? null : tab);
    }

    function find(thumb) {
      if (!thumb.cookieStoreId) return null;
      if (thumb.sourceTabId != null) {
        const tab = byId.get(thumb.sourceTabId);
        return tab && tab.url === thumb.url && tab.cookieStoreId === thumb.cookieStoreId ? tab : null;
      }
      return uniqueByStore.get(thumb.cookieStoreId)?.get(thumb.url) ?? null;
    }

    function previews(thumbnails) {
      const results = new Map();
      for (const thumb of thumbnails) {
        if (!thumb?.hasImage) continue;
        const tab = find(thumb);
        if (!tab) continue;
        if (!results.has(tab.id)) results.set(tab.id, []);
        results.get(tab.id).push(thumb);
      }
      for (const [tabId, images] of results) {
        images.sort((first, second) =>
          Number(second.sourceTabId === tabId) - Number(first.sourceTabId === tabId) ||
          (second.timestamp || 0) - (first.timestamp || 0));
      }
      return results;
    }

    return { find, previews };
  }

  globalThis.VTM_THUMBNAIL_TABS = { indexTabs };
})();
