// Tests for web-server/ui-messages.cjs — AgentMessage[] -> UI messages.
// Synthetic inputs only; no SDK, no network, no filesystem.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { projectUiMessages, extractDiffs } = require('./ui-messages.cjs');

test('ui-messages: user turn projects to a user UI message', () => {
  const out = projectUiMessages([{ role: 'user', content: 'Hello', timestamp: 100 }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].role, 'user');
  assert.equal(out[0].text, 'Hello');
  assert.equal(out[0].createdAt, 100);
});

test('ui-messages: assistant thinking + text + tool calls project, results merge by id', () => {
  const input = [
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'plan first' },
      { type: 'text', text: 'Looking.' },
      { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'greet.js' } },
      { type: 'toolCall', id: 'tc-2', name: 'bash', arguments: { command: 'ls' } },
    ] },
    { role: 'toolResult', toolCallId: 'tc-1', toolName: 'read', content: [{ type: 'text', text: 'file contents' }], isError: false, durationMs: 120 },
    { role: 'toolResult', toolCallId: 'tc-2', toolName: 'bash', content: [{ type: 'text', text: 'total 0' }], isError: true, durationMs: 90 },
  ];
  const out = projectUiMessages(input);
  assert.equal(out.length, 1, 'tool results merge into the assistant turn, no extra messages');
  const a = out[0];
  assert.equal(a.role, 'assistant');
  assert.equal(a.text, 'Looking.');
  assert.equal(a.thinking, 'plan first');
  assert.equal(a.tools.length, 2);
  assert.equal(a.tools[0].name, 'read');
  assert.equal(a.tools[0].path, 'greet.js');
  assert.equal(a.tools[0].status, 'success');
  assert.equal(a.tools[0].output, 'file contents');
  assert.equal(a.tools[0].durationMs, 120);
  assert.equal(a.tools[1].name, 'bash');
  assert.equal(a.tools[1].command, 'ls');
  assert.equal(a.tools[1].status, 'error');
  assert.equal(a.tools[1].error, 'total 0');
});

test('ui-messages: edit result diff is extracted onto the owning assistant message', () => {
  const diff = 'Edited greet.js.\n\n--- a/greet.js\n+++ b/greet.js\n@@ -1,2 +1,2 @@\n-  return `Hello`;\n+  return `Hello!`;\n';
  const out = projectUiMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-e', name: 'edit', arguments: { path: 'greet.js' } }] },
    { role: 'toolResult', toolCallId: 'tc-e', toolName: 'edit', content: [{ type: 'text', text: diff }], isError: false },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].diffs.length, 1);
  assert.equal(out[0].diffs[0].path, 'greet.js');
  assert.equal(out[0].diffs[0].status, 'M');
  assert.ok(out[0].diffs[0].unified.includes('@@'));
});

test('ui-messages: unmatched tool result and bashExecution become standalone tool messages', () => {
  const out = projectUiMessages([
    { role: 'toolResult', toolCallId: 'tc-x', toolName: 'read', content: [{ type: 'text', text: 'orphan' }], isError: false },
    { role: 'bashExecution', command: 'echo ok', output: 'ok\n', exitCode: 0 },
    { role: 'bashExecution', command: 'exit 3', output: '', exitCode: 3 },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].role, 'tool');
  assert.equal(out[0].tools[0].status, 'success');
  assert.equal(out[1].tools[0].name, 'bash');
  assert.equal(out[1].tools[0].status, 'success');
  assert.equal(out[2].tools[0].status, 'error');
});

test('ui-messages: empty / null / unknown input yields no messages, never throws', () => {
  assert.deepEqual(projectUiMessages([]), []);
  assert.deepEqual(projectUiMessages(null), []);
  assert.deepEqual(projectUiMessages(undefined), []);
  assert.deepEqual(projectUiMessages([{ role: 'compactionSummary', content: 'x' }]), [],
    'non-transcript roles are skipped');
});

