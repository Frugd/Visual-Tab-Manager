// Run the original managers in a VM with inert DOM/browser adapters.
// Screenshots are test strings; no browser, network, or user profile is accessed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createHarness(kind) {
  const filename = path.join(__dirname, '..', 'src', kind, `${kind}.js`);
  let source = fs.readFileSync(filename, 'utf8');
  const nodes = new Map();
  const node = name => {
    if (!nodes.has(name)) {
      const handlers = new Map();
      nodes.set(name, {
        hidden: true, style: {}, dataset: {}, value: '',
        classList: { toggle(key, value) { this[key] = value; } },
        querySelector: key => node(name + key),
        setAttribute(key, value) { this[key] = value; },
        addEventListener(type, handler) { handlers.set(type, [...handlers.get(type) || [], handler]); },
        emit(type, event = {}) { handlers.get(type)?.forEach(handler => handler(event)); },
        removeAttribute(key) { delete this[key]; }
      });
    }
    return nodes.get(name);
  };
  const timers = new Map();
  let timerId = 0;
  const setTimeout = callback => { timers.set(++timerId, callback); return timerId; };
  const clearTimeout = id => timers.delete(id);
  const listeners = [];
  const requests = [];
  const imageReads = [];
  const renders = [];
  const errors = [];
  const notices = [];
  let domainRefreshes = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  const event = () => {
    const handlers = [];
    return { addListener: handler => handlers.push(handler), emit: (...args) => handlers.forEach(handler => handler(...args)) };
  };
  const context = vm.createContext({
    VTM_UI: { normalizeLanguage: value => value, normalizeTheme: value => value, t: (_language, key) => key, applyTranslations() {} },
    document: { querySelector: node, getElementById: node, querySelectorAll: () => [], addEventListener() {} },
    window: { setTimeout, clearTimeout, addEventListener() {} }, setTimeout, clearTimeout,
    browser: {
      runtime: { id: 'ui-audit', getURL: p => `moz-extension://ui-audit/${p}`,
        onMessage: { addListener: listener => listeners.push(listener) },
        sendMessage(message) {
          if (message.type === 'GET_THUMBNAIL_IMAGE') {
            return new Promise((resolve, reject) => imageReads.push({ id: message.id, resolve, reject }));
          }
          assert.equal(message.type, 'GET_ALL_THUMBNAILS');
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          return new Promise((resolve, reject) => requests.push({ resolve, reject })).finally(() => { inFlight--; });
        }
      },
      tabs: Object.fromEntries(['onCreated', 'onUpdated', 'onRemoved', 'onMoved', 'onActivated', 'onAttached', 'onDetached'].map(name => [name, event()])),
      windows: { onRemoved: event() }
    },
    console: { error: (...args) => errors.push(args) },
    auditRender: value => renders.push(value),
    auditDomains: async () => { domainRefreshes++; },
    auditError: error => errors.push(error),
    auditNotice: message => notices.push(message)
  });
  if (kind === 'manager') {
    assert.ok(/\ninit\(\);\s*$/.test(source));
    source = source.replace(/\ninit\(\);\s*$/, `
      fetchOpenTabs = async () => {};
      loadDomains = auditDomains;
      renderPage = () => auditRender(state.allThumbnails.map(thumb => thumb.id).join(','));
      updateCounter = () => {};
      toast = auditError;
      globalThis.audit = { state, dom, load: loadAllThumbnails, restoreThumbnail, onGridClick };
      bindEvents();
    `);
  } else {
    assert.ok(source.includes('init().catch(showActionError);'));
    source = source.replace('init().catch(showActionError);', `
      render = () => auditRender(state.thumbnails.map(thumb => thumb.id).join(','));
      showActionError = auditError;
      showToast = auditNotice;
      globalThis.audit = {
        state, dom, load: loadThumbnails, loadTabs, showThumbnail, hideThumbnail,
        handleKeyDown, handleKeyUp, updateSection, updateContextMenuLabels, unloadTabs, createRow
      };
      bindEvents();
    `);
  }
  const helper = path.join(__dirname, '..', 'src', 'shared', 'thumbnail-tabs.js');
  vm.runInContext(fs.readFileSync(helper, 'utf8'), context, { filename: helper });
  vm.runInContext(source, context, { filename });
  assert.equal(listeners.length, 1, `${kind} must register its actual runtime notification handler`);
  return {
    ...context.audit, context, requests, imageReads, renders, errors, notices, timers,
    notify: (sender = { id: 'ui-audit' }, type = 'THUMBNAILS_CHANGED') => listeners[0]({ type }, sender),
    flushTimers() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback()); },
    reply(index, thumbnails) { requests[index].resolve({ ok: true, thumbnails }); },
    settle: async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); },
    stats: () => ({ peakInFlight, domainRefreshes })
  };
}

