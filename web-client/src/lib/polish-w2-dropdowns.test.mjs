import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const composer = read('../components/Composer.svelte');
const sidebar = read('../components/Sidebar.svelte');
const app = read('../App.svelte');
const paneDoc = read('../components/PaneDocument.svelte');
const transcript = read('../components/Transcript.svelte');
const packages = read('../components/Packages.svelte');
const theme = read('../theme.css');

describe('composer popovers align to their trigger and fit the pane', () => {
  it('computes a clamped left offset per popover from its trigger', () => {
    assert.ok(composer.includes('clampPopoverLeft'), 'Composer uses the clamp helper');
    assert.ok(composer.includes('POPOVER_WIDTHS'), 'per-popover widths (420 model / 380 tools / 290 thinking)');
    assert.ok(composer.includes('popoverLeft != null'), 'popovers render with the computed left offset');
  });
  it('caps popover height by the viewport so short panes scroll instead of clip', () => {
    assert.ok(composer.includes('max-height: min(400px, calc(100vh - 190px))'), 'base popover cap is viewport-aware');
    assert.ok(composer.includes('max-height: min(460px, calc(100vh - 190px))'), 'model-picker cap is viewport-aware');
  });
  it('context inspector closes on backdrop click', () => {
    assert.ok(composer.includes('e.target === e.currentTarget) closePopover()'), 'backdrop click closes the context modal');
  });
  it('focuses the first control on open and cycles with arrows', () => {
    assert.ok(composer.includes("document.querySelector('.composer-wrap .popover"), 'focus moves into the popover on open');
    assert.ok(composer.includes('onPopoverKeydown'), 'arrow/Home/End navigation handler exists');
    assert.ok(composer.includes("addEventListener('pieweb-pane-blur'"), 'a click in another pane closes the popover');
  });
});

describe('sidebar + pane menus clamp into the viewport', () => {
  it('sidebar re-measures and clamps every menu kind, not just More', () => {
    assert.ok(sidebar.includes('clampMenuRect'), 'Sidebar uses the clamp helper');
    assert.ok(!sidebar.includes("menu?.kind === 'more' && !menu.positioned"), 'the More-only re-measure is gone');
    assert.ok(theme.includes('max-height: calc(100vh - 16px)'), 'shared .menu scrolls when taller than the viewport');
  });
  it('a sidebar menu closes any pane menu and vice versa (one open at a time)', () => {
    assert.ok(sidebar.includes("dispatchEvent(new CustomEvent('pieweb-sidebar-menu-opened'))"), 'sidebar broadcasts its menu opens');
    assert.ok(app.includes("addEventListener('pieweb-sidebar-menu-opened'"), 'deck closes the pane menu on it');
    assert.ok(app.includes("dispatchEvent(new CustomEvent('pieweb-close-menus'))"), 'pane menu opens close the sidebar menu');
    assert.ok(sidebar.includes("addEventListener('pieweb-close-menus'"), 'sidebar closes its menu on it');
  });
  it('pane menu right-aligns to its trigger and clamps', () => {
    assert.ok(app.includes('rect.right - 204'), 'pane menu starts right-aligned to the ⋯ trigger');
    assert.ok(app.includes('clampMenuRect'), 'pane menu re-measures and clamps');
  });
  it('a click inside a pane closes the deck menus and blurs other panes', () => {
    assert.ok(paneDoc.includes("postMessage({ type: 'pieweb-pane-pointerdown'"), 'pane reports clicks to the deck');
    assert.ok(app.includes("e.data.type === 'pieweb-pane-pointerdown'"), 'deck handles pane clicks');
    assert.ok(app.includes("postMessage({ type: 'pieweb-pane-blur' }"), 'deck tells the other panes to close their popovers');
  });
});

describe('transcript + packages menus: keyboard + focus', () => {
  it('transcript header menus navigate with arrows and restore focus on Escape', () => {
    assert.ok(transcript.includes('onMenuKeydown'), 'header menus have arrow/Home/End handling');
    assert.ok(transcript.includes("document.querySelector('.chat-header .menu"), 'first item is focused on open');
    assert.ok(transcript.includes('trigger?.focus?.()'), 'Escape returns focus to the trigger');
  });
  it('packages menu navigates, restores focus, and uses the shared menu shadow', () => {
    assert.ok(packages.includes('onMenuKeydown'), 'packages menu has arrow/Home/End handling');
    assert.ok(packages.includes('closeMenu(true)'), 'Escape / choosing an item restores focus to the trigger');
    assert.ok(packages.includes("if (e.key === 'Escape' && menuOpen)"), 'Escape is handled at window level (focus sits on the trigger, not in the menu)');
    assert.ok(packages.includes('box-shadow: 0 12px 32px rgba(0, 0, 0, .5)'), 'packages menu shadow is the shared menu shadow');
    assert.ok(packages.includes('background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 8px; padding: 4px; box-shadow: 0 12px 32px'), 'packages menu uses the elevated menu surface');
  });
});
