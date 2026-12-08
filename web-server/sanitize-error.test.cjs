'use strict';
// Unit tests for the shared error sanitiser.
// Host filesystem paths must never reach the user in error text, while the
// useful first line and the /login guidance must survive.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { sanitizeErrorMessage } = require('./sanitize-error.cjs');

const HOME = os.homedir();
const SDK_DOCS = path.join(HOME, 'projects', 'pieweb', 'node_modules',
  '@earendil-works', 'pi-coding-agent', 'docs');
const SDK_ERROR = 'No API key found for the selected model.\n\n'
  + 'Use /login to log into a provider via OAuth or API key. See:\n'
  + `  ${path.join(SDK_DOCS, 'providers.md')}\n`
  + `  ${path.join(SDK_DOCS, 'models.md')}`;
const NO_ABS_PATH = /\/home\/|\/Users\/|node_modules|\/tmp\/|\/var\//;

test('sanitize: verbatim SDK no-API-key error keeps first line + /login guidance, drops host paths', () => {
  const out = sanitizeErrorMessage(SDK_ERROR);
  assert.match(out, /^No API key found for the selected model\./);
  assert.match(out, /Use \/login to log into a provider via OAuth or API key/);
  assert.match(out, /providers\.md/);
  assert.match(out, /models\.md/);
  assert.doesNotMatch(out, NO_ABS_PATH);
  assert.doesNotMatch(out, new RegExp(HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('sanitize: modelFallbackMessage variant (single-line, absolute docs paths)', () => {
  const out = sanitizeErrorMessage(
    `No models available. Use /login to log into a provider via OAuth or API key. See: ${path.join(SDK_DOCS, 'providers.md')}`);
  assert.match(out, /^No models available\./);
  assert.match(out, /Use \/login/);
  assert.match(out, /providers\.md/);
  assert.doesNotMatch(out, NO_ABS_PATH);
});

test('sanitize: loader / import errors keep the file name, drop the directories', () => {
  const out = sanitizeErrorMessage(
    `Cannot find package '@earendil-works/pi-coding-agent' imported from ${path.join('/tmp', 'pieweb-hide-sdk-test', 'web-server', 'pi-loader.cjs')}`);
  assert.match(out, /pi-loader\.cjs/);
  assert.doesNotMatch(out, NO_ABS_PATH);
});

test('sanitize: bare home directory never leaks even the username', () => {
  const out = sanitizeErrorMessage(`failed in ${HOME} dir`);
  assert.doesNotMatch(out, new RegExp(HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(out, /\[path\]/);
});

test('sanitize: single-segment slash commands and relative paths are left alone', () => {
  const out = sanitizeErrorMessage('Then use /model to select a model. See docs/providers.md and web-server/pi-loader.cjs.');
  assert.equal(out, 'Then use /model to select a model. See docs/providers.md and web-server/pi-loader.cjs.');
});

test('sanitize: API routes are not mistaken for host paths', () => {
  assert.equal(
    sanitizeErrorMessage('POST /api/prompt failed: timeout'),
    'POST /api/prompt failed: timeout');
});

test('sanitize: https URLs are preserved verbatim, file:// URLs become the file name', () => {
  assert.equal(
    sanitizeErrorMessage('See: https://example.invalid/docs/providers.md for help'),
    'See: https://example.invalid/docs/providers.md for help');
  assert.equal(
    sanitizeErrorMessage(`See: file://${path.join(SDK_DOCS, 'providers.md')}`),
    'See: providers.md');
});

test('sanitize: Windows and ~/ paths get the same treatment', () => {
  assert.equal(sanitizeErrorMessage('bad path C:\\Users\\bob\\secret\\key.txt here'), 'bad path key.txt here');
  assert.equal(sanitizeErrorMessage('queue at ~/.pi/agent/wepi-prompt-queue.json'), 'queue at wepi-prompt-queue.json');
  assert.doesNotMatch(sanitizeErrorMessage('queue at ~/.pi/agent'), /\/\.pi\//);
});

test('sanitize: stack traces keep the frame, drop the directories', () => {
  const out = sanitizeErrorMessage(`Error: boom\n    at foo (${path.join(HOME, 'x', 'y.cjs')}:42:10)`);
  assert.match(out, /at foo \(y\.cjs:42:10\)/);
  assert.doesNotMatch(out, NO_ABS_PATH);
});

test('sanitize: multi-line errors keep their structure; empty/non-string input is safe', () => {
  const out = sanitizeErrorMessage('line one\n\nline two\nline three');
  assert.equal(out, 'line one\n\nline two\nline three');
  assert.equal(sanitizeErrorMessage(''), 'unknown error');
  assert.equal(sanitizeErrorMessage(null), 'unknown error');
  assert.equal(sanitizeErrorMessage(undefined), 'unknown error');
  assert.equal(sanitizeErrorMessage(42), '42');
  assert.equal(sanitizeErrorMessage(new Error('boom')), 'boom');
});

test('sanitize: never invents a credential or guidance', () => {
  const out = sanitizeErrorMessage(SDK_ERROR);
  assert.doesNotMatch(out, /sk-|api[_-]?key\s*[:=]/i);
  assert.doesNotMatch(out, /Bearer|token/i);
});
