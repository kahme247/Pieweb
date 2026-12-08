import test from 'node:test';
import assert from 'node:assert/strict';
import { basenameOfPath, workspaceFolderName } from './workspace.js';

test('basenameOfPath: plain path, trailing slash, root', () => {
  assert.equal(basenameOfPath('/tmp/pieweb-composer/ws1'), 'ws1');
  assert.equal(basenameOfPath('/tmp/pieweb-composer/ws1/'), 'ws1');
  assert.equal(basenameOfPath('EasyCLIProxyAPI'), 'EasyCLIProxyAPI');
  assert.equal(basenameOfPath('/'), '');
  assert.equal(basenameOfPath(''), '');
  assert.equal(basenameOfPath(null), '');
});

test('workspaceFolderName: path basename wins over a custom registry name', () => {
  assert.equal(
    workspaceFolderName({ id: 'x', name: 'My Custom Name', path: '/home/u/projects/EasyCLIProxyAPI' }),
    'EasyCLIProxyAPI'
  );
});

test('workspaceFolderName: falls back to name, then id, when no path', () => {
  assert.equal(workspaceFolderName({ id: 'x', name: 'ws1', path: '' }), 'ws1');
  assert.equal(workspaceFolderName({ id: 'abc-123' }), 'abc-123');
  assert.equal(workspaceFolderName(null), '');
});
