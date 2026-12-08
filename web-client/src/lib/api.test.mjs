// Client-side port of the error sanitiser.
// The server module web-server/sanitize-error.cjs is the source of truth;
// these tests pin the client copy in web-client/src/lib/api.js to the same
// behaviour so the two cannot drift silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { sanitizeErrorMessage, modelLabel, splitModel } from './api.js';

const HOME = os.homedir();
const SDK_DOCS = path.join(HOME, 'projects', 'pieweb', 'node_modules',
  '@earendil-works', 'pi-coding-agent', 'docs');
const SDK_ERROR = 'No API key found for the selected model.\n\n'
  + 'Use /login to log into a provider via OAuth or API key. See:\n'
  + `  ${path.join(SDK_DOCS, 'providers.md')}\n`
  + `  ${path.join(SDK_DOCS, 'models.md')}`;
const NO_ABS_PATH = /\/home\/|\/Users\/|node_modules|\/tmp\/|\/var\//;

test('client sanitize: verbatim SDK error keeps first line + /login guidance, drops host paths', () => {
  const out = sanitizeErrorMessage(SDK_ERROR);
  assert.match(out, /^No API key found for the selected model\./);
  assert.match(out, /Use \/login to log into a provider via OAuth or API key/);
  assert.match(out, /providers\.md/);
  assert.match(out, /models\.md/);
  assert.doesNotMatch(out, NO_ABS_PATH);
});

test('client sanitize: /login, /model, relative paths and API routes are left alone', () => {
  assert.equal(
    sanitizeErrorMessage('Then use /model to select a model. See docs/providers.md.'),
    'Then use /model to select a model. See docs/providers.md.');
  assert.equal(
    sanitizeErrorMessage('POST /api/prompt failed: timeout'),
    'POST /api/prompt failed: timeout');
});

test('client sanitize: bare home directory and https URLs', () => {
  assert.doesNotMatch(sanitizeErrorMessage(`failed in ${HOME} dir`), /\/home\//);
  assert.equal(
    sanitizeErrorMessage('See: https://example.invalid/docs/providers.md for help'),
    'See: https://example.invalid/docs/providers.md for help');
});

test('modelLabel: no-model placeholder renders as a single "unknown"', () => {
  assert.equal(modelLabel({ provider: 'unknown', id: 'unknown' }), 'unknown');
  assert.equal(modelLabel({ provider: 'unknown', id: '' }), 'unknown');
});

test('modelLabel: provider/id, plain string, and empty', () => {
  assert.equal(modelLabel({ provider: 'ollama', id: 'qwen2.5-coder:0.5b' }), 'ollama/qwen2.5-coder:0.5b');
  assert.equal(modelLabel({ provider: 'ollama', name: 'llama3' }), 'ollama/llama3');
  assert.equal(modelLabel('openai/gpt-5'), 'openai/gpt-5');
  assert.equal(modelLabel(null), '');
  assert.equal(modelLabel(''), '');
});

test('splitModel: object, provider/name string, bare name, empty', () => {
  assert.deepEqual(splitModel({ provider: 'unknown', id: 'unknown' }), { provider: 'unknown', name: 'unknown' });
  assert.deepEqual(splitModel({ provider: 'ollama', id: 'qwen2.5-coder:0.5b' }), { provider: 'ollama', name: 'qwen2.5-coder:0.5b' });
  assert.deepEqual(splitModel('openai/gpt-5'), { provider: 'openai', name: 'gpt-5' });
  assert.deepEqual(splitModel('qwen2.5-coder:0.5b'), { provider: '', name: 'qwen2.5-coder:0.5b' });
  assert.deepEqual(splitModel(null), { provider: '', name: '' });
  assert.deepEqual(splitModel(''), { provider: '', name: '' });
});