const thumb = (id, timestamp = 1) => ({ id, url: `https://${id}.example/`, hostname: `${id}.example`, hasImage: true, imageRevision: 1, cookieStoreId: 'firefox-default', timestamp });

async function checkCardAndPreviewIdentity() {
  const photo = thumb('account');
  const named = 'firefox-container-2';
  const tab = (id, windowId, cookieStoreId = photo.cookieStoreId) => ({ id, windowId, cookieStoreId, url: photo.url });
  const first = tab(10, 1);
  const second = tab(11, 2);
  const otherAccount = tab(12, 1, named);
  const privateTab = { ...tab(13, 3), incognito: true };
  const tabs = [first, second, otherAccount, privateTab];
  const exact = { ...photo, sourceTabId: 11 };
  const otherPhoto = { ...photo, id: 'other', cookieStoreId: named, sourceTabId: 12 };
  const legacy = { ...photo, id: 'legacy', cookieStoreId: null };
  const olderLegacy = { ...legacy, id: 'older-legacy', sourceTabId: 10 };
  const h = createHarness('manager');
  const { indexTabs } = h.context.VTM_THUMBNAIL_TABS;
  const index = indexTabs(tabs);
  assert.equal(index.find(exact), second);
  assert.equal(index.find(photo), null, 'Same-context duplicates in different windows are ambiguous');
  assert.equal(index.find(otherPhoto), otherAccount);
  assert.equal(index.find({ ...photo, sourceTabId: 12 }), null);
  assert.equal(index.find({ ...photo, sourceTabId: 13 }), null);
  assert.equal(index.find(legacy), null);
  assert.equal(index.find(olderLegacy), null);
  const unique = indexTabs([first, privateTab, otherAccount]);
  assert.equal(unique.find(photo), first);
  assert.equal(unique.find(exact), null, 'A closed tab in this session cannot bind to a duplicate');
  assert.equal(unique.find({ ...photo, url: 'https://different.example/', sourceTabId: 10 }), null);
  const linked = { ...photo, sourceTabId: 10 };
  const newer = { ...photo, id: 'newer', timestamp: 20 };
  assert.deepEqual(Array.from(unique.previews([newer, linked]).get(10)), [linked, newer]);

  h.state.allThumbnails = [legacy, olderLegacy, otherPhoto, exact];
  const switched = [];
  h.context.browser.tabs.query = async () => tabs;
  h.context.browser.tabs.update = async id => switched.push(id);
  h.context.browser.windows.update = async () => {};
  const click = id => h.onGridClick({ target: { closest(selector) {
    return selector === '.thumb-card' ? { dataset: { id }, classList: { contains: () => false } } : null;
  } } });
  await click(exact.id);
  await click(otherPhoto.id);
  assert.deepEqual(switched, [11, 12], 'Cards activate their own tab IDs');
  console.log('PASS: records and cards distinguish duplicate tabs, containers, stale IDs and legacy snapshots');

  const live = createHarness('manager2');
  live.context.browser.windows.getLastFocused = async () => ({ id: 1, type: 'normal' });
  live.context.browser.windows.get = async () => ({ id: 1, type: 'normal' });
  let open = [first, privateTab, otherAccount];
  live.context.browser.tabs.query = async options => {
    assert.deepEqual(Object.keys(options), []);
    return open;
  };
  const pending = live.load();
  live.reply(0, [legacy, olderLegacy, photo, otherPhoto]);
  await pending;
  await live.loadTabs();
  assert.deepEqual(Array.from(live.state.tabs, item => item.id), [10, 12]);
  assert.deepEqual(Array.from(live.state.thumbnailsByTabId.get(10)), [photo]);
  assert.deepEqual(Array.from(live.state.thumbnailsByTabId.get(12)), [otherPhoto]);
  live.state.thumbnailTabId = 10;
  live.dom.thumbnailOverlay.hidden = false;
  open = tabs;
  await live.loadTabs();
  assert.equal(live.state.thumbnailsByTabId.has(10), false);
  assert.deepEqual(Array.from(live.state.thumbnailsByTabId.get(12)), [otherPhoto]);
  assert.equal(live.dom.thumbnailOverlay.hidden, true);
  assert.equal(live.dom.thumbnailImage.src, undefined);
  console.log('PASS: manager2 clears a hover when a duplicate appears in a different window');
}

