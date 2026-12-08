// Regression guards for the motion system: one timing family (120ms
// ease), mount fades for popovers/menus/expands/
// view swaps, Reduce motion that actually removes motion, and smooth
// scrolling gated on the settings that are supposed to control it.
// Source-level pins (no Svelte component harness exists in this repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const theme = readFileSync(new URL('../theme.css', import.meta.url), 'utf8');
const app = readFileSync(new URL('../App.svelte', import.meta.url), 'utf8');
const extensions = readFileSync(new URL('../components/Extensions.svelte', import.meta.url), 'utf8');
const transcript = readFileSync(new URL('../components/Transcript.svelte', import.meta.url), 'utf8');
const toolCard = readFileSync(new URL('../components/ToolCard.svelte', import.meta.url), 'utf8');
const activityGroup = readFileSync(new URL('../components/ActivityGroup.svelte', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../components/Settings.svelte', import.meta.url), 'utf8');

test('one motion family: mount fades use the 120ms ease token', () => {
  assert.ok(theme.includes('@keyframes motion-fade-in'), 'theme.css defines the shared fade');
  assert.ok(theme.includes('.pane-doc > * { animation: motion-fade-in 120ms ease; }'), 'view swaps fade on mount');
  for (const cls of ['.popover', '.sheet', '.expand', '.tool-body', '.card-body', '.nested-body']) {
    assert.ok(theme.includes(cls), `fade list covers ${cls}`);
  }
  const fadeUses = (theme.match(/animation: motion-fade-in 120ms ease;/g) || []).length;
  assert.ok(fadeUses >= 4, `fade is applied in ${fadeUses} places (menu, dialog, view, shells/bodies)`);
  assert.ok(!theme.includes('.15s'), 'no off-family .15s timing remains in theme.css');
  assert.ok(theme.includes('transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease, opacity 120ms ease;'),
    'buttons/links/controls share one 120ms hover family');
});

test('Reduce motion removes motion, not just slows it', () => {
  assert.ok(theme.includes("animation: none !important; transition: none !important; scroll-behavior: auto !important;"),
    'reduce-motion zeroes animation/transition and smooth scrolling');
  assert.ok(!theme.includes('animation-duration: 0ms'), 'no 0ms-duration dodge remains (an infinite spinner still spins at 0ms/cycle)');
  assert.ok(!theme.includes(':root:not('),
    'the OS prefers-reduced-motion rule is not gated on the app toggle (the store always writes false by default, so the gate ignored the OS)');
  assert.ok(theme.includes('@media (prefers-reduced-motion: reduce)'), 'OS preference is honoured');
});

test('spinners keep the 900ms linear token', () => {
  for (const [name, src] of [['ToolCard', toolCard], ['ActivityGroup', activityGroup], ['Transcript', transcript]]) {
    assert.ok(src.includes('animation: spin 900ms linear infinite'), `${name} spinner is still 900ms linear`);
  }
  assert.ok(settings.includes('transition: background 120ms ease'), 'Settings switch track is still 120ms ease');
  assert.ok(settings.includes('transition: transform 120ms ease'), 'Settings switch knob is still 120ms ease on transform');
});

test('Extensions switch is on the 120ms family and slides on transform, not left', () => {
  assert.ok(extensions.includes('transition: background-color 120ms ease'), 'track fades on background-color at 120ms');
  assert.ok(extensions.includes('transition: transform 120ms ease'), 'knob slides on transform at 120ms');
  assert.ok(extensions.includes('transform: translateX(14px)'), 'knob end position is a translateX');
  assert.ok(!extensions.includes('transition: left'), 'no layout-property left animation remains');
  assert.ok(!extensions.includes('.15s'), 'no 150ms timing remains in Extensions');
});

test('Transcript smooth scrolling is gated on the settings', () => {
  assert.ok(transcript.includes("import { settings } from '../lib/settings-store.svelte.js'"), 'Transcript reads the live settings store');
  assert.ok(transcript.includes('settings.smoothScrolling !== false'), 'Smooth scrolling off disables animated jumps');
  assert.ok(transcript.includes('settings.reduceMotion !== true'), 'Reduce motion on disables animated jumps');
  assert.ok(!transcript.includes("behavior: 'smooth'"), 'no hardcoded smooth scroll remains');
  assert.ok(transcript.includes("behavior: smoothScrollEnabled() ? 'smooth' : 'auto'"), 'turn/search jumps use the gate');
});

test('deck drag source fades instead of snapping to 55%', () => {
  assert.ok(app.includes('.pane.dragging { opacity: .55; }'), 'drag source still drops to 55%');
  assert.ok(app.includes('transition: opacity 120ms ease'), 'pane opacity eases on drag start/end');
});
