// TTL belongs to the background. Exercise the original manager's settings boundary
// with in-memory adapters; no browser, network, or user profile is accessed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const filename = path.join(__dirname, '..', 'src', 'manager', 'manager.js');
const source = fs.readFileSync(filename, 'utf8');
function originalFunction(name) {
  const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(source);
  assert.ok(match, `Original function ${name} exists`);
  const rest = source.slice(match.index);
  const next = /\n(?:async )?function \w+\(/.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

function createHarness() {
  const state = { closedTabTTL: 1800000 };
  const input = { value: '30', disabled: false };
  const messages = [];
  const toasts = [];
  let response = async () => ({ ok: true });
  const context = vm.createContext({
    state, dom: { closedTabTTL: input },
    CLOSED_TAB_TTL_MINUTES_LIMITS: { min: 0, max: 525600, fallback: 30 },
    t: key => key === 'common.errorPrefix' ? 'Error: ' : key,
    toast: (message, type) => toasts.push({ message, type }),
    syncSettingsInputs: () => { input.value = String(state.closedTabTTL / 60000); },
    browser: { runtime: { sendMessage: async message => {
      messages.push(JSON.parse(JSON.stringify(message)));
      return response();
    } } }
  });
  for (const name of ['normalizeInteger', 'normalizeClosedTabTTL', 'closedTabTTLToMinutes', 'minutesToClosedTabTTL', 'onClosedTabTTLChange']) {
    vm.runInContext(originalFunction(name), context, { filename });
  }
  return { state, input, messages, toasts, context,
    save: () => context.onClosedTabTTLChange(),
    respond: callback => { response = callback; }
  };
}

async function main() {
  {
    const calls = [];
    const timers = [];
    const context = vm.createContext({
      URLSearchParams, window: { location: { search: '', hash: '' } },
      state: {},
      loadViewSettings() {}, loadRuntimeSettings: async () => {}, applyTheme() {}, applyLocale() {},
      bindEvents() {}, startPopupLifecycleGuard() {},
      switchTab(view) { calls.push(view || 'manager'); },
      setInterval: (...args) => timers.push(args),
      browser: { runtime: { sendMessage: message => calls.push(message) } }
    });
    vm.runInContext(originalFunction('init'), context, { filename });
    vm.runInContext(originalFunction('applyManagerLocation'), context, { filename });
    await context.init();
    assert.deepEqual(calls, ['manager']);
    assert.equal(timers.length, 0, 'Opening the manager must not start page-owned TTL cleanup');
    assert.ok(!source.includes('closedTabFirstSeen') && !source.includes('cleanupClosedTabs'));
    console.log('PASS: opening the manager only loads thumbnails; background owns expiration');
  }

  for (const [input, expected] of [['5', 300000], ['0', 0], ['99999999', 525600 * 60000]]) {
    const h = createHarness();
    h.input.value = input;
    await h.save();
    assert.deepEqual(h.messages, [{ type: 'SAVE_SETTING', key: 'closedTabTTL', value: expected }]);
    assert.equal(h.state.closedTabTTL, expected);
    assert.equal(h.input.disabled, false);
    assert.equal(h.toasts[0].type, 'success');
  }
  console.log('PASS: TTL changes delegate milliseconds to background, including zero and upper limits');

  for (const failure of ['negative response', 'missing response', 'rejected message']) {
    const h = createHarness();
    h.input.value = '5';
    h.respond(async () => {
      if (failure === 'rejected message') throw new Error('Storage unavailable');
      if (failure === 'missing response') return undefined;
      return { ok: false, error: 'Storage unavailable' };
    });
    await h.save();
    assert.equal(h.state.closedTabTTL, 1800000);
    assert.equal(h.input.value, '30');
    assert.equal(h.input.disabled, false);
    assert.equal(h.toasts.length, 1);
    assert.equal(h.toasts[0].type, 'error');
    h.respond(async () => ({ ok: true }));
    h.input.value = '5';
    await h.save();
    assert.equal(h.state.closedTabTTL, 300000);
    console.log(`PASS: ${failure} is visible, restores the previous TTL, and permits retry`);
  }

  {
    const h = createHarness();
    let release;
    h.respond(() => new Promise(resolve => { release = resolve; }));
    h.input.value = '5';
    const pending = h.save();
    assert.equal(h.input.disabled, true);
    assert.equal(h.state.closedTabTTL, 1800000, 'Unconfirmed TTL is not applied optimistically');
    release({ ok: true, settings: { closedTabTTL: 600000 } });
    await pending;
    assert.equal(h.state.closedTabTTL, 600000);
    assert.equal(h.input.value, '10');
    assert.equal(h.input.disabled, false);
    console.log('PASS: pending settings are disabled and the background-normalized TTL is displayed');
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
