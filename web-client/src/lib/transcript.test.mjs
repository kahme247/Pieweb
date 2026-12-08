import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCROLL_PILL_THRESHOLD_PX, shouldShowScrollPill, formatDuration,
  groupTranscript, activitySummary, toolStatus, truncationNote,
  parseDiff, wordDiffSegments, collapseUnchanged, pairDiffRows,
  changedFilesSummary, sortChangedFiles, groupFilesByDirectory,
  createFrameBatcher, createDebounced, draftStorageKey, userTurns,
  currentTurnAssistantText, reconcileStreamingText
} from './transcript.js';

test('scroll pill threshold is 120px', () => {
  assert.equal(SCROLL_PILL_THRESHOLD_PX, 120);
  assert.equal(shouldShowScrollPill(120), false);
  assert.equal(shouldShowScrollPill(121), true);
  assert.equal(shouldShowScrollPill(0), false);
});

test('formatDuration', () => {
  assert.equal(formatDuration(38000), '38s');
  assert.equal(formatDuration(65000), '1m 05s');
  assert.equal(formatDuration(3720000), '1h 02m');
  assert.equal(formatDuration(null), '');
});

test('groupTranscript: user/assistant/activity/diffs in order', () => {
  const msgs = [
    { id: 'u1', role: 'user', text: 'hi' },
    { id: 'a1', role: 'assistant', text: 'hello', thinking: 'plan', tools: [{ id: 't1', name: 'bash', status: 'success' }] },
    { id: 't2', role: 'tool', kind: 'tool-call', name: 'read', status: 'error' },
    { id: 'a2', role: 'assistant', text: 'done', diffs: [{ path: 'x.js', status: 'M', additions: 2, deletions: 1 }] }
  ];
  const units = groupTranscript(msgs);
  assert.deepEqual(units.map((u) => u.type), ['user', 'assistant', 'activity', 'activity', 'assistant', 'diffs']);
  assert.equal(units[2].items.length, 2); // thinking + t1
  assert.equal(units[3].items[0].name, 'read');
});

test('groupTranscript unwraps standalone tool messages into their tools', () => {
  // Live shape: bashExecution results project to role:'tool' messages whose
  // tools live in .tools (see ui-messages.cjs bashExecution branch). The
  // activity unit must hold the tools, not the wrapper — otherwise the
  // cards show name "tool" and status "unfinished" with no command/output
  // (seen live with bulk tool calls and !-bash turns).
  const msgs = [
    { id: 'u1', role: 'user', text: 'hi' },
    { id: 'a1', role: 'assistant', text: 'ok', tools: [] },
    { id: 't1', role: 'tool', kind: 'tool-call', text: '', tools: [{ id: 'tc1', name: 'bash', status: 'success', command: 'echo SUP-BASH-WS1', output: 'SUP-BASH-WS1\n', durationMs: 5 }] },
    { id: 't2', role: 'tool', kind: 'tool-call', text: '', tools: [{ id: 'tc2', name: 'bash', status: 'success', command: 'seq 1 20', output: '19\n20\n', durationMs: 6 }] }
  ];
  const units = groupTranscript(msgs);
  assert.deepEqual(units.map((u) => u.type), ['user', 'assistant', 'activity']);
  const activity = units[2];
  assert.equal(activity.items.length, 2);
  assert.equal(activity.items[0].name, 'bash');
  assert.equal(activity.items[0].command, 'echo SUP-BASH-WS1');
  assert.equal(activity.items[1].output, '19\n20\n');
  const summary = activitySummary(activity.items);
  assert.equal(summary.unfinished, 0);
  assert.equal(summary.count, 2);
  // Sub-second totals carry no "for 0s" (a 0s duration
  // reads as a broken timer); the label is bare below one second.
  assert.equal(summary.label, 'Worked · 2 actions');
});

test('groupTranscript tolerates missing/empty messages', () => {
  assert.deepEqual(groupTranscript(null), []);
  assert.deepEqual(groupTranscript([]), []);
  assert.deepEqual(groupTranscript([null, { role: 'assistant' }]).map((u) => u.type), ['assistant']);
});

