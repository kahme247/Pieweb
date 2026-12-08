'use strict';
// Workspace registry. Records live in .runtime/workspaces.json
// (override WEPI_WORKSPACES_FILE), written atomically via temp file + rename
// with mode 0600. Stable UUIDs, defaultWorkspaceId, pin/order support.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

function defaultFile() {
  if (process.env.WEPI_WORKSPACES_FILE) return process.env.WEPI_WORKSPACES_FILE;
  return path.join(__dirname, '..', '.runtime', 'workspaces.json');
}
function err(status, message) { return Object.assign(new Error(message), { status }); }
function emptyRegistry() { return { workspaces: [], defaultWorkspaceId: null }; }

function loadRegistry(file = defaultFile()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || !Array.isArray(raw.workspaces)) return emptyRegistry();
    // Sanitise on load: keep only known fields, drop malformed rows.
    const workspaces = raw.workspaces.filter((w) => w && typeof w.id === 'string' && typeof w.path === 'string')
      .map((w) => ({ id: w.id, name: typeof w.name === 'string' && w.name ? w.name : path.basename(w.path), path: w.path, pinned: w.pinned === true }));
    let defaultWorkspaceId = typeof raw.defaultWorkspaceId === 'string' ? raw.defaultWorkspaceId : null;
    if (defaultWorkspaceId && !workspaces.some((w) => w.id === defaultWorkspaceId)) defaultWorkspaceId = null;
    if (!defaultWorkspaceId && workspaces.length) defaultWorkspaceId = workspaces[0].id;
    return { workspaces, defaultWorkspaceId };
  } catch (e) {
    if (e && e.code === 'ENOENT') return emptyRegistry();
    // Corrupt file: do not invent workspaces; surface as empty and let the
    // caller see the file is unreadable via loadRegistryError if needed.
    return emptyRegistry();
  }
}

function saveRegistry(reg, file = defaultFile()) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  return reg;
}

function validateWorkspacePath(p) {
  if (typeof p !== 'string' || !p.trim()) throw err(400, 'path must be a non-empty string');
  const resolved = path.resolve(p.trim());
  let st;
  try { st = fs.statSync(resolved); } catch { throw err(400, 'path must be an existing directory'); }
  if (!st.isDirectory()) throw err(400, 'path must be an existing directory');
  return resolved;
}

function addWorkspace(reg, input) {
  const p = validateWorkspacePath(input && input.path);
  if (reg.workspaces.some((w) => path.resolve(w.path) === p)) throw err(409, 'workspace already registered');
  const id = crypto.randomUUID();
  const ws = {
    id,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : path.basename(p),
    path: p,
    pinned: input.pinned === true,
  };
  reg.workspaces.push(ws);
  if (!reg.defaultWorkspaceId) reg.defaultWorkspaceId = id;
  return ws;
}

function findWorkspace(reg, id) {
  const ws = reg.workspaces.find((w) => w.id === id);
  if (!ws) throw err(404, 'unknown workspace');
  return ws;
}

function renameWorkspace(reg, id, name) {
  const ws = findWorkspace(reg, id);
  if (typeof name !== 'string' || !name.trim()) throw err(400, 'name must be a non-empty string');
  ws.name = name.trim();
  return ws;
}

function setPinned(reg, id, pinned) {
  const ws = findWorkspace(reg, id);
  ws.pinned = pinned === true;
  return ws;
}

function reorderWorkspaces(reg, order) {
  if (!Array.isArray(order) || order.length !== reg.workspaces.length) {
    throw err(400, 'order must list every workspace id exactly once');
  }
  const seen = new Set(order);
  if (seen.size !== order.length || !order.every((id) => reg.workspaces.some((w) => w.id === id))) {
    throw err(400, 'order must list every workspace id exactly once');
  }
  reg.workspaces.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return reg.workspaces;
}

// Removal: last workspace -> 409, busy workspace -> 409.
// `isBusy` is a caller-supplied predicate; default is never busy.
function removeWorkspace(reg, id, isBusy) {
  const ws = findWorkspace(reg, id);
  if (reg.workspaces.length <= 1) throw err(409, 'cannot remove the last workspace');
  if (typeof isBusy === 'function' && isBusy(ws)) throw err(409, 'cannot remove a busy workspace');
  reg.workspaces = reg.workspaces.filter((w) => w.id !== id);
  if (reg.defaultWorkspaceId === id) reg.defaultWorkspaceId = reg.workspaces.length ? reg.workspaces[0].id : null;
  return ws;
}

// Browse host directories for the add-directory dialog:
// up to 500 sorted child directories; no files are listed.
function browseDirectory(dirPath) {
  const roots = [os.homedir(), path.parse(process.cwd()).root];
  let dir = dirPath;
  if (!dir) return { path: null, parent: null, roots: [...new Set(roots)], entries: [] };
  const resolved = path.resolve(dir);
  let st;
  try { st = fs.statSync(resolved); } catch { throw err(404, 'directory not found'); }
  if (!st.isDirectory()) throw err(400, 'path must be a directory');
  let names;
  try { names = fs.readdirSync(resolved); } catch { throw err(403, 'directory not readable'); }
  const entries = names
    .filter((n) => { try { return fs.statSync(path.join(resolved, n)).isDirectory(); } catch { return false; } })
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 500)
    .map((n) => ({ name: n, path: path.join(resolved, n) }));
  return { path: resolved, parent: path.dirname(resolved) === resolved ? null : path.dirname(resolved), roots: [...new Set(roots)], entries, truncated: names.length > 500 };
}

module.exports = {
  defaultFile, emptyRegistry, loadRegistry, saveRegistry, validateWorkspacePath,
  addWorkspace, findWorkspace, renameWorkspace, setPinned, reorderWorkspaces,
  removeWorkspace, browseDirectory, err,
};
