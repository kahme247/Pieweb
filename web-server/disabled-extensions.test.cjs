'use strict';
// Unit tests for the disabled-builtin-extensions persistence file
// (web-server/disabled-extensions.cjs). Temp dirs only; the file lives
// under the agent dir next to the durable prompt queue.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  KNOWN_BUILTINS, readDisabledExtensions, writeDisabledExtensions, sanitizeDisabled,
} = require('./disabled-extensions.cjs');

test('disabled-extensions: missing file reads as []; corrupt / wrong-shaped content reads as []', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-dext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(readDisabledExtensions(dir), []);
  fs.writeFileSync(path.join(dir, 'wepi-disabled-extensions.json'), 'not json{');
  assert.deepEqual(readDisabledExtensions(dir), []);
  fs.writeFileSync(path.join(dir, 'wepi-disabled-extensions.json'), JSON.stringify({ mcp: true }));
  assert.deepEqual(readDisabledExtensions(dir), []);
});

test('disabled-extensions: only the three known builtins survive; duplicates dropped; sorted in display order', () => {
  assert.deepEqual(
    sanitizeDisabled(['mcp', 'bogus', 'tool-search', 'mcp', 42, null, 'codemode']),
    ['codemode', 'mcp', 'tool-search'],
  );
  assert.deepEqual(KNOWN_BUILTINS.slice().sort(), ['codemode', 'mcp', 'tool-search']);
});

test('disabled-extensions: write round-trips atomically with 0600, read returns the stored list', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-dext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stored = writeDisabledExtensions(dir, ['tool-search', 'mcp', 'nope']);
  assert.deepEqual(stored, ['mcp', 'tool-search']);
  assert.deepEqual(readDisabledExtensions(dir), ['mcp', 'tool-search']);
  const file = path.join(dir, 'wepi-disabled-extensions.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), [], 'no temp file left behind');
  assert.deepEqual(writeDisabledExtensions(dir, []), []);
  assert.deepEqual(readDisabledExtensions(dir), []);
});
