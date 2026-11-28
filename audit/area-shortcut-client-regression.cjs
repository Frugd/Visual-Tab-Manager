const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const { packageDir } = require("./background-harness.cjs");

const read = file => fs.readFileSync(path.join(packageDir, file), "utf8");
const shared = read("shared/area-shortcut.js");
const content = read("content/content-area-shortcut.js");

test("web-page assignments extend Firefox commands and use the same key codes in settings and pages", () => {
  const h = vm.createContext({});
  vm.runInContext(shared, h);
  const { fromEvent, isNative, combine } = h.VTM_AREA_SHORTCUT;
  for (const [event, expected, native] of [
    [{ code: "KeyY", ctrlKey: true, shiftKey: true }, "Ctrl+Shift+Y", true],
    [{ code: "Digit8", ctrlKey: true, altKey: true }, "Ctrl+Alt+8", true],
    [{ code: "F19" }, "F19", true],
    [{ code: "MediaTrackNext" }, "MediaNextTrack", true],
    [{ code: "KeyG" }, "G", false],
    [{ code: "BracketLeft" }, "BracketLeft", false],
    [{ code: "F20" }, "F20", false],
    [{ code: "KeyF", shiftKey: true }, "Shift+F", false],
    [{ code: "KeyY", ctrlKey: true, altKey: true, shiftKey: true }, "Ctrl+Alt+Shift+Y", false],
    [{ key: "Control", code: "ControlRight", ctrlKey: true }, "Ctrl", false]
  ]) {
    assert.equal(fromEvent(event, false), expected);
    assert.equal(isNative(expected), native, expected);
  }
  assert.equal(combine("Ctrl", ["Shift"]), "Ctrl+Shift");
  assert.equal(fromEvent({ code: "KeyX", getModifierState: () => true }, false), null);
});

async function loadPage(initial = "G", isPrivate = false) {
  let listener;
  const events = new Map();
  const requests = [];
  const doc = { visibilityState: "visible", hasFocus: () => true };
  const window = {
    addEventListener: (name, fn) => events.set(name, fn),
    removeEventListener: (name, fn) => { if (events.get(name) === fn) events.delete(name); }
  };
  window.top = window;
  const key = "vtm_area_page_shortcut";
  const enabled = "vtm_area_page_shortcut_enabled";
  const h = vm.createContext({
    window, document: doc, navigator: { platform: "Win32" },
    location: { href: "https://site.test/page" },
    browser: {
      extension: { inIncognitoContext: isPrivate },
      runtime: { sendMessage: async message => requests.push(message) },
      storage: {
        local: { get: async () => ({ [key]: initial, [enabled]: true }) },
        onChanged: { addListener: fn => { listener = fn; } }
      }
    }
  });
  vm.runInContext(shared, h);
  vm.runInContext(content, h);
  await Promise.resolve();
  return {
    doc, events, requests,
    press(name, overrides = {}) {
      let consumed = false;
      events.get(name)?.({
        code: "KeyG", key: "g", isTrusted: true, composedPath: () => [],
        preventDefault() { consumed = true; }, stopPropagation() {}, ...overrides
      });
      return consumed;
    },
    revoke() { listener({ [enabled]: { newValue: false } }, "local"); }
  };
}

test("a plain key opens the picker only on a focused ordinary page outside text fields", async () => {
  const h = await loadPage();
  for (const event of [
    { code: "KeyH" }, { isTrusted: false }, { repeat: true },
    { composedPath: () => [{ matches: () => true }] },
    { composedPath: () => [{ isContentEditable: true }] }
  ]) assert.equal(h.press("keydown", event), false);
  assert.equal(h.requests.length, 0);
  assert.equal(h.press("keydown"), true);
  assert.deepEqual(structuredClone(h.requests), [{ type: "ACTIVATE_AREA_PAGE_SHORTCUT", url: "https://site.test/page" }]);
  h.doc.visibilityState = "hidden";
  assert.equal(h.press("keydown"), false);
  h.doc.visibilityState = "visible";
  h.revoke();
  assert.equal(h.press("keydown"), false);
  assert.equal(h.requests.length, 1);
  const privatePage = await loadPage("G", true);
  assert.equal(privatePage.events.has("keydown"), false);
});

test("a lone modifier activates on release and does not hijack a key chord", async () => {
  const h = await loadPage("Ctrl");
  const ctrl = { code: "ControlLeft", key: "Control", ctrlKey: true };
  assert.equal(h.press("keydown", ctrl), false);
  assert.equal(h.press("keydown", { code: "KeyA", key: "a", ctrlKey: true }), false);
  assert.equal(h.press("keyup", { ...ctrl, ctrlKey: false }), false);
  h.press("keydown", ctrl);
  assert.equal(h.press("keyup", { ...ctrl, ctrlKey: false }), true);
  assert.equal(h.requests.length, 1);
});
