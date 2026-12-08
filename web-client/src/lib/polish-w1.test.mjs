// Regression guards for the sidebar / deck / Home / composer chrome:
// glyph stand-ins are SVG icons, nav rows sit at the 28px height, and
// the composer popovers use their fixed widths.
// Source-level pins (no Svelte component harness exists in this repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sidebar = readFileSync(new URL('../components/Sidebar.svelte', import.meta.url), 'utf8');
const app = readFileSync(new URL('../App.svelte', import.meta.url), 'utf8');
const home = readFileSync(new URL('../components/Home.svelte', import.meta.url), 'utf8');
const composer = readFileSync(new URL('../components/Composer.svelte', import.meta.url), 'utf8');

test('search dialog shows a hint with an empty query, not a blank list', () => {
  assert.ok(sidebar.includes('Type to search saved sessions.'), 'empty-query hint present');
  assert.ok(sidebar.includes("No sessions match."), 'typed-but-no-match state stays');
});

test('sidebar folder rows use an SVG folder, not the ▤ text glyph', () => {
  assert.ok(!sidebar.includes('▤'), 'Sidebar must not render the ▤ glyph');
  assert.ok(sidebar.includes('M22 19a2 2 0 0 1-2 2H4'), 'workspace rows carry the folder-outline SVG');
  assert.ok(sidebar.includes('.folder { flex: none; display: flex;'), 'folder icon is a flex box, not a font glyph');
});

test('sidebar shared rows sit at the 28px height', () => {
  assert.ok(sidebar.includes('.row { min-height: 28px;'), 'rows keep the 28px minimum');
  assert.ok(sidebar.includes('line-height: 1.2;'), 'row line-height is tightened so padding + text lands on 28px');
  assert.ok(sidebar.includes('line-height: 1;'), 'the icon slot has no tall line box (the π glyph used to stretch rows to 36px)');
});

test('deck uses SVG icons: mobile-bar mark, switcher folder, pane grip', () => {
  assert.ok(!app.includes('▤'), 'App must not render the ▤ glyph (mobile-bar switcher)');
  assert.ok(!app.includes('⠿'), 'App must not render the ⠿ glyph (pane-header grip)');
  assert.ok(app.includes('viewBox="0 0 48 48"'), 'mobile-bar mark is the diamond+π SVG, same as the brand');
  assert.ok(app.includes('M22 19a2 2 0 0 1-2 2H4'), 'mobile-bar switcher carries the folder-outline SVG');
  assert.ok(app.includes('viewBox="0 0 8 14"'), 'pane-header grip is a 6-dot SVG');
});

test('Home setup button uses a sliders SVG, not the ⚙ text glyph', () => {
  assert.ok(!home.includes('⚙'), 'Home must not render the ⚙ glyph');
  assert.ok(home.includes('Set up pieweb'), 'setup button stays');
  assert.ok(home.includes('viewBox="0 0 16 16"'), 'setup button carries the sliders SVG');
});

test('composer popovers use their fixed widths', () => {
  assert.ok(!composer.includes('⌕'), 'Composer must not render the ⌕ glyph (model-picker search)');
  assert.ok(composer.includes('popover model-picker'), 'model picker has its own popover class');
  // The 420px width / 460px height cap is kept and additionally capped
  // by the viewport so the picker scrolls instead of clipping in a
  // short pane (6-pane deck, ~418px pane height).
  assert.ok(composer.includes('.popover.model-picker { width: 420px; max-height: min(460px, calc(100vh - 190px)); }'), 'model picker is 420px / 460px cap');
  assert.ok(composer.includes('popover thinking'), 'thinking popover has its own class');
  assert.ok(composer.includes('.popover.thinking { width: 290px; padding: 6px; }'), 'thinking popover is 290px');
  assert.ok(composer.includes('.popover.wide { width: 380px; }'), 'session-tools popover stays 380px');
});
