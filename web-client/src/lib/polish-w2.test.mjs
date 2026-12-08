import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(join(root, p), 'utf8');

const extensions = src('components/Extensions.svelte');
const packages = src('components/Packages.svelte');
const piPanel = src('components/PiPanel.svelte');
const terminal = src('components/Terminal.svelte');
const home = src('components/Home.svelte');
const app = src('App.svelte');
const toolCard = src('components/ToolCard.svelte');
const activity = src('components/ActivityGroup.svelte');
const changedFiles = src('components/ChangedFiles.svelte');
const diffView = src('components/DiffView.svelte');
const settings = src('components/Settings.svelte');
const transcript = src('components/Transcript.svelte');

test('Extensions BUILT-IN badge uses design tokens, no hard-coded purple', () => {
  assert.ok(!extensions.includes('#c9a6ff') && !extensions.includes('#5b4a8a'),
    'no hard-coded purple badge colours remain');
  assert.ok(extensions.includes('.badge.builtin { color: var(--link); border-color: var(--accent);'),
    'badge uses the link/accent tokens');
});

test('Packages menu shadow is the shared menu shadow', () => {
  assert.ok(packages.includes('box-shadow: 0 12px 32px rgba(0, 0, 0, .5);'),
    'menu uses the shared shadow 0 12px 32px rgba(0,0,0,.5)');
  assert.ok(!packages.includes('0 4px 16px'), 'old 0 4px 16px shadow is gone');
  assert.ok(packages.includes('.menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; min-width: 160px; background: var(--surface-elevated);'),
    'menu uses the elevated surface like the shared .menu shell');
});

test('enable switches are the same 34x20 switch in Extensions and Packages', () => {
  for (const [name, css] of [['Extensions', extensions], ['Packages', packages]]) {
    assert.ok(css.includes('width: 34px; height: 20px;'), `${name} switch is 34x20 like Settings`);
    assert.ok(css.includes('width: 16px; height: 16px;'), `${name} switch knob is 16px`);
  }
  assert.ok(!packages.includes('.switch input'), 'Packages no longer uses a native checkbox as its switch');
  assert.ok(packages.includes('role="switch" aria-checked={p.enabled}'), 'Packages switch is a real switch with aria-checked');
  assert.ok(packages.includes('class="switch" class:on={p.enabled}'), 'Packages switch tracks the enabled state');
});

test('back buttons and page actions have hover states', () => {
  for (const [name, css] of [
    ['Extensions', extensions], ['Packages', packages], ['PiPanel', piPanel],
    ['Terminal', terminal], ['Settings', settings],
  ]) {
    assert.ok(css.includes('.back:hover'), `${name} back button has a hover state`);
  }
  assert.ok(piPanel.includes('.row button:hover'), 'PiPanel inner row buttons have a hover state');
  assert.ok(terminal.includes('.actions button:hover'), 'Terminal header actions have a hover state');
  assert.ok(terminal.includes('.jump:hover'), 'Terminal jump-to-bottom has a hover state');
  assert.ok(packages.includes('.tabs button:hover'), 'Packages tabs have an inactive hover state');
  assert.ok(packages.includes('.pills button:hover'), 'Packages category pills have an inactive hover state');
  assert.ok(packages.includes('.details-btn:hover'), 'Packages Details button has a hover state');
  assert.ok(app.includes('.sheet-close:hover'), 'mobile sheet Close has a hover state');
});

test('truncated labels carry their full text as a title', () => {
  assert.ok(packages.includes('<p class="pkg-name" title={p.name}>'), 'package names expose the full name');
  assert.ok(home.includes('class="sess-row" title={sessionTitle(s)}'), 'Home session rows expose the full title');
  assert.ok(home.includes('class="continue-name" title={continueSession.title || continueSession.sessionId}'), 'Continue name exposes the full title');
  assert.ok(app.includes('class="pane-name" title='), 'pane header name exposes the full name');
  assert.ok(app.includes('class="switcher" aria-label="Switch workspace" title={currentName}'), 'mobile switcher exposes the workspace name');
  assert.ok(piPanel.includes('<p class="path" title='), 'PiPanel paths expose the full path');
  assert.ok(terminal.includes('<span class="meta mono" title={selectedId}>'), 'Terminal session id exposes the id, not a generic label');
  assert.ok(toolCard.includes('<span class="tool-summary" title={tool.summary}>'), 'tool summary exposes the full summary');
  assert.ok(activity.includes('class="file-link" title={f.path}'), 'edited-file link exposes the full path');
  assert.ok(changedFiles.includes('class="cf-row" title={f.path}'), 'changed-file rows expose the full path');
  assert.ok(diffView.includes('class="path-btn" title={diff.path}'), 'diff path button exposes the full path');
  assert.ok(transcript.includes('title="{title} — click to rename"'), 'session title tooltip keeps the full title plus the rename hint');
});

test('pane-header focus ring uses the -2px offset', () => {
  assert.ok(app.includes('.pane-header :focus-visible { outline-offset: -2px; }'),
    'focus ring inside pane headers is offset -2px');
});