test('activitySummary labels and failure counts', () => {
  const s = activitySummary([
    { name: 'a', status: 'success', durationMs: 30000 },
    { name: 'b', status: 'success', durationMs: 8000 },
    { name: 'c', status: 'error', durationMs: 1000 }
  ]);
  assert.equal(s.count, 3);
  assert.equal(s.failed, 1);
  assert.equal(s.status, 'failed');
  assert.equal(s.label, 'Worked for 39s · 3 actions');
  const running = activitySummary([{ name: 'a', status: 'running' }]);
  assert.equal(running.status, 'running');
  assert.equal(running.label, 'Working · 1 action');
  // A 999 ms total still shows no duration; exactly 1s does.
  assert.equal(activitySummary([{ name: 'a', status: 'success', durationMs: 999 }]).label, 'Worked · 1 action');
  assert.equal(activitySummary([{ name: 'a', status: 'success', durationMs: 1000 }]).label, 'Worked for 1s · 1 action');
});

test('toolStatus normalises variants', () => {
  assert.equal(toolStatus({ status: 'completed' }), 'success');
  assert.equal(toolStatus({ status: 'failed' }), 'error');
  assert.equal(toolStatus({ status: 'aborted' }), 'stopped');
  assert.equal(toolStatus({}), 'unfinished');
  assert.equal(toolStatus({ kind: 'thinking' }), 'success');
});

test('parseDiff: hunks, line numbers, word highlights', () => {
  const hunks = parseDiff('@@ -1,3 +1,3 @@\n ctx\n-old word here\n+new word here\n ctx2');
  assert.equal(hunks.length, 1);
  assert.deepEqual(hunks[0].lines.map((l) => l.type), ['context', 'del', 'add', 'context']);
  assert.equal(hunks[0].lines[0].oldNo, 1);
  assert.equal(hunks[0].lines[0].newNo, 1);
  const [oldSegs, newSegs] = wordDiffSegments('old word here', 'new word here');
  assert.ok(oldSegs.some((s) => s.changed && s.text.includes('old')));
  assert.ok(newSegs.some((s) => s.changed && s.text.includes('new')));
  assert.ok(oldSegs.some((s) => !s.changed && s.text.includes('word')));
  const del = hunks[0].lines[1];
  assert.ok(del.highlights.some((s) => s.changed));
});

test('pairDiffRows pairs context in both cells; hunks/meta stay full-width', () => {
  const lines = parseDiff('@@ -1,3 +1,3 @@\n ctx\n-old\n+new\n ctx2')[0].lines;
  const rows = pairDiffRows(lines);
  // hunk header is not a line; lines are context/del/add/context.
  assert.equal(rows.length, 3);
  assert.equal(rows[0].kind, 'pair');
  assert.equal(rows[0].left.text, 'ctx');
  assert.equal(rows[0].right.text, 'ctx');
  assert.equal(rows[0].left.oldNo, 1);
  assert.equal(rows[0].right.newNo, 1);
  assert.equal(rows[1].kind, 'pair');
  assert.equal(rows[1].left.type, 'del');
  assert.equal(rows[1].right.type, 'add');
  assert.equal(rows[2].kind, 'pair');
  assert.equal(rows[2].left.text, 'ctx2');
  assert.equal(rows[2].right.text, 'ctx2');
  const meta = pairDiffRows([{ type: 'meta', text: '--- a/f.js' }, { type: 'context', text: 'x', oldNo: 1, newNo: 1 }]);
  assert.equal(meta[0].kind, 'meta');
  assert.equal(meta[1].kind, 'pair');
});

test('collapseUnchanged collapses long context runs only', () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({ type: 'context', text: `l${i}` }));
  lines.push({ type: 'add', text: 'x' });
  lines.push({ type: 'context', text: 'tail' });
  const out = collapseUnchanged(lines);
  assert.ok(out.some((l) => l.type === 'collapsed'));
  assert.equal(out.find((l) => l.type === 'collapsed').count, 4); // 10 - 3 head - 3 tail
  const short = collapseUnchanged([{ type: 'context', text: 'a' }, { type: 'add', text: 'b' }]);
  assert.ok(!short.some((l) => l.type === 'collapsed'));
});

