// Regression guards: page-card radii on the 8px panel token,
// sidebar collapse width transition (suppressed while resize-dragging),
// deck reflow FLIP math + reduce-motion gate, PiPanel About Escape with
// explicit focus return, and the small fixes (modal radius, chevron
// rotation, Packages switch knob on transform). Source pins where no
// component harness exists, behaviour tests for the pure FLIP helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { flipInvert, flipTransform, motionAllowed } from './flip.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const app = read('../App.svelte');
const sidebar = read('../components/Sidebar.svelte');
const piPanel = read('../components/PiPanel.svelte');
const packages = read('../components/Packages.svelte');
const theme = read('../theme.css');

test('page-card radii sit on the 8px panel token, not 10px', () => {
  const cards = [
    ['Extensions list', read('../components/Extensions.svelte'), /\.list \{[^}]*border-radius: 8px/],
    ['Home provider card', read('../components/Home.svelte'), /\.provider-card \{[^}]*border-radius: 8px/],
    ['PiPanel card', piPanel, /\.card \{[^}]*border-radius: 8px/],
    ['Settings card', read('../components/Settings.svelte'), /\.card \{[^}]*border-radius: 8px/],
    ['Settings notify card', read('../components/Settings.svelte'), /\.notify-card \{[^}]*border-radius: 8px/],
  ];
  for (const [name, src, re] of cards) assert.match(src, re, `${name} radius is 8px`);
});

test('sidebar collapse eases width at 120ms, resize drag does not lag', () => {
  assert.match(sidebar, /\.sidebar \{[^}]*transition: width 120ms ease/, 'width transition in the 120ms motion family');
  assert.match(sidebar, /\.sidebar\.resizing \{ transition: none; \}/, 'transition suppressed while dragging');
  assert.ok(sidebar.includes('class:resizing'), 'resizing class is bound');
  assert.ok(sidebar.includes('resizing = true') && sidebar.includes('resizing = false'), 'drag sets/clears resizing');
  assert.match(sidebar, /\.brand \{ height: 64px/, 'brand row is 64px');
});

test('flipInvert: identity and sub-pixel moves are no-ops', () => {
  const r = { left: 260, top: 0, width: 590, height: 900 };
  assert.equal(flipInvert(r, { ...r }), null);
  assert.equal(flipInvert(r, { ...r, left: 260.2 }), null);
  assert.equal(flipInvert(null, r), null);
  assert.equal(flipInvert(r, { ...r, width: 0 }), null);
});

test('flipInvert: 1→2 column reflow inverts position and size', () => {
  const prev = { left: 260, top: 0, width: 1180, height: 900 };
  const next = { left: 260, top: 0, width: 590, height: 900 };
  const inv = flipInvert(prev, next);
  assert.deepEqual(inv, { dx: 0, dy: 0, sx: 2, sy: 1 });
  assert.equal(flipTransform(inv), 'translate(0px, 0px) scale(2, 1)');
  const moved = flipInvert(prev, { left: 850, top: 450, width: 590, height: 450 });
  assert.deepEqual(moved, { dx: -590, dy: -450, sx: 2, sy: 2 });
});

test('motionAllowed: app setting and OS preference both veto FLIP', () => {
  assert.equal(motionAllowed({ reduceMotionSetting: false, osPrefersReduced: false }), true);
  assert.equal(motionAllowed({ reduceMotionSetting: true, osPrefersReduced: false }), false);
  assert.equal(motionAllowed({ reduceMotionSetting: false, osPrefersReduced: true }), false);
  assert.equal(motionAllowed({}), true);
});

test('deck FLIP is wired in App on the 120ms family and skips drag/reduce', () => {
  assert.ok(app.includes("from './lib/flip.js'"), 'App imports the FLIP helper');
  assert.ok(app.includes('flipInvert(prevPaneRects.get(key), rect)'), 'invert from stored rects');
  assert.ok(app.includes("el.style.transition = 'transform 120ms ease'"), 'play is 120ms ease');
  assert.ok(app.includes('dragIndex !== null'), 'no FLIP while a pane drag is live');
  assert.ok(app.includes("matchMedia('(prefers-reduced-motion: reduce)')"), 'OS gate read live');
  assert.match(app, /\.pi-dialog \{[^}]*border-radius: 11px/, 'Pi dialog uses the 11px modal radius');
});

test('PiPanel About: Escape closes and focus returns to the trigger', () => {
  assert.ok(piPanel.includes('aboutTrigger'), 'trigger element is captured');
  assert.ok(piPanel.includes('aboutTrigger?.focus()'), 'focus restored on close');
  assert.ok(piPanel.includes("e.key === 'Escape'"), 'Escape handler present');
  assert.match(piPanel, /\.modal \{[^}]*animation: motion-fade-in 120ms ease/, 'modal fades in the 120ms motion family');
});

test('chevrons rotate in-family, Packages knob slides on transform', () => {
  assert.match(theme, /\.disclosure-chevron \{[^}]*transition: transform 120ms ease/, 'chevron rotation eases');
  assert.ok(packages.includes('transition: transform 120ms ease'), 'Packages knob on transform');
  assert.ok(packages.includes('transform: translateX(14px)'), 'knob end position is a translateX');
  assert.ok(!packages.includes('transition: left'), 'no layout-property left animation remains');
});
