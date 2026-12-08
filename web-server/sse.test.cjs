'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { formatFrame, connectedFrame, tagFrame, parseFrames, SseHub } = require('./sse.cjs');

test('sse: frame format is one data: line + blank line; parse round-trips', () => {
  const frame = { pane: 'ws1', type: 'session_changed', session: { id: 's1' } };
  const raw = formatFrame(frame);
  assert.equal(raw, `data: ${JSON.stringify(frame)}\n\n`);
  assert.deepEqual(parseFrames(raw + formatFrame({ type: 'connected' })), [frame, { type: 'connected' }]);
});

test('sse: connected frame carries per-pane snapshots; summary omits them', () => {
  const full = connectedFrame([{ pane: 'ws1', session: 's1' }, { pane: 'ws2', session: null }], false);
  assert.equal(full.type, 'connected');
  assert.deepEqual(full.panes, [{ pane: 'ws1', session: 's1' }, { pane: 'ws2', session: null }]);
  assert.deepEqual(connectedFrame([], true), { type: 'connected' });
  assert.equal(tagFrame('ws1', { type: 'x' }).pane, 'ws1');
});

test('sse: hub delivers only to subscribers of that pane', () => {
  const hub = new SseHub();
  const writes = { a: [], b: [] };
  const mk = (arr) => ({ write: (s) => arr.push(s) });
  const ca = hub.add(mk(writes.a), ['ws1']);
  hub.add(mk(writes.b), ['ws2']);
  hub.broadcast('ws1', { type: 'ping' });
  assert.equal(writes.a.length, 1);
  assert.equal(writes.b.length, 0);
  assert.equal(hub.subscribersFor('ws1').length, 1);
  hub.remove(ca);
  assert.equal(hub.size, 1);
});