async function checkRestoreContext() {
  const h = createHarness('manager');
  const { browser } = h.context;
  const created = [];
  const touched = [];
  const permissionRequests = [];
  const confirmations = [];
  let grant = true;
  let accept = false;
  let missing = false;
  let windows = [{ id: 1, focused: true, incognito: true }, { id: 2, incognito: false }];
  h.context.confirm = prompt => { confirmations.push(prompt); return accept; };
  browser.permissions = { request: async options => {
    permissionRequests.push(Array.from(options.permissions));
    return grant;
  } };
  browser.windows.getAll = async () => windows;
  browser.windows.update = async () => {};
  browser.tabs.create = async options => {
    created.push({ ...options });
    if (missing) throw new Error('Unknown container');
    return { id: 99, url: options.url };
  };
  browser.runtime.sendMessage = async message => { touched.push({ ...message }); return { ok: true }; };
  const normal = thumb('account');
  const named = { ...normal, cookieStoreId: 'firefox-container-2' };
  const legacy = { ...normal, cookieStoreId: null };
  const options = { url: normal.url, active: true, windowId: 2 };
  await h.restoreThumbnail(normal);
  assert.deepEqual(created, [options]);
  assert.deepEqual(permissionRequests, []);
  assert.deepEqual(touched, [{ type: 'TOUCH_THUMBNAIL', id: normal.id, restoredTabId: 99 }]);
  assert.equal(await h.restoreThumbnail(legacy), null);
  assert.equal(created.length, 1);
  accept = true;
  await h.restoreThumbnail(legacy);
  assert.deepEqual(created[1], options);
  assert.equal(touched.length, 1, 'Opening a legacy address must not relabel its original account');
  assert.equal(confirmations.length, 2);
  assert.deepEqual(permissionRequests, []);
  const restore = h.restoreThumbnail(named);
  assert.deepEqual(permissionRequests, [['cookies']], 'Permission request must start inside the click gesture');
  await restore;
  assert.deepEqual(created[2], { ...options, cookieStoreId: named.cookieStoreId });
  assert.equal(touched.length, 2);
  grant = false;
  await assert.rejects(h.restoreThumbnail(named), /containerPermission/);
  assert.equal(created.length, 3);
  grant = true;
  missing = true;
  await assert.rejects(h.restoreThumbnail(named), /containerUnavailable/);
  assert.deepEqual(created.slice(3), [{ ...options, cookieStoreId: named.cookieStoreId }]);
  await assert.rejects(h.restoreThumbnail({ ...normal, cookieStoreId: 'firefox-private' }), /containerUnavailable/);
  windows = [{ id: 1, incognito: true }];
  await assert.rejects(h.restoreThumbnail(normal), /normalWindowRequired/);
  assert.equal(created.length, 4);
  assert.equal(touched.length, 2);
  console.log('PASS: restore keeps the original container, confirms unknown context and excludes private windows');
}

