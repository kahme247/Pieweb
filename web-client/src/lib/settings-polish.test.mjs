// Regression guards for Settings chrome: booleans are real switches,
// nav icons are inline SVGs, modified
// rows do not shift text, Terminal uses SVG header icons and anchors its
// jump button. Source-level guards (no Svelte harness in this repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const settings = readFileSync(new URL('../components/Settings.svelte', import.meta.url), 'utf8');
const schema = readFileSync(new URL('./settings-schema.js', import.meta.url), 'utf8');
const terminal = readFileSync(new URL('../components/Terminal.svelte', import.meta.url), 'utf8');

test('Settings booleans render a switch, not a native checkbox', () => {
  assert.ok(settings.includes('<span class="track"'), 'switch track element present');
  assert.ok(settings.includes('.switch input:checked + .track'), 'checked state styles the track');
  assert.ok(settings.includes('.switch input:focus-visible + .track'), 'keyboard focus ring on the switch');
  assert.ok(!settings.includes("input[type='checkbox']"), 'no bare-checkbox sizing rule left');
});

test('Settings nav icons are inline SVGs, not text glyphs', () => {
  assert.ok(settings.includes('GROUP_ICONS'), 'icon map keyed by group id');
  assert.ok(settings.includes('<svg class="nav-ico"'), 'nav renders an SVG icon');
  assert.ok(!settings.includes('g.icon'), 'no glyph rendered from the schema');
  for (const glyph of ['⚙', '◐', '▤', '☰', '✎', '♪', '✦', '🔧', '▦']) {
    assert.ok(!schema.includes(glyph), `settings-schema must not carry the ${glyph} glyph`);
  }
  assert.ok(settings.includes('nav-label'), 'nav labels truncate instead of wrapping');
});

test('Settings modified rows do not shift text; no duplicated enum label line', () => {
  assert.ok(settings.includes('.row.modified { box-shadow: inset 2px 0 0 var(--accent); }'), 'modified marker is an inset shadow');
  assert.ok(!settings.includes('border-left: 2px solid var(--accent)'), 'no border-left marker left');
  assert.ok(!settings.includes('enumLabels[values[s.key]]'), 'selected option label is not duplicated under the row');
});

test('Terminal header uses SVG icons and anchors the jump button', () => {
  assert.ok(!terminal.includes('⌘'), 'no text-glyph terminal icon');
  assert.ok(!terminal.includes('📁'), 'no emoji folder icon');
  assert.ok(terminal.includes('<svg width="16" height="16" viewBox="0 0 16 16"'), 'terminal SVG icon present');
  assert.ok(terminal.includes('.term-page { flex: 1; display: flex; flex-direction: column; overflow: hidden; background: var(--bg); position: relative;'), 'term page is positioned so the absolute jump button anchors to it');
});
