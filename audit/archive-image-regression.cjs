const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const manager = path.join(__dirname, '..', 'src', 'manager', 'manager.js');

function element() {
  const parts = new Map();
  const listeners = new Map();
  return {
    children: [], dataset: {}, style: { setProperty() {} },
    classList: { add() {}, remove() {} },
    querySelector(selector) {
      if (!parts.has(selector)) parts.set(selector, element());
      return parts.get(selector);
    },
    appendChild(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    hasAttribute(name) { return Object.hasOwn(this, name); },
    removeAttribute(name) { delete this[name]; },
    addEventListener(type, listener) { listeners.set(type, listener); },
    dispatch(type, event) { listeners.get(type)?.(event); }
  };
}

function harness() {
  const requests = [];
  const document = Object.assign(element(), {
    hidden: false, querySelectorAll: () => [], createDocumentFragment: element, createTextNode: text => text
  });
  document.querySelector('#thumbCardTemplate').content = { cloneNode: element };
  const observed = new Set();
  let onIntersection;
  const context = vm.createContext({
    document, URL, console, setTimeout() {}, clearTimeout() {},
    VTM_UI: { t: (_lang, key) => key },
    VTM_THUMBNAIL_TABS: { indexTabs: () => ({ find: () => null }) },
    IntersectionObserver: class {
      constructor(callback) { onIntersection = callback; }
      observe(card) { observed.add(card); }
      disconnect() { observed.clear(); }
    },
    browser: { runtime: {
      id: 'archive-test',
      sendMessage(message) {
        assert.equal(message.type, 'GET_THUMBNAIL_IMAGE');
        return new Promise((resolve, reject) => requests.push({ id: message.id, resolve, reject }));
      }
    } }
  });
  const source = fs.readFileSync(manager, 'utf8');
  assert.match(source, /\ninit\(\);\s*$/);
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, ''), context, { filename: manager });
  const ui = vm.runInContext('({ state, dom, renderPage, applyFilter, readQueuedCardImages, onThumbnailsChanged })', context);
  return {
    ...ui, requests, observed, document,
    draw(rows, query = '') {
      ui.state.allThumbnails = rows;
      ui.state.searchQuery = query;
      ui.applyFilter();
      ui.renderPage();
      return ui.dom.grid.children;
    },
    visibility(cards, visible) { onIntersection(cards.map(target => ({ target, isIntersecting: visible }))); }
  };
}

const record = (id, imageRevision = 1) => ({
  id: String(id), url: 'https://site.test/' + id, hostname: 'site.test', title: 'Page ' + id,
  timestamp: 1, hasImage: true, imageRevision, imageWidth: 200, imageHeight: 100
});
const pixels = (label, imageRevision = 1) => ({ ok: true, imageRevision, dataUrl: 'data:image/jpeg;base64,' + label });
const image = card => card.querySelector('.thumb-img');
const settle = () => new Promise(resolve => setImmediate(resolve));

test('compact thumbnails move actions below the preview and can be opened from keyboard focus', () => {
  const h = harness();
  h.state.tabIndex = { find: thumb => thumb.id === 'open' ? { id: 3 } : null };
  const records = [record('open'), record('closed')];
  const [regular] = h.draw(records);
  assert.equal(regular.querySelector('.thumb-actions').children.length, 0);

  h.state.hideCardInfoUntilHover = true;
  const [open, closed] = h.draw(records);
  for (const [card, primary] of [[open, '.thumb-open-btn'], [closed, '.closed-restore-btn']]) {
    const action = card.querySelector(primary);
    assert.equal(card.tabIndex, 0);
    assert.deepEqual(card.querySelector('.thumb-actions').children, [action, card.querySelector('.thumb-delete-btn')]);
    let activated = 0;
    action.click = () => { activated++; };
    card.dispatch('keydown', { target: action, key: 'Enter', preventDefault() {} });
    assert.equal(activated, 0, 'keyboard activation on an action must not run twice');
    card.dispatch('keydown', { target: card, key: 'Enter', preventDefault() {} });
    assert.equal(activated, 1);
  }
});