async function checkRestoreNavigation() {
  const h = createHarness('manager');
  const { browser } = h.context;
  const photo = thumb('delayed');
  const tab = { id: 7, url: 'about:blank' };
  function event() {
    const listeners = new Set();
    return {
      addListener: cb => listeners.add(cb),
      removeListener: cb => listeners.delete(cb),
      emit: (...args) => listeners.forEach(cb => cb(...args)),
      listeners
    };
  }
  browser.tabs.onUpdated = event();
  browser.tabs.onRemoved = event();
  browser.windows.getAll = async () => [{ id: 1 }];
  browser.windows.update = async () => {};
  browser.tabs.create = async () => tab;
  browser.tabs.get = async () => tab;
  const touched = [];
  let acceptBinding = true;
  browser.runtime.sendMessage = async msg => { touched.push(msg); return { ok: acceptBinding }; };
  for (const outcome of ['match', 'redirect', 'removed', 'timeout', 'rejected']) {
    const before = touched.length;
    acceptBinding = outcome !== 'rejected';
    const pending = h.restoreThumbnail(photo);
    await h.settle();
    assert.equal(browser.tabs.onUpdated.listeners.size, 1);
    browser.tabs.onUpdated.emit(8, { url: photo.url });
    assert.equal(touched.length, before);
    if (outcome === 'removed') browser.tabs.onRemoved.emit(tab.id);
    else if (outcome === 'timeout') h.flushTimers();
    else browser.tabs.onUpdated.emit(tab.id, { url: outcome === 'redirect' ? 'https://elsewhere.test/' : photo.url });
    assert.equal((await pending).linked, outcome === 'match', outcome);
    assert.equal(touched.length, before + Number(outcome === 'match' || outcome === 'rejected'));
    assert.equal(browser.tabs.onUpdated.listeners.size + browser.tabs.onRemoved.listeners.size + h.timers.size, 0);
  }
  console.log('PASS: restore waits for the saved URL and releases listeners on redirect, close, timeout or refusal');
}

