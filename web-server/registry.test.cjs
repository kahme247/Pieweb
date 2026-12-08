'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const registry = require('./registry.cjs');

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-reg-')); }

test('registry: add/list/rename/pin/order survive a reload', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'workspaces.json');
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-ws-'));
  const reg = registry.loadRegistry(file);
  const a = registry.addWorkspace(reg, { path: wsDir });
  assert.equal(a.name, path.basename(wsDir));
  assert.equal(typeof a.id, 'string');
  assert.equal(reg.defaultWorkspaceId, a.id);
  const wsDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-ws-'));
  const b = registry.addWorkspace(reg, { path: wsDir2, name: 'Second' });
  registry.renameWorkspace(reg, a.id, 'Renamed');
  registry.setPinned(reg, b.id, true);
  registry.reorderWorkspaces(reg, [b.id, a.id]);
  registry.saveRegistry(reg, file);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'registry file must be mode 0600');
  const reloaded = registry.loadRegistry(file);
  assert.deepEqual(reloaded.workspaces.map((w) => w.id), [b.id, a.id]);
  assert.equal(reloaded.workspaces[1].name, 'Renamed');
  assert.equal(reloaded.workspaces[0].pinned, true);
  assert.equal(reloaded.defaultWorkspaceId, a.id, 'default survives reorder');
});

test('registry: duplicate path -> 409, bad path -> 400, unknown id -> 404', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'workspaces.json');
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-ws-'));
  const reg = registry.loadRegistry(file);
  registry.addWorkspace(reg, { path: wsDir });
  assert.throws(() => registry.addWorkspace(reg, { path: wsDir }), (e) => e.status === 409);
  assert.throws(() => registry.addWorkspace(reg, { path: '/nonexistent-xyz' }), (e) => e.status === 400);
  assert.throws(() => registry.findWorkspace(reg, 'nope'), (e) => e.status === 404);
  assert.throws(() => registry.reorderWorkspaces(reg, ['only-one']), (e) => e.status === 400);
});

test('registry: last workspace and busy workspace cannot be removed (409), default falls back', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'workspaces.json');
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-ws-'));
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-ws-'));
  const reg = registry.loadRegistry(file);
  const a = registry.addWorkspace(reg, { path: d1 });
  const b = registry.addWorkspace(reg, { path: d2 });
  assert.throws(() => registry.removeWorkspace(reg, a.id, () => true), (e) => e.status === 409);
  const removed = registry.removeWorkspace(reg, a.id, () => false);
  assert.equal(removed.id, a.id);
  assert.equal(reg.defaultWorkspaceId, b.id, 'default falls back to remaining workspace');
  assert.throws(() => registry.removeWorkspace(reg, b.id, () => false), (e) => e.status === 409);
});

test('registry: corrupt file loads empty, browse lists up to 500 sorted dirs', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'workspaces.json');
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(registry.loadRegistry(file).workspaces, []);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-browse-'));
  fs.mkdirSync(path.join(base, 'zeta'));
  fs.mkdirSync(path.join(base, 'alpha'));
  fs.writeFileSync(path.join(base, 'a-file.txt'), 'x');
  const out = registry.browseDirectory(base);
  assert.deepEqual(out.entries.map((e) => e.name), ['alpha', 'zeta']);
  assert.equal(out.parent, path.dirname(base));
});
