'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { probe, probeSdk } = require('./pi-loader.cjs');

test('pi-loader: probe reports pinned SDK 1.10.0 from the bundled package', () => {
  const p = probe();
  assert.equal(p.available, true);
  assert.equal(p.version, '1.10.0');
  assert.equal(p.name, '@earendil-works/pi-coding-agent');
  assert.deepEqual(p.exports.sort(), ['.', './rpc-entry']);
});

test('pi-loader: runtime probe lists the real export surface', async () => {
  const info = await probeSdk();
  assert.equal(info.available, true);
  assert.equal(info.version, '1.10.0');
  // Verified present at runtime (dynamic import of the bundled ESM package).
  for (const name of ['createAgentSession', 'SessionManager', 'getAgentDir', 'VERSION', 'RpcClient', 'SettingsManager']) {
    assert.equal(info.has[name], true, `${name} should be exported`);
    assert.ok(info.runtimeExports.includes(name), `${name} should be in runtimeExports`);
  }
});