async function main() {
  await checkCardAndPreviewIdentity();
  await checkRestoreContext();
  await checkRestoreNavigation();
  for (const kind of ['manager', 'manager2']) {
    {
      const h = createHarness(kind);
      h.notify({ id: 'other-extension' });
      h.notify({ id: 'ui-audit', tab: { id: 5 } });
      h.notify({ id: 'ui-audit' }, 'UNRELATED');
      assert.equal(h.timers.size, 0);
      h.notify(); h.notify(); h.notify();
      assert.equal(h.timers.size, 1);
      h.flushTimers();
      assert.equal(h.requests.length, 1);
      h.reply(0, [thumb('first')]);
      await h.settle();
      assert.deepEqual(h.renders, ['first']);
      h.notify();
      h.flushTimers();
      h.reply(1, []);
      await h.settle();
      assert.deepEqual(h.renders, ['first', '']);
      if (kind === 'manager') assert.equal(h.stats().domainRefreshes, 2);
      console.log(`PASS: ${kind} trusts background notifications, coalesces bursts, and displays additions/deletions`);
    }

    {
      const h = createHarness(kind);
      const pending = h.load();
      h.notify(); h.notify();
      h.flushTimers();
      assert.equal(h.requests.length, 1, 'Notification must not start an overlapping fetch');
      h.reply(0, [thumb('obsolete')]);
      await h.settle();
      assert.deepEqual(h.renders, [], 'The response invalidated by a notification must not render');
      assert.equal(h.requests.length, 2);
      h.reply(1, [thumb('current')]);
      await pending;
      assert.deepEqual(h.renders, ['current']);
      assert.equal(h.stats().peakInFlight, 1);
      assert.equal(h.timers.size, 0);
      console.log(`PASS: ${kind} serializes refreshes and discards stale in-flight responses`);
    }

    {
      const h = createHarness(kind);
      const pending = h.load();
      h.requests[0].resolve({ ok: false, error: 'Storage unavailable' });
      await pending;
      assert.equal(h.renders.length, 0);
      assert.ok(h.errors.length > 0);
      h.notify(); h.flushTimers();
      h.reply(1, [thumb('retry')]);
      await h.settle();
      assert.deepEqual(h.renders, ['retry']);
      console.log(`PASS: ${kind} reports failed loads and releases the queue for a later notification`);
    }
  }

  {
    const h = createHarness('manager2');
    const first = thumb('hovered');
    h.state.tabs = [{ id: 7, url: first.url, title: 'Hovered tab', cookieStoreId: 'firefox-default' }];
    h.state.tabIndex = h.context.VTM_THUMBNAIL_TABS.indexTabs(h.state.tabs);
    const pending = h.load();
    h.reply(0, [first]);
    await pending;
    assert.equal(h.imageReads.length, 0, 'Loading the tab list must not request pixels');
    const hover = () => h.showThumbnail({ clientX: 10, clientY: 15 }, h.state.tabs[0]);
    hover(); hover();
    assert.deepEqual(h.imageReads.map(read => read.id), [first.id]);
    h.imageReads[0].resolve({ ok: true, imageRevision: 1, dataUrl: 'FIRST' });
    await h.settle();
    assert.equal(h.dom.thumbnailImage.src, 'FIRST');
    h.notify(); h.flushTimers();
    h.reply(1, [{ ...first, timestamp: 2 }]);
    await h.settle();
    assert.equal(h.imageReads.length, 1, 'Metadata-only edits must not reload the image');
    h.notify(); h.flushTimers();
    h.reply(2, [{ ...first, timestamp: 2, imageRevision: 2 }]);
    await h.settle();
    assert.equal(h.imageReads.length, 2);
    assert.equal(h.dom.thumbnailImage.src, undefined, 'Clear previous pixels while their replacement loads');
    h.imageReads[1].resolve({ ok: true, imageRevision: 2, dataUrl: 'NEW' });
    await h.settle();
    assert.equal(h.dom.thumbnailImage.src, 'NEW');
    assert.equal(h.dom.thumbnailOverlay.hidden, false);
    h.hideThumbnail(); hover();
    h.notify(); h.flushTimers();
    h.reply(3, []);
    await h.settle();
    h.imageReads[2].resolve({ ok: true, imageRevision: 2, dataUrl: 'DELETED' });
    await h.settle();
    assert.equal(h.dom.thumbnailOverlay.hidden, true);
    assert.equal(h.state.thumbnailTabId, null);
    assert.equal(h.dom.thumbnailImage.src, undefined);
    console.log('PASS: manager2 loads pixels on hover, refreshes changed pixels, and ignores a deleted snapshot');
  }

  {
    const h = createHarness('manager2');
    const photos = ['a', 'b', 'c'].map(id => thumb(id));
    h.state.tabs = photos.map((photo, index) => ({ id: index + 1, title: photo.id, url: photo.url, cookieStoreId: 'firefox-default' }));
    h.state.tabIndex = h.context.VTM_THUMBNAIL_TABS.indexTabs(h.state.tabs);
    const pending = h.load();
    h.reply(0, photos);
    await pending;
    const hover = index => h.showThumbnail({ clientX: 10, clientY: 10 }, h.state.tabs[index]);
    hover(0); hover(1); hover(2);
    assert.deepEqual(h.imageReads.map(read => read.id), ['a']);
    h.imageReads[0].resolve({ ok: true, imageRevision: 1, dataUrl: 'STALE' });
    await h.settle();
    assert.deepEqual(h.imageReads.map(read => read.id), ['a', 'c']);
    assert.equal(h.dom.thumbnailImage.src, undefined);
    h.imageReads[1].resolve({ ok: true, imageRevision: 99, dataUrl: 'DIFFERENT_REVISION' });
    await h.settle();
    assert.equal(h.dom.thumbnailOverlay.hidden, true);
    h.hideThumbnail(); hover(2);
    h.imageReads[2].reject(new Error('Read failed'));
    await h.settle();
    assert.equal(h.errors.length, 1);
    h.hideThumbnail(); hover(2);
    h.imageReads[3].resolve({ ok: true, imageRevision: 1, dataUrl: 'C' });
    await h.settle();
    assert.equal(h.dom.thumbnailImage.src, 'C');
    h.hideThumbnail();
    assert.equal(h.dom.thumbnailImage.src, undefined);
    hover(2);
    h.context.browser.tabs.onUpdated.emit(3, { url: 'https://other.example/' }, h.state.tabs[2]);
    h.imageReads[4].resolve({ ok: true, imageRevision: 1, dataUrl: 'PREVIOUS_PAGE' });
    await h.settle();
    assert.equal(h.dom.thumbnailImage.src, undefined, 'Navigation invalidates the old image before the tab list refresh');
    console.log('PASS: rapid hover reads only the last waiting row, drops stale replies after navigation and retries on re-entry');
  }

  {
    const h = createHarness('manager2');
    const first = { ...thumb('hover', 2), sourceTabId: 7 };
    const second = { ...first, id: 'manual', manualSnapshot: true, timestamp: 1 };
    const tab = { id: 7, url: first.url, title: 'Hover', cookieStoreId: first.cookieStoreId };
    h.state.tabs = [tab];
    h.state.tabIndex = h.context.VTM_THUMBNAIL_TABS.indexTabs([tab]);
    h.state.modifierOnly = true;
    const pending = h.load();
    h.reply(0, [first, second]);
    await pending;
    h.showThumbnail({ clientX: 10, clientY: 10, getModifierState: () => false }, tab);
    assert.equal(h.imageReads.length, 0);
    h.handleKeyDown({ key: 'Shift' });
    assert.deepEqual(h.imageReads.map(read => read.id), [first.id]);
    h.imageReads[0].resolve({ ok: true, imageRevision: 1, dataUrl: 'FIRST' });
    await h.settle();
    assert.equal(h.dom.thumbnailPosition.textContent, '1/2');
    assert.equal(h.dom.thumbnailPosition.hidden, false);
    h.handleKeyDown({ key: 'Control' });
    h.handleKeyDown({ key: 'l', ctrlKey: true });
    h.handleKeyUp({ key: 'Control' });
    assert.equal(h.imageReads.length, 1, 'Ctrl+L does not trigger the preview shortcut');
    h.handleKeyDown({ key: 'Control' });
    h.handleKeyDown({ key: 'Control', repeat: true });
    h.handleKeyUp({ key: 'Control' });
    assert.deepEqual(h.imageReads.map(read => read.id), [first.id, second.id]);
    assert.equal(h.dom.thumbnailPosition.textContent, '2/2');
    h.handleKeyUp({ key: 'Shift' });
    h.imageReads[1].resolve({ ok: true, imageRevision: 1, dataUrl: 'RELEASED' });
    await h.settle();
    assert.equal(h.dom.thumbnailImage.src, undefined);

    h.state.cycleModifier = 'Shift';
    h.handleKeyDown({ key: 'Shift' });
    h.imageReads[2].resolve({ ok: true, imageRevision: 1, dataUrl: 'SECOND' });
    await h.settle();
    assert.equal(h.dom.thumbnailImage.src, 'SECOND');
    h.handleKeyUp({ key: 'Shift' });
    assert.equal(h.dom.thumbnailOverlay.hidden, true);
    h.handleKeyDown({ key: 'Shift' });
    assert.equal(h.imageReads[3].id, first.id);
    h.imageReads[3].resolve({ ok: true, imageRevision: 1, dataUrl: 'WRAPPED' });
    await h.settle();
    assert.equal(h.dom.thumbnailPosition.textContent, '1/2');
    console.log('PASS: modifier-gated hover, isolated modifier cycling, same-key cycling, and stale response after key release');
  }

  {
    const h = createHarness('manager2');
    const fragment = h.context.document.getElementById('row-fixture');
    h.dom.rowTemplate.content = { cloneNode: () => fragment };
    const tab = { id: 16, url: 'https://example.test/path?q=a%20b#section', title: 'Document', audible: true };
    h.state.tabs = [tab];
    h.createRow(tab, 0);
    for (const selector of ['.selection-zone', '.tab-main', '.tab-title', '.tab-url', '.sound-toggle', '.more-action', '.close-action']) {
      assert.equal(fragment.querySelector(selector).title, undefined, selector);
    }
    assert.equal(fragment.querySelector('.sound-toggle')['aria-label'], 'manager2.muteTitle: Document');
    assert.equal(fragment.querySelector('.tab-main')['aria-label'], 'manager2.switchTitle: Document');
    const row = fragment.querySelector('.tab-row');
    row.emit('mouseenter');
    assert.equal(h.dom.tabUrlStatus.textContent, tab.url);
    assert.equal(h.dom.tabUrlStatus.hidden, false);
    // A row without an image still shows its URL when pointing at a control.
    row.emit('mousemove', { target: fragment.querySelector('.close-action'), clientX: 10, clientY: 20 });
    assert.equal(h.dom.thumbnailOverlay.hidden, true);
    assert.equal(h.dom.tabUrlStatus.hidden, false);
    row.emit('mouseleave');
    assert.equal(h.dom.tabUrlStatus.hidden, true);
    row.emit('mouseenter');
    h.dom.scrollContainer.emit('scroll');
    assert.equal(h.dom.tabUrlStatus.textContent, '');
    row.emit('mouseenter');
    h.context.browser.tabs.onUpdated.emit(tab.id, { url: 'https://example.test/new' }, tab);
    assert.equal(h.dom.tabUrlStatus.hidden, true);
    console.log('PASS: row controls use accessible labels and hover shows a bottom status independently of thumbnails');
  }

  {
    const h = createHarness('manager2');
    h.state.collapsed.pinned = true;
    h.updateSection('pinned', 2);
    assert.equal(h.dom.pinnedHeader['aria-expanded'], 'false');
    h.state.search = 'found';
    h.updateSection('pinned', 1);
    assert.equal(h.dom.pinnedHeader['aria-expanded'], 'true');
    h.state.search = '';
    h.updateSection('pinned', 2);
    assert.equal(h.dom.pinnedHeader['aria-expanded'], 'false');
    h.state.tabs = [
      { id: 1, active: true, discarded: false },
      { id: 2, active: false, discarded: true },
      { id: 3, active: false, discarded: false }
    ];
    h.state.contextIds = [2];
    h.updateContextMenuLabels();
    assert.equal(h.dom.menuUnload.hidden, true);
    h.state.contextIds = [1, 2];
    h.updateContextMenuLabels();
    assert.equal(h.dom.menuUnload.hidden, false);
    const discarded = [];
    h.context.browser.tabs.discard = async ids => discarded.push(...ids);
    await h.unloadTabs([1, 2, 3]);
    assert.deepEqual(discarded, [3]);
    assert.deepEqual(h.notices, ['manager2.activeUnloadSkipped']);
    console.log('PASS: pinned matches expand while filtering and unload remains visible for loaded tabs');
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