test('ui-messages: live edit result diff comes from details.patch (absolute-path headers, text has no diff)', () => {
  // Measured against SDK 1.6.0: a real edit
  // returns text "Successfully replaced 1 block(s)..." and its unified
  // diff only in details.patch, with bare absolute-path headers. Before
  // the fix the projection extracted no diff from this at all.
  const patch = '--- /tmp/pieweb-live/ws1/bulk-diff.js\n+++ /tmp/pieweb-live/ws1/bulk-diff.js\n@@ -1,2 +1,2 @@\n-function add(a, b) { return a + b; }\n+function add(a, b) { return a + b; // EDITED-DIFF }\n console.log("Hello");\n';
  const out = projectUiMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-e', name: 'edit', arguments: { path: '/tmp/pieweb-live/ws1/bulk-diff.js' } }] },
    { role: 'toolResult', toolCallId: 'tc-e', toolName: 'edit', content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in /tmp/pieweb-live/ws1/bulk-diff.js.' }], details: { diff: '-1 function add(a, b) { return a + b; }\n+1 function add(a, b) { return a + b; // EDITED-DIFF }', patch, firstChangedLine: 1 }, isError: false },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].diffs.length, 1);
  assert.equal(out[0].diffs[0].path, '/tmp/pieweb-live/ws1/bulk-diff.js');
  assert.equal(out[0].diffs[0].status, 'M');
  assert.ok(out[0].diffs[0].unified.includes('@@ -1,2 +1,2 @@'));
  assert.ok(out[0].diffs[0].unified.includes('EDITED-DIFF'));
});

test('ui-messages: same diff in text and details.patch is not duplicated', () => {
  const diff = '--- a/greet.js\n+++ b/greet.js\n@@ -1,1 +1,1 @@\n-a\n+b\n';
  const out = projectUiMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-e', name: 'edit', arguments: { path: 'greet.js' } }] },
    { role: 'toolResult', toolCallId: 'tc-e', toolName: 'edit', content: [{ type: 'text', text: diff }], details: { patch: diff }, isError: false },
  ]);
  assert.equal(out[0].diffs.length, 1);
});

test('ui-messages: diff counts ride on the diff and the owning tool (edited-strip + diff head)', () => {
  const patch = '--- /tmp/x/calc.js\n+++ /tmp/x/calc.js\n@@ -1,5 +1,6 @@\n export function add(a, b) {\n+  console.log(\'EDITED\');\n   return a + b;\n }\n';
  const out = projectUiMessages([
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-e', name: 'edit', arguments: { path: '/tmp/x/calc.js' } }] },
    { role: 'toolResult', toolCallId: 'tc-e', toolName: 'edit', content: [{ type: 'text', text: 'Successfully replaced 1 block(s).' }], details: { patch }, isError: false },
  ]);
  assert.equal(out[0].diffs.length, 1);
  assert.equal(out[0].diffs[0].additions, 1);
  assert.equal(out[0].diffs[0].deletions, 0);
  assert.equal(out[0].tools[0].additions, 1);
  assert.equal(out[0].tools[0].deletions, 0);
  assert.equal(out[0].tools[0].path, '/tmp/x/calc.js');
});

test('ui-messages: tool summary comes from the most informative argument', () => {
  const out = projectUiMessages([
    { role: 'assistant', content: [
      { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: '/tmp/x/greet.js' } },
      { type: 'toolCall', id: 'tc-2', name: 'bash', arguments: { command: 'echo hi' } },
      { type: 'toolCall', id: 'tc-3', name: 'mcp__echo__echo', arguments: { text: 'PING' } },
      { type: 'toolCall', id: 'tc-4', name: 'grep', arguments: { pattern: 'Hello', path: '/tmp/x' } },
    ] },
  ]);
  assert.deepEqual(out[0].tools.map((t) => t.summary), ['/tmp/x/greet.js', 'echo hi', 'PING', 'Hello']);
});

test('ui-messages: codemode details.calls project to the nested timeline', () => {
  // Measured against SDK 1.6.0: status 'ok', args a JSON string.
  const calls = [{ id: 'tc-nested/1', name: 'mcp__echo__echo', args: '{"text":"MCP-PING-CODEMODE"}', status: 'ok', durationMs: 3.1 }];
  const input = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-8', name: 'codemode', arguments: { code: 'return await tools.mcp__echo__echo({ text: "x" });' } }] },
    { role: 'toolResult', toolCallId: 'tc-8', toolName: 'codemode', content: [{ type: 'text', text: 'Script completed' }], details: { calls }, isError: false },
  ];
  const out = projectUiMessages(input);
  assert.equal(out[0].tools[0].nested.length, 1);
  assert.equal(out[0].tools[0].nested[0].name, 'mcp__echo__echo');
  assert.equal(out[0].tools[0].nested[0].status, 'success');
  assert.equal(out[0].tools[0].nested[0].summary, 'MCP-PING-CODEMODE');
  assert.equal(out[0].tools[0].nested[0].durationMs, 3.1);
  // A JSON-string details object (factory serialisation) maps the same way.
  const out2 = projectUiMessages([
    input[0],
    { ...input[1], details: JSON.stringify({ calls }) },
  ]);
  assert.equal(out2[0].tools[0].nested.length, 1);
  assert.equal(out2[0].tools[0].nested[0].status, 'success');
});

test('extractDiffs: no diff markers returns empty; non-diff text is untouched', () => {
  assert.deepEqual(extractDiffs('just some output'), []);
  assert.deepEqual(extractDiffs(''), []);
});

