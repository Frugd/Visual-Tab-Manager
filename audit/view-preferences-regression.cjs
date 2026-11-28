const assert = require('node:assert/strict');
const test = require('node:test');
const { createHarness } = require('./background-harness.cjs');

function uiRequest(harness, message) {
  return harness.context.handleMessage(message, {
    id: harness.browser.runtime.id,
    url: harness.browser.runtime.getURL('manager/manager.html')
  });
}

test('older preferences get safe VTM2 defaults and malformed values are normalized', async () => {
  const h = createHarness({
    settings: { hideCardInfoUntilHover: true, vtm2CollapsePinned: 'true', vtm2PreviewModifier: 'Enter' }
  });
  const { settings } = await uiRequest(h, { type: 'GET_SETTINGS' });
  assert.equal(settings.hideCardInfoUntilHover, true);
  assert.equal(settings.vtm2CollapsePinned, false);
  assert.equal(settings.vtm2PreviewModifierOnly, false);
  assert.equal(settings.vtm2PreviewModifier, 'Shift');
  assert.equal(settings.vtm2CycleModifier, 'Control');

  const change = await uiRequest(h, { type: 'SAVE_SETTING', key: 'vtm2CycleModifier', value: 'Delete' });
  assert.equal(change.settings.vtm2CycleModifier, 'Control');
  assert.equal(h.settings.vtm2CycleModifier, 'Control');
  const disable = await uiRequest(h, { type: 'SAVE_SETTING', key: 'vtm2CycleModifier', value: 'None' });
  assert.equal(disable.settings.vtm2CycleModifier, 'None');
  assert.equal(h.settings.vtm2CycleModifier, 'None');
});

test('closely spaced view preference changes survive startup normalization and concurrent storage writes', async () => {
  const h = createHarness();
  await Promise.all([
    h.context.ensureDefaultSettings(),
    uiRequest(h, { type: 'SAVE_SETTING', key: 'vtm2CollapsePinned', value: true }),
    uiRequest(h, { type: 'SAVE_SETTING', key: 'vtm2PreviewModifierOnly', value: true }),
    uiRequest(h, { type: 'SAVE_SETTING', key: 'vtm2PreviewModifier', value: 'Alt' }),
    uiRequest(h, { type: 'SAVE_SETTING', key: 'vtm2CycleModifier', value: 'Alt' }),
    uiRequest(h, { type: 'SAVE_SETTING', key: 'hideCardInfoUntilHover', value: true })
  ]);
  const reloaded = createHarness({ settings: h.settings });
  const { settings } = await uiRequest(reloaded, { type: 'GET_SETTINGS' });
  assert.equal(settings.vtm2CollapsePinned, true);
  assert.equal(settings.vtm2PreviewModifierOnly, true);
  assert.equal(settings.vtm2PreviewModifier, 'Alt');
  assert.equal(settings.vtm2CycleModifier, 'Alt');
  assert.equal(settings.hideCardInfoUntilHover, true);
});