test('archive creates cards from metadata, reads visible images four at a time and drops departed cards', async () => {
  const h = harness();
  const cards = h.draw([...Array.from({ length: 7 }, (_, i) => record(i)), { ...record('empty'), hasImage: false }]);
  assert.equal(h.requests.length, 0);
  assert.equal(h.observed.size, 7);
  assert.equal(h.observed.has(cards[7]), false);
  assert.equal(image(cards[0]).width, 200);

  h.visibility(cards.slice(0, 6), true);
  assert.deepEqual(h.requests.map(r => r.id), ['0', '1', '2', '3']);
  h.visibility([cards[0], cards[4]], false);
  h.requests[0].resolve(pixels('left'));
  await settle();
  assert.equal(image(cards[0]).src, undefined);
  assert.deepEqual(h.requests.map(r => r.id), ['0', '1', '2', '3', '5']);
  h.requests[4].resolve({ ...pixels('shown'), favIconUrl: 'data:image/png;base64,ICON' });
  await settle();
  assert.equal(image(cards[5]).src, pixels('shown').dataUrl);
  assert.equal(cards[5].querySelector('.favicon').src, 'data:image/png;base64,ICON');
  h.visibility([cards[5]], false);
  assert.equal(image(cards[5]).src, undefined);
  assert.notEqual(cards[5].querySelector('.favicon').src, 'data:image/png;base64,ICON');
});

test('replacement, metadata-only changes, filtered and deleted rows never reuse stale pixels', async () => {
  const h = harness();
  const [first] = h.draw([record('a')]);
  h.visibility([first], true);
  const [edited] = h.draw([record('a', 2)]);
  h.visibility([edited], true);
  h.requests[0].resolve(pixels('obsolete'));
  await settle();
  assert.equal(image(first).src, undefined);
  assert.equal(image(edited).src, undefined);
  h.requests[1].resolve(pixels('edited', 2));
  await settle();
  assert.equal(image(edited).src, pixels('edited').dataUrl);
  const [touched] = h.draw([{ ...record('a', 2), timestamp: 35 }]);
  assert.equal(image(edited).src, undefined);
  assert.equal(image(touched).src, undefined);
  h.visibility([touched], true);
  assert.equal(h.requests.length, 2, 'unchanged visible image should survive a list refresh');
  assert.equal(image(touched).src, pixels('edited').dataUrl);
  assert.deepEqual(h.draw([record('a', 2)], 'unmatched'), []);
  assert.equal(image(touched).src, undefined);

  const [removed] = h.draw([record('a', 2)]);
  h.visibility([removed], true);
  assert.deepEqual(h.draw([]), []);
  h.requests[2].resolve(pixels('deleted', 2));
  await settle();
  assert.equal(image(removed).src, undefined);
  assert.equal(h.observed.size, 0);
});

test('hidden archives pause reads, and a failed or superseded visible read can retry on re-entry', async () => {
  const h = harness();
  h.document.hidden = true;
  const [card] = h.draw([record('one')]);
  h.visibility([card], true);
  assert.equal(h.requests.length, 0);
  h.document.hidden = false;
  h.readQueuedCardImages();
  h.onThumbnailsChanged({ type: 'THUMBNAILS_CHANGED' }, { id: 'archive-test' });
  h.requests[0].resolve(pixels('before-notification'));
  await settle();
  assert.equal(image(card).src, undefined);
  for (const fail of [
    req => req.resolve(pixels('wrong-revision', 2)),
    req => req.reject(new Error('storage offline')),
    req => req.resolve({ ok: true, dataUrl: null, imageRevision: null })
  ]) {
    h.visibility([card], false);
    h.visibility([card], true);
    fail(h.requests.at(-1));
    await settle();
    assert.equal(image(card).src, undefined);
    assert.equal(card.querySelector('.thumb-placeholder').style.display, 'flex');
  }
  h.visibility([card], false);
  h.visibility([card], true);
  h.requests.at(-1).resolve(pixels('retried'));
  await settle();
  assert.equal(image(card).src, pixels('retried').dataUrl);
});