test('changedFilesSummary only visible for 2+ files; sort and tree', () => {
  const one = changedFilesSummary([{ path: 'a.js', status: 'M', additions: 1, deletions: 0 }]);
  assert.equal(one.visible, false);
  const two = changedFilesSummary([
    { path: 'b/a.js', status: 'M', additions: 5, deletions: 1 },
    { path: 'a.js', status: 'A', additions: 100, deletions: 0 }
  ]);
  assert.equal(two.visible, true);
  assert.equal(two.additions, 105);
  assert.deepEqual(sortChangedFiles(two.files, 'size').map((f) => f.path), ['a.js', 'b/a.js']);
  assert.deepEqual(sortChangedFiles(two.files, 'path').map((f) => f.path), ['a.js', 'b/a.js']);
  const groups = groupFilesByDirectory(two.files);
  assert.equal(groups.length, 2);
  assert.equal(groups.find((g) => g.dir === 'b').files.length, 1);
});

test('frame batcher coalesces pushes into one flush', async () => {
  const seen = [];
  const b = createFrameBatcher((batch) => seen.push(batch));
  b.push(1); b.push(2); b.push(3);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, [[1, 2, 3]]);
  b.dispose();
});

test('debounced helper: idle delay, flush, cancel', async () => {
  const seen = [];
  const d = createDebounced((v) => seen.push(v), 10);
  d.call(1); d.call(2);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, [2]);
  d.call(3); d.flush();
  assert.deepEqual(seen, [2, 3]);
  d.call(4); d.cancel();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, [2, 3]);
});

test('draft key and user turns', () => {
  assert.equal(draftStorageKey('ws1', 's2'), 'pieweb:draft:ws1:s2');
  const turns = userTurns([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }]);
  assert.deepEqual(turns.map((t) => t.index), [0, 2]);
});

test('currentTurnAssistantText: only the text after the last user message', () => {
  assert.equal(currentTurnAssistantText([]), '');
  assert.equal(currentTurnAssistantText(null), '');
  const msgs = [
    { role: 'user', text: 'first' },
    { role: 'assistant', text: 'old reply' },
    { role: 'user', text: 'second' },
    { role: 'assistant', text: 'part one ' },
    { role: 'assistant', text: 'part two' }, // one turn, two messages (tool call split)
    { role: 'tool', text: 'ignored' }
  ];
  assert.equal(currentTurnAssistantText(msgs), 'part one part two');
  assert.equal(currentTurnAssistantText(msgs.slice(0, 2)), 'old reply');
  assert.equal(currentTurnAssistantText([{ role: 'assistant', text: 'only' }]), 'only');
});

test('reconcileStreamingText: snapshot absorbs the stream at turn end', () => {
  const snap = [
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'Hello world' }
  ];
  assert.equal(reconcileStreamingText(snap, 'Hello world'), ''); // exact
  assert.equal(reconcileStreamingText(snap, 'Hello'), ''); // snapshot caught up past the stream
  assert.equal(reconcileStreamingText(snap, ''), '');
});

test('reconcileStreamingText: stream ahead of a lagging snapshot is kept', () => {
  const snap = [
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'Hello' } // partial in snapshot (reconnect mid-turn)
  ];
  assert.equal(reconcileStreamingText(snap, 'Hello world, streaming'), 'Hello world, streaming');
  // Snapshot with no current-turn text yet: the turn's message has not
  // landed — keep the whole stream.
  const noTurn = [{ role: 'user', text: 'hi' }];
  assert.equal(reconcileStreamingText(noTurn, 'Hello'), 'Hello');
  assert.equal(reconcileStreamingText([], 'Hello'), 'Hello');
});

test('reconcileStreamingText: divergent snapshot wins, stale stream dropped', () => {
  const snap = [
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'Goodbye' }
  ];
  assert.equal(reconcileStreamingText(snap, 'Hello world'), '');
});

