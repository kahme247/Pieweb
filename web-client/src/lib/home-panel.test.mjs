// Regression guard for the appearance move (Home setup panel → Settings):
// appearance lives in exactly ONE UI — Settings' "Style & Appearance"
// group, reached through the shared bridge. No Svelte component harness
// exists in this repo, so these tests read the component sources and pin
// the wiring: Home carries no appearance control or store write, its setup
// panel deep-links to the style group, and PaneDocument/Settings carry the
// requested group through.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const home = readFileSync(new URL('../components/Home.svelte', import.meta.url), 'utf8');
const paneDoc = readFileSync(new URL('../components/PaneDocument.svelte', import.meta.url), 'utf8');
const settingsPage = readFileSync(new URL('../components/Settings.svelte', import.meta.url), 'utf8');

test('Home has no appearance UI and no appearance store writes', () => {
  assert.ok(!home.includes('settings.update'), 'Home must not write the settings store');
  assert.ok(!home.includes('settings-store'), 'Home must not import the settings store');
  assert.ok(!home.includes('<select'), 'Home must not render a select (the four appearance selects are gone)');
  assert.ok(!home.includes('theme-toggle'), 'Home header theme toggle is gone');
  for (const key of ['settings.theme', 'settings.contrast', 'settings.fontSize', 'settings.chatWidth']) {
    assert.ok(!home.includes(key), `Home must not read ${key}`);
  }
});

test('Home setup panel links to Settings instead of configuring appearance', () => {
  assert.ok(home.includes('Set up pieweb'), 'setup toggle stays');
  assert.ok(home.includes("onSetup('style')"), 'panel deep-links to the Style & Appearance group');
  assert.ok(home.includes('onSetup()'), 'panel still offers full Settings');
  assert.ok(home.includes('lives in Settings'), 'panel says where appearance lives');
});

test('PaneDocument carries the requested Settings group; Settings honours it', () => {
  assert.ok(paneDoc.includes('let settingsGroup = $state(\'all\')'), 'PaneDocument owns the group state');
  assert.ok(paneDoc.includes("settingsGroup = group === 'style' ? 'style' : 'all'"), 'Home onSetup group arg maps to style/all');
  assert.ok(paneDoc.includes('initialGroup={settingsGroup}'), 'Settings receives the group');
  assert.ok(paneDoc.includes("if (v === 'settings') settingsGroup = 'all'"), 'deck open-view resets to full Settings');
  assert.ok(settingsPage.includes('initialGroup = \'all\''), 'Settings defaults to all groups');
  assert.ok(settingsPage.includes('$effect.pre(() => { selectedGroup = resolveSettingsGroup(initialGroup, SETTINGS_GROUPS); })'), 'Settings seeds the group from the prop before first paint');
  assert.ok(settingsPage.includes('selectedGroup = resolveSettingsGroup(selectedGroup, groups)'), 'Settings falls back when the loaded layout lacks the group');
});
