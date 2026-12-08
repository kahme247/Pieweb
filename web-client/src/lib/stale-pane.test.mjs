// Stale session-pane worker — client side.
// The deck claims a session pane through the ready route on open and
// releases its worker on close/replace, so a stale worker cannot linger
// for the supervisor's life and a pane never renders a dual-owned
// session's stale copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readySessionPane, releaseSessionPane } from './api.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(join(root, p), 'utf8');

test('stale-pane api: readySessionPane calls the ready route with the canonical pane key', async () => {
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET' });
    return new Response(JSON.stringify({ ready: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const out = await readySessionPane('ws1', 'sess-9', 'ws1~sess-9');
    assert.deepEqual(out, { ready: true });
    assert.deepEqual(calls, [{ url: '/api/workspaces/ws1/session-panes/sess-9/ready?pane=ws1~sess-9', method: 'GET' }]);
  } finally { globalThis.fetch = prevFetch; }
});

test('stale-pane api: releaseSessionPane DELETEs the session-pane route', async () => {
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET' });
    return new Response(JSON.stringify({ released: false, releaseWhenIdle: true }), { status: 202, headers: { 'content-type': 'application/json' } });
  };
  try {
    const out = await releaseSessionPane('ws1', 'sess-9');
    assert.equal(out.releaseWhenIdle, true);
    assert.deepEqual(calls, [{ url: '/api/workspaces/ws1/session-panes/sess-9', method: 'DELETE' }]);
  } finally { globalThis.fetch = prevFetch; }
});

test('stale-pane client: PaneDocument claims on load, shows a conflict instead of a stale copy, reloads on focus', () => {
  const pane = src('components/PaneDocument.svelte');
  assert.ok(pane.includes('readySessionPane(workspaceId, sessionId, `${workspaceId}~${sessionId}`)'),
    'pane claims its session through the ready route before reading state');
  assert.ok(pane.includes('already open in another pane'),
    'a 409 (already owned) renders a conflict message, not the other pane\'s stale transcript');
  assert.ok(pane.includes("'pieweb-pane-focused'"),
    'pane reloads on the deck focus message');
  assert.ok(pane.includes("window.addEventListener('focus', reloadOnFocus)"),
    'standalone pane reloads on window focus');
  assert.ok(pane.includes("method: 'DELETE', keepalive: true"),
    'pane releases its worker on unmount (keepalive DELETE)');
});

test('stale-pane client: deck releases orphaned session panes and notifies the focused pane', () => {
  const app = src('App.svelte');
  assert.ok(app.includes('releaseSessionPane'), 'deck imports the release helper');
  assert.ok(app.includes('releaseIfOrphaned(id, panes)'), 'close releases the closed session pane');
  assert.ok(app.includes('releaseIfOrphaned(old, panes)'), 'replacing the focused pane releases the old session pane');
  assert.ok(app.includes("hiddenPanes") && !/releaseIfOrphaned\(.*hiddenPanes/.test(app),
    'focus-only hides panes without releasing them (they restore)');
  assert.ok(app.includes("type: 'pieweb-pane-focused'"),
    'focusing a pane tells its document to re-read state');
});
