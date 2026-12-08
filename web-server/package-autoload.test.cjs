'use strict';
// Package enable/disable IS
// implementable in SDK 1.6.0 — not via a PackageManager.enable() method
// (none exists: package-manager.d.ts:57-85 lists resolve/install/
// installAndPersist/remove/removeAndPersist/update/listConfiguredPackages
// only), but via the shipped `packages` setting: a PackageSource object
// entry `{source, autoload: false}` makes DefaultPackageManager.resolve()
// contribute ZERO resources for that package
// (package-manager.js:2029-2031: `filter.autoload === false` with no
// patterns -> applyPackageDeltaFilter returns early), while the package
// stays installed/configured. Persisted through the already-supported
// SettingsManager.setPackages() + flush() (settings-manager.d.ts:191,97).
// This test proves the mechanism at the SDK level only; the worker's
// PATCH /api/packages/:name route builds on it. Real SDK, temp dirs
// only, no model turn,
// no credential file read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-autoload-agent-'));
process.env.PI_CODING_AGENT_DIR = TEST_AGENT_DIR;
process.on('exit', () => { try { fs.rmSync(TEST_AGENT_DIR, { recursive: true, force: true }); } catch {} });
const { loadSdk } = require('./pi-loader.cjs');

test('packages: {source, autoload:false} disables a package\'s resources and re-enabling restores them', async () => {
  const sdk = await loadSdk();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-autoload-'));
  const ws = path.join(tmp, 'ws');
  const pkgDir = path.join(tmp, 'local-pkg');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'skills', 'demo-skill'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@probe/local-pkg', version: '0.1.0',
    pi: { skills: ['skills/demo-skill'] },
  }));
  fs.writeFileSync(path.join(pkgDir, 'skills', 'demo-skill', 'SKILL.md'), '# Demo Skill\n\nProbe skill.\n');
  const agentDir = TEST_AGENT_DIR;
  const makeManager = () => {
    const mgr = sdk.SettingsManager.create(ws, agentDir);
    return { mgr, pm: new sdk.DefaultPackageManager({ cwd: ws, agentDir, settingsManager: mgr, commandOutput: 'capture' }) };
  };

  // Enabled: install, resolve() sees the package skill.
  let { mgr, pm } = makeManager();
  await pm.installAndPersist(pkgDir);
  const source = pm.listConfiguredPackages()[0].source;
  let resolved = await pm.resolve(async () => 'skip');
  assert.equal(resolved.skills.filter((s) => s.metadata.origin === 'package').length, 1);
  assert.equal(resolved.skills[0].enabled, true);
  assert.equal(pm.listConfiguredPackages()[0].filtered, false);

  // Disable: rewrite the packages setting entry with autoload:false, flush.
  mgr.setPackages([{ source, autoload: false }]);
  await mgr.flush();

  // A fresh manager reads the disabled entry back; resolve() now
  // contributes zero resources for the package, and the list row reports
  // filtered:true (the observable disabled signal).
  ({ mgr, pm } = makeManager());
  assert.deepEqual(mgr.getPackages(), [{ source, autoload: false }]);
  assert.equal(pm.listConfiguredPackages()[0].filtered, true);
  resolved = await pm.resolve(async () => 'skip');
  assert.equal(resolved.skills.filter((s) => s.metadata.origin === 'package').length, 0);
  assert.deepEqual(resolved.installFailures ?? [], [], 'disabled package must not surface as an install failure');

  // Re-enable: back to the plain string form, flush; the skill returns.
  mgr.setPackages([source]);
  await mgr.flush();
  ({ mgr, pm } = makeManager());
  assert.deepEqual(mgr.getPackages(), [source]);
  assert.equal(pm.listConfiguredPackages()[0].filtered, false);
  resolved = await pm.resolve(async () => 'skip');
  assert.equal(resolved.skills.filter((s) => s.metadata.origin === 'package').length, 1);
  assert.equal(resolved.skills[0].enabled, true);
});
