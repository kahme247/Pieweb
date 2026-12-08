import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMoreMenuItems, MORE_MENU_IDS } from './sidebar-more.js';

// Navigation only: the appearance toggles moved to Settings with the
// sidebar Appearance block, so the menu needs no settings snapshot.
test('more menu lists the five navigation destinations, none disabled or placeholder', () => {
  const items = buildMoreMenuItems();
  assert.deepEqual(items.map((i) => i.id), MORE_MENU_IDS);
  assert.deepEqual(items.map((i) => i.id), ['settings', 'pi', 'extensions', 'packages', 'terminal']);
  assert.equal(items.length, 5);
  for (const it of items) {
    assert.equal(typeof it.label, 'string');
    assert.ok(it.label.length > 0);
    assert.equal(it.disabled, undefined);
    assert.equal(it.checked, undefined);
  }
});

test('more menu carries no appearance items', () => {
  const ids = buildMoreMenuItems().map((i) => i.id);
  for (const gone of ['toggle-theme', 'toggle-contrast', 'font-size', 'toggle-motion']) {
    assert.ok(!ids.includes(gone), gone);
  }
  assert.deepEqual(Object.keys(buildMoreMenuItems()[0]).sort(), ['id', 'label']);
});