test('reconcileStreamingText: never absorbs against a previous turn', () => {
  // The trap a naive "last assistant starts with stream" check falls
  // into: the streamed text is a prefix of the PREVIOUS turn's reply,
  // but the current turn has no text in the snapshot yet. The stream
  // must be kept — it is new content, not a duplicate.
  const snap = [
    { role: 'user', text: 'first' },
    { role: 'assistant', text: 'Hello world, previous turn' },
    { role: 'user', text: 'second' }
  ];
  assert.equal(reconcileStreamingText(snap, 'Hello'), 'Hello');
  assert.equal(reconcileStreamingText(snap, 'Hello world'), 'Hello world');
});

test('reconcileStreamingText: multi-message turn absorbs as a concatenation', () => {
  const snap = [
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: 'Let me check. ' },
    { role: 'assistant', text: 'Done.' }
  ];
  assert.equal(reconcileStreamingText(snap, 'Let me check. Done.'), '');
  // Stream ahead across both messages: keep.
  assert.equal(reconcileStreamingText(snap.slice(0, 2), 'Let me check. Done.'), 'Let me check. Done.');
});

test('draft keys isolate panes: two panes never share a draft', () => {
  // Fake localStorage: the Composer load/save seam is the key function.
  const store = new Map();
  const save = (ws, sess, text) => store.set(draftStorageKey(ws, sess), JSON.stringify({ text }));
  const load = (ws, sess) => { const raw = store.get(draftStorageKey(ws, sess)); return raw ? JSON.parse(raw).text : ''; };
  // Same workspace, different sessions (the live-model observation's shape).
  save('ws1', 's1', 'draft in pane A');
  assert.equal(load('ws1', 's2'), '');
  assert.equal(load('ws1', 's1'), 'draft in pane A');
  // Different workspaces, same session id.
  save('ws2', 's1', 'other workspace');
  assert.equal(load('ws1', 's1'), 'draft in pane A');
  assert.equal(load('ws2', 's1'), 'other workspace');
  // Distinct keys for every combination.
  const keys = new Set([
    draftStorageKey('ws1', 's1'), draftStorageKey('ws1', 's2'),
    draftStorageKey('ws2', 's1'), draftStorageKey('ws1', '')
  ]);
  assert.equal(keys.size, 4);
  // A session pane falling back to Home keeps its session key (Home now
  // receives the pane's sessionId): it must not share with the bare
  // per-workspace key used by a genuine no-session pane.
  assert.notEqual(draftStorageKey('ws1', 's1'), draftStorageKey('ws1', ''));
});

test('truncationNote: exact range when totals survive, kept-tail count when only the boolean does, bare note otherwise; empty when not truncated', () => {
  // Model-driven bash tool: details.truncation has the real totals.
  assert.equal(
    truncationNote({ truncated: true, truncation: { totalLines: 5000, outputLines: 2000, truncatedBy: 'lines' } }),
    'Output truncated — showing lines 3,001–5,000 of 5,000');
  // `!` turn: only the boolean + the stored tail survive, so the note
  // states the kept count (counted from the stored output) and no total.
  assert.equal(
    truncationNote({ truncated: true, truncation: { outputLines: 2000 } }),
    'Output truncated — showing last 2,000 lines');
  // Boolean only (no truncation object at all): no range is invented.
  assert.equal(truncationNote({ truncated: true }), 'Output truncated');
  assert.equal(truncationNote({ truncated: true, truncation: {} }), 'Output truncated');
  // Partial first line (single huge line, byte-capped): the SDK's own
  // wording — the kept text is the end of the last line, not N lines.
  assert.equal(
    truncationNote({ truncated: true, truncation: { totalLines: 5000, outputLines: 1, lastLinePartial: true } }),
    'Output truncated — showing the end of line 5,000');
  // Not truncated: nothing renders, so short runs show no indicator.
  assert.equal(truncationNote({}), '');
  assert.equal(truncationNote({ truncated: false, truncation: { outputLines: 5 } }), '');
  assert.equal(truncationNote(null), '');
});
