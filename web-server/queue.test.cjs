'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queue = require('./queue.cjs');

function tmpAgent() { return fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-q-')); }

test('queue: enqueue/list/remove/clear, entries survive reload, atomic file mode 0600', async () => {
  const agentDir = tmpAgent();
  const e1 = await queue.enqueue(agentDir, { text: 'hello', mode: 'prompt', sessionId: 's1' });
  assert.equal(typeof e1.id, 'string');
  assert.equal(e1.text, 'hello');
  await queue.enqueue(agentDir, { text: '', images: ['data:image/png;base64,xx'], mode: 'followUp' });
  // Survives a fresh load from disk.
  const loaded = queue.loadQueueSync(agentDir);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].id, e1.id);
  if (process.platform !== 'win32') assert.equal(fs.statSync(queue.queueFile(agentDir)).mode & 0o777, 0o600);
  await queue.removeEntry(agentDir, e1.id);
  assert.equal(queue.loadQueueSync(agentDir).length, 1);
  const cleared = await queue.clearQueue(agentDir);
  assert.equal(cleared.cleared, 1);
  assert.deepEqual(queue.loadQueueSync(agentDir), []);
});

test('queue: empty prompt is rejected, junk is sanitised on load', async () => {
  const agentDir = tmpAgent();
  await assert.rejects(queue.enqueue(agentDir, { text: '' }), (e) => e.status === 400);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(queue.queueFile(agentDir), JSON.stringify([
    { text: 'keep me', mode: 'bogus-mode', extraField: 'dropped', createdAt: 'not-a-number' },
    { text: '', images: [] },
    'not an object',
    { text: 'second', quotes: [{ text: 'q', source: 'x' }, 'junk'] },
  ]));
  const loaded = queue.loadQueueSync(agentDir);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].mode, 'prompt', 'unknown mode falls back to prompt');
  assert.equal(loaded[0].extraField, undefined);
  assert.equal(typeof loaded[0].createdAt, 'number');
  assert.equal(loaded[1].quotes.length, 1);
});

test('queue: buildSentText adds [Attached file] lines and > quote blocks', () => {
  const sent = queue.buildSentText({ text: 'fix it', contextFiles: ['src/a.js'], quotes: [{ text: 'line1\nline2' }] });
  assert.equal(sent, 'fix it\n[Attached file: src/a.js]\n> line1\n> line2');
});