test('perf: projectUiMessages scales linearly — 1200 raw messages project fast (no O(n^2))', () => {
  // The snapshot re-projects the whole transcript on every session event
  // (agent_start/end/settled) and every /api/state, so a quadratic
  // projection would tax every turn on a long session. Measured 2026-11-28:
  // 1200 raw messages (300 turns) project in ~2ms; the bound is 250x that
  // so it is stable on a loaded machine while still catching an O(n^2)
  // regression (which would cost seconds at this size).
  const input = [];
  for (let k = 0; k < 300; k++) {
    input.push({ role: 'user', content: `question ${k}`, timestamp: k });
    input.push({
      role: 'assistant', timestamp: k,
      content: [
        { type: 'text', text: `answer ${k}` },
        { type: 'toolCall', id: `tc-${k}`, name: 'read', arguments: { path: `/tmp/f${k}.js` } },
      ],
    });
    input.push({
      role: 'toolResult', toolCallId: `tc-${k}`, toolName: 'read',
      content: [{ type: 'text', text: 'x'.repeat(2000) }], durationMs: 5,
    });
  }
  const t0 = performance.now();
  const out = projectUiMessages(input);
  const ms = performance.now() - t0;
  assert.equal(out.length, 600);
  assert.ok(ms < 500, `projecting 1200 raw messages took ${ms.toFixed(1)}ms`);
});

test('ui-messages: truncated bashExecution carries the flag + kept-tail line count, short runs carry neither', () => {
  // Live shape 2026-11-28: `!seq 1 5000` stores 9,999 chars, lines
  // 3001–5000; the SDK persists truncated:true on the message, but the
  // original total does not survive — only the kept tail is countable.
  const out = projectUiMessages([
    { role: 'bashExecution', command: 'seq 1 5000', output: '3001\n3002\n3003\n', exitCode: 0, truncated: true },
    { role: 'bashExecution', command: 'echo hi', output: 'hi\n', exitCode: 0, truncated: false },
    { role: 'bashExecution', command: 'echo bye', output: 'bye\n', exitCode: 0 },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].tools[0].truncated, true);
  assert.deepEqual(out[0].tools[0].truncation, { outputLines: 3 });
  assert.equal(out[1].tools[0].truncated, undefined);
  assert.equal(out[1].tools[0].truncation, undefined);
  assert.equal(out[2].tools[0].truncated, undefined);
  assert.equal(out[2].tools[0].truncation, undefined);
});

test('ui-messages: bash toolResult carries details.truncation totals; other tools do not', () => {
  const trunc = { truncated: true, truncatedBy: 'lines', totalLines: 5000, totalBytes: 23893, outputLines: 2000, outputBytes: 9999, lastLinePartial: false };
  const out = projectUiMessages([
    { role: 'assistant', content: [
      { type: 'toolCall', id: 'tc-b', name: 'bash', arguments: { command: 'seq 1 5000' } },
      { type: 'toolCall', id: 'tc-r', name: 'read', arguments: { path: 'big.txt' } },
    ] },
    { role: 'toolResult', toolCallId: 'tc-b', toolName: 'bash',
      content: [{ type: 'text', text: '3001\n…' }], isError: false,
      details: { truncation: trunc } },
    { role: 'toolResult', toolCallId: 'tc-r', toolName: 'read',
      content: [{ type: 'text', text: 'contents' }], isError: false,
      details: { truncation: trunc } },
  ]);
  const bash = out[0].tools.find((t) => t.name === 'bash');
  const read = out[0].tools.find((t) => t.name === 'read');
  assert.equal(bash.truncated, true);
  assert.equal(bash.truncation.totalLines, 5000);
  assert.equal(bash.truncation.outputLines, 2000);
  assert.equal(bash.truncation.truncatedBy, 'lines');
  assert.equal(read.truncated, undefined);
  assert.equal(read.truncation, undefined);
});

test('ui-messages: standalone bash toolResult carries details.truncation (incl. string details)', () => {
  const trunc = { truncated: true, truncatedBy: 'bytes', totalLines: 3000, outputLines: 1700 };
  const out = projectUiMessages([
    { role: 'toolResult', toolCallId: 'tc-s', toolName: 'bash',
      content: [{ type: 'text', text: 'tail…' }], isError: false,
      details: JSON.stringify({ truncation: trunc }) },
    { role: 'toolResult', toolCallId: 'tc-n', toolName: 'bash',
      content: [{ type: 'text', text: 'short' }], isError: false,
      details: { truncation: { truncated: false, totalLines: 5, outputLines: 5 } } },
  ]);
  assert.equal(out[0].tools[0].truncated, true);
  assert.equal(out[0].tools[0].truncation.totalLines, 3000);
  assert.equal(out[0].tools[0].truncation.outputLines, 1700);
  assert.equal(out[1].tools[0].truncated, undefined);
});
