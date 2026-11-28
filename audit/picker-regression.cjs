"use strict";

// Run with: node --test audit/picker-regression.cjs
// These tests exercise the actual picker scripts with a small DOM/API model.
// They do not emulate Firefox's event isolation or screenshot permission checks.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.id = "";
    this.style = { cssText: "" };
    this.children = [];
    this.classList = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.attributes = new Map();
  }
  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      this.children.push(child);
    }
  }
  appendChild(child) { this.append(child); return child; }
  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      this.parentElement = null;
    }
  }
  contains(element) { return element === this || this.children.some(child => child.contains(element)); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  getBoundingClientRect() { return { left: 10, top: 20, bottom: 100, width: 120, height: 80 }; }
  focus() {}
  setPointerCapture() {}
  hasPointerCapture() { return false; }
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function microtasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

let nextDocumentNumber = 0;

function harness(replies = {}, { randomUUIDAvailable = true, clock = Date } = {}) {
  const documentNumber = ++nextDocumentNumber;
  const root = new Element("html");
  const head = new Element("head");
  const body = new Element("body");
  const target = new Element("div");
  target.id = "chosen";
  root.append(head, body);
  body.append(target);
  const walk = node => [node, ...node.children.flatMap(walk)];
  const document = new Element("document");
  Object.assign(document, {
    documentElement: root, head, body, title: "Example page", visibilityState: "visible",
    createElement: tag => new Element(tag),
    createElementNS: (_namespace, tag) => new Element(tag),
    getElementById: id => walk(root).find(element => element.id === id) || null,
    querySelector: selector => selector === "#chosen" ? target : null,
    querySelectorAll: selector => selector === "#chosen" ? [target] : []
  });
  const messages = [];
  const timers = new Map();
  const intervals = new Map();
  const frames = [];
  const messageListeners = [];
  let tokenGenerations = 0;
  let timerId = 0;
  const window = {
    location: { protocol: "https:", hostname: "example.test", href: "https://example.test/page", pathname: "/page" },
    scrollX: 15, scrollY: 30, innerWidth: 800, innerHeight: 600, devicePixelRatio: 2,
    addEventListener() {}
  };
  const crypto = {
    getRandomValues(bytes) {
      tokenGenerations++;
      bytes.fill(documentNumber);
      return bytes;
    }
  };
  if (randomUUIDAvailable) {
    crypto.randomUUID = () => {
      tokenGenerations++;
      return `00000000-0000-4000-8000-${documentNumber.toString(16).padStart(12, "0")}`;
    };
  }
  const context = vm.createContext({
    window, document, crypto, Date: clock, performance: { now: () => clock.now() }, CSS: { escape: value => value }, console,
    browser: { storage: { onChanged: { addListener() {} } }, runtime: {
      onMessage: { addListener(listener) { messageListeners.push(listener); } },
      sendMessage(message) {
      messages.push(message);
      return replies[message.type]
        ? replies[message.type](message)
        : Promise.resolve({ ok: true, settings: {} });
    } } },
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(callback) { intervals.set(++timerId, callback); return timerId; },
    clearInterval(id) { intervals.delete(id); },
    requestAnimationFrame(callback) { frames.push(callback); }
  });
  return {
    document, window, target, messages,
    documentToken: () => context.__VTM_CAPTURE_DOCUMENT_TOKEN,
    tokenGenerations: () => tokenGenerations,
    count: type => messages.filter(message => message.type === type).length,
    intervalCount: () => intervals.size,
    async tick() { for (const callback of intervals.values()) callback(); await microtasks(); },
    element: id => document.getElementById(id),
    async load(mode) {
      const filename = path.join(__dirname, "..", "src", "content",
        { element: "content-picker.js", area: "content-area-picker.js", auto: "content-autocapture.js" }[mode]);
      await vm.runInContext(fs.readFileSync(filename, "utf8"), context, { filename });
    },
    captureNow(source = "manual") {
      return new Promise(resolve => {
        messageListeners[0]({ type: "CAPTURE_NOW", source }, {}, resolve);
      });
    },
    async dispatch(element, type, properties = {}) {
      const event = {
        isTrusted: true, target: element, button: 0, pointerId: 1, clientX: 10, clientY: 20,
        preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...properties
      };
      await Promise.all([...(element.listeners.get(type) || [])].map(listener => listener(event)));
    },
    hasTimer: delay => [...timers.values()].some(timer => timer.delay === delay),
    async timers(delay) {
      for (const [id, timer] of [...timers]) {
        if (timer.delay !== delay) continue;
        timers.delete(id);
        timer.callback();
      }
      await microtasks();
    },
    async frames() {
      while (frames.length) frames.shift()();
      await microtasks();
    }
  };
}

test("element picker rejects synthetic selection, hover, Escape and cancel", async () => {
  const h = harness();
  await h.load("element");
  const overlay = h.element("__vtm_overlay__");
  const originalStyle = overlay.style.cssText;
  for (const isTrusted of [false, undefined, null]) {
    await h.dispatch(h.document, "click", { target: h.target, isTrusted });
  }
  await h.dispatch(h.document, "mousemove", { target: h.target, isTrusted: false });
  await h.dispatch(h.document, "keydown", { key: "Escape", isTrusted: false });
  await h.dispatch(h.element("__vtm_cancel__"), "click", { isTrusted: false });
  assert.equal(h.count("SELECTOR_PICKED"), 0);
  assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
  assert.equal(overlay.style.cssText, originalStyle);
  assert.equal(h.window.__VTM_PICKER_ACTIVE, true);
});

test("trusted element selection saves exactly one selector and screenshot", async () => {
  const h = harness();
  await h.load("element");
  const pending = h.dispatch(h.document, "click", { target: h.target });
  await microtasks();
  assert.equal(h.count("SELECTOR_PICKED"), 1);
  assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
  await h.timers(400);
  await pending;
  const capture = h.messages.find(message => message.type === "CAPTURE_AND_SAVE");
  assert.equal(capture.source, "manual-element");
  assert.equal(capture.selector, "#chosen");
  assert.equal(capture.documentToken, h.documentToken());
  assert.equal(typeof capture.documentToken, "string");
  assert.equal(capture.documentRect.x, 25);
  assert.equal(capture.documentRect.y, 50);
  assert.equal(h.count("CAPTURE_AND_SAVE"), 1);
  assert.equal(h.window.__VTM_PICKER_ACTIVE, false);
});

test("repeated trusted element clicks cannot queue parallel operations", async () => {
  const save = deferred();
  const h = harness({ SELECTOR_PICKED: () => save.promise });
  await h.load("element");
  const first = h.dispatch(h.document, "click", { target: h.target });
  await h.dispatch(h.document, "click", { target: h.target });
  await h.dispatch(h.document, "click", { target: h.target });
  assert.equal(h.count("SELECTOR_PICKED"), 1);
  save.resolve({ ok: true });
  await microtasks();
  await h.timers(400);
  await first;
  assert.equal(h.count("CAPTURE_AND_SAVE"), 1);
});

test("cancel while selector IPC is pending prevents the later screenshot", async () => {
  const save = deferred();
  const h = harness({ SELECTOR_PICKED: () => save.promise });
  await h.load("element");
  const pending = h.dispatch(h.document, "click", { target: h.target });
  await h.dispatch(h.element("__vtm_cancel__"), "click");
  save.resolve({ ok: true });
  await pending;
  assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
  assert.equal(h.hasTimer(400), false);
  assert.equal(h.window.__VTM_PICKER_ACTIVE, false);
});

test("trusted Escape during the element capture delay cancels the screenshot", async () => {
  const h = harness();
  await h.load("element");
  const pending = h.dispatch(h.document, "click", { target: h.target });
  await microtasks();
  await h.dispatch(h.document, "keydown", { key: "Escape" });
  await h.timers(400);
  await pending;
  assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
});

test("area picker rejects synthetic pointer selection, Escape and cancel", async () => {
  const h = harness();
  await h.load("area");
  const overlay = h.element("__vtm_area_picker__");
  const cancel = overlay.children[2].children[1];
  await h.dispatch(overlay, "pointerdown", { isTrusted: false });
  await h.dispatch(overlay, "pointerup", { isTrusted: false, clientX: 200, clientY: 150 });
  await h.dispatch(h.document, "keydown", { key: "Escape", isTrusted: false });
  await h.dispatch(cancel, "click", { isTrusted: false });
  await h.frames();
  await h.timers(80);
  assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
  assert.equal(h.window.__VTM_AREA_PICKER_ACTIVE, true);
  assert.equal(overlay.children[0].style.left, undefined);
});

test("trusted area drag ignores injected events and captures the selected rectangle once", async () => {
  const h = harness();
  await h.load("area");
  const overlay = h.element("__vtm_area_picker__");
  await h.dispatch(overlay, "pointerdown", { clientX: 10, clientY: 20 });
  await h.dispatch(overlay, "pointermove", { isTrusted: false, clientX: 750, clientY: 550 });
  assert.equal(overlay.children[0].style.width, "0px");
  await h.dispatch(overlay, "pointercancel", { isTrusted: false });
  await h.dispatch(overlay, "pointerup", { isTrusted: false, clientX: 750, clientY: 550 });
  assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
  const pending = h.dispatch(overlay, "pointerup", { clientX: 130, clientY: 100 });
  await h.dispatch(overlay, "pointerup", { clientX: 300, clientY: 300 });
  await h.frames();
  await h.timers(80);
  await pending;
  const capture = h.messages.find(message => message.type === "CAPTURE_AND_SAVE");
  assert.deepEqual(JSON.parse(JSON.stringify(capture.documentRect)), {
    x: 25, y: 50, width: 120, height: 80, dpr: 2
  });
  assert.equal(capture.source, "manual-area");
  assert.equal(capture.documentToken, h.documentToken());
  assert.equal(typeof capture.documentToken, "string");
  assert.equal(h.count("CAPTURE_AND_SAVE"), 1);
  assert.equal(h.window.__VTM_AREA_PICKER_ACTIVE, false);
});

for (const stage of ["animation frames", "capture delay"]) {
  test(`Escape during area ${stage} prevents a delayed screenshot`, async () => {
    const h = harness();
    await h.load("area");
    const overlay = h.element("__vtm_area_picker__");
    await h.dispatch(overlay, "pointerdown");
    const pending = h.dispatch(overlay, "pointerup", { clientX: 130, clientY: 100 });
    if (stage === "capture delay") await h.frames();
    await h.dispatch(h.document, "keydown", { key: "Escape" });
    await h.frames();
    await h.timers(80);
    await pending;
    assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
    assert.equal(h.window.__VTM_AREA_PICKER_ACTIVE, false);
  });
}

for (const [from, to] of [["element", "area"], ["area", "element"]]) {
  test(`switching from ${from} to ${to} cancels the old pending capture`, async () => {
    const h = harness();
    await h.load(from);
    let pending;
    if (from === "element") {
      pending = h.dispatch(h.document, "click", { target: h.target });
      await microtasks();
    } else {
      const overlay = h.element("__vtm_area_picker__");
      await h.dispatch(overlay, "pointerdown");
      pending = h.dispatch(overlay, "pointerup", { clientX: 130, clientY: 100 });
      await h.frames();
    }
    await h.load(to);
    await h.timers(from === "element" ? 400 : 80);
    await pending;
    assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
    assert.equal(h.window.__VTM_PICKER_ACTIVE, to === "element");
    assert.equal(h.window.__VTM_AREA_PICKER_ACTIVE, to === "area");
    assert.ok(h.element(to === "element" ? "__vtm_overlay__" : "__vtm_area_picker__"));
  });
}

test("a cancelled in-flight capture cannot display a stale completion notification", async () => {
  const capture = deferred();
  const h = harness({ CAPTURE_AND_SAVE: () => capture.promise });
  await h.load("element");
  const pending = h.dispatch(h.document, "click", { target: h.target });
  await microtasks();
  await h.timers(400);
  assert.equal(h.count("CAPTURE_AND_SAVE"), 1);
  await h.load("area");
  capture.resolve({ ok: true });
  await pending;
  assert.equal(h.element("__vtm_notification__"), null);
  assert.equal(h.window.__VTM_AREA_PICKER_ACTIVE, true);
});

test("all three capture scripts share one token in a document, and reloads get a new token", async () => {
  const h = harness();
  await h.load("auto");
  const originalToken = h.documentToken();
  assert.equal(typeof originalToken, "string");
  await h.load("element");
  await h.load("area");
  await h.load("element");
  assert.equal(h.documentToken(), originalToken);
  assert.equal(h.tokenGenerations(), 1);

  const reloaded = harness();
  await reloaded.load("auto");
  assert.notEqual(reloaded.documentToken(), originalToken);
});

test("autocapture sends its originating document token in the capture request", async () => {
  const h = harness({
    GET_SELECTOR: async () => ({ ok: true, selector: "#chosen" }),
    CHECK_RULES: async () => ({ ok: true, ruleMatched: false, hasRules: false })
  });
  await h.load("auto");
  const result = await h.captureNow();
  assert.equal(result.ok, true);
  const capture = h.messages.find(message => message.type === "CAPTURE_AND_SAVE");
  assert.equal(capture.documentToken, h.documentToken());
  assert.equal(typeof capture.documentToken, "string");
});

test("autocapture honors the persisted freshness deadline and refreshes unchanged URLs and rectangles on its timer", async () => {
  let time = 10_000;
  let alreadyFresh = true;
  const h = harness({
    GET_SETTINGS: async () => ({ ok: true, settings: { autoCaptureEnabled: true } }),
    GET_SELECTOR: async () => ({ ok: true, selector: "#chosen" }),
    CHECK_RULES: async () => ({ ok: true, ruleMatched: true, hasRules: true }),
    CAPTURE_AND_SAVE: async () => alreadyFresh
      ? { ok: true, skipped: true, reason: "fresh", refreshAfterMs: 1000 }
      : { ok: true, refreshAfterMs: 300000 }
  }, { clock: { now: () => time } });
  await h.load("auto");
  await h.load("auto");
  assert.equal(h.intervalCount(), 1, "reinjection must not start a second refresh loop");
  assert.equal((await h.captureNow("auto")).reason, "fresh");
  time += 999;
  await h.tick();
  assert.equal(h.count("CHECK_RULES"), 1);
  alreadyFresh = false;
  time++;
  await h.tick();
  assert.equal(h.count("CAPTURE_AND_SAVE"), 2);
  time += 299999;
  await h.tick();
  assert.equal(h.count("GET_SELECTOR"), 2);
  time++;
  await h.tick();
  assert.equal(h.count("CAPTURE_AND_SAVE"), 3);
  assert.equal(h.count("HAS_THUMBNAIL"), 0);
  assert.equal(h.count("GET_THUMBNAIL"), 0);
});

test("manual capture forwards storage quota errors to the popup", async () => {
  const h = harness({
    GET_SELECTOR: async () => ({ ok: true, selector: "#chosen" }),
    CHECK_RULES: async () => ({ ok: true, ruleMatched: false, hasRules: false }),
    CAPTURE_AND_SAVE: async () => ({ ok: false, code: "THUMBNAIL_QUOTA", error: "Storage limit reached" })
  });
  await h.load("auto");
  const result = await h.captureNow();
  assert.equal(result.ok, false);
  assert.equal(result.code, "THUMBNAIL_QUOTA");
});

test("a full archive pauses automatic screenshots for a minute and allows a manual retry immediately", async () => {
  let time = 1000;
  let full = true;
  const h = harness({
    GET_SETTINGS: async () => ({ ok: true, settings: { autoCaptureEnabled: true } }),
    GET_SELECTOR: async () => ({ ok: true, selector: "#chosen" }),
    CHECK_RULES: async () => ({ ok: true, ruleMatched: false, hasRules: false }),
    CAPTURE_AND_SAVE: async () => full ? { ok: false, code: "THUMBNAIL_QUOTA" } : { ok: true }
  }, { clock: { now: () => time } });
  await h.load("auto");
  assert.equal((await h.captureNow("auto")).code, "THUMBNAIL_QUOTA");
  time += 59_999;
  assert.equal((await h.captureNow("auto")).reason, "storage-full");
  assert.equal(h.count("CHECK_RULES"), 1);
  time++;
  assert.equal((await h.captureNow("auto")).code, "THUMBNAIL_QUOTA");
  full = false;
  assert.equal((await h.captureNow("manual")).ok, true);
  assert.equal(h.count("CAPTURE_AND_SAVE"), 3);
});

test("an unavailable selector prevents fallback to a full-page capture even when the rule matches", async () => {
  const h = harness({
    CHECK_RULES: async () => ({ ok: true, ruleMatched: true, hasRules: true }),
    GET_SELECTOR: async () => ({ ok: false, error: "Selector unavailable" })
  });
  await h.load("auto");
  assert.equal((await h.captureNow()).error, "Selector unavailable");
  assert.equal(h.count("CAPTURE_AND_SAVE"), 0);
});

test("HTTP-compatible token generation uses secure random bytes when randomUUID is unavailable", async () => {
  const h = harness({}, { randomUUIDAvailable: false });
  h.window.location.protocol = "http:";
  h.window.location.href = "http://example.test/page";
  await h.load("auto");
  const token = h.documentToken();
  assert.match(token, /^[0-9a-f]{32}$/);
  await h.load("element");
  await h.load("area");
  assert.equal(h.documentToken(), token);
  assert.equal(h.tokenGenerations(), 1);

  const overlay = h.element("__vtm_area_picker__");
  await h.dispatch(overlay, "pointerdown");
  const pending = h.dispatch(overlay, "pointerup", { clientX: 130, clientY: 100 });
  await h.frames();
  await h.timers(80);
  await pending;
  assert.equal(h.messages.find(message => message.type === "CAPTURE_AND_SAVE").documentToken, token);
});
