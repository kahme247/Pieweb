'use strict';
// Pi SDK loader. Pinned @earendil-works/pi-coding-agent 1.10.0,
// bundled only, never a global pi CLI. Read ONLY the public docs shipped
// with the package (docs/sdk.md, docs/rpc.md, docs/session-format.md) plus
// package.json exports ("." and "./rpc-entry") and dist/index.d.ts.
// The SDK is ESM-only; load it with dynamic import and record at runtime
// exactly which exports exist. Do NOT invent SDK method names or session
// JSONL formats — session JSONL was not verified against the SDK; the only
// session-surface claims made here are the ones probed below and in the
// shipped docs: createAgentSession, SessionManager (create/open/
// continueRecent/inMemory/list), getAgentDir, VERSION.
const fs = require('node:fs');
const path = require('node:path');

let cachedProbe = null;
function probe() {
  if (cachedProbe) return cachedProbe;
  try {
    let dir = __dirname;
    let pkgPath = null;
    for (let i = 0; i < 6 && !pkgPath; i++) {
      const cand = path.join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json');
      if (fs.existsSync(cand)) pkgPath = cand;
      dir = path.dirname(dir);
    }
    if (!pkgPath) throw new Error('bundled Pi SDK package.json not found under node_modules');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    cachedProbe = { available: true, version: pkg.version, name: pkg.name, exports: Object.keys(pkg.exports || {}), packagePath: pkgPath };
  } catch (e) {
    cachedProbe = { available: false, version: null, error: String(e.message || e) };
  }
  return cachedProbe;
}

let cachedSdk = null;
let cachedSdkInfo = null;
async function loadSdk() {
  if (cachedSdk) return cachedSdk;
  // Dynamic import: the package is ESM-only ("type": "module", no "require"
  // export condition). Importing by bare specifier resolves the bundled copy
  // under this project's node_modules; there is no global fallback anywhere.
  cachedSdk = await import('@earendil-works/pi-coding-agent');
  return cachedSdk;
}

// Runtime probe of the live export surface. Returns what is actually
// available — callers must not assume an export exists without checking here.
async function probeSdk() {
  if (cachedSdkInfo) return cachedSdkInfo;
  const info = probe();
  if (!info.available) { cachedSdkInfo = { ...info, runtimeExports: [] }; return cachedSdkInfo; }
  const mod = await loadSdk();
  const runtimeExports = Object.keys(mod).sort();
  const has = {};
  for (const name of ['createAgentSession', 'createAgentSessionRuntime', 'SessionManager', 'AgentSessionRuntime', 'getAgentDir', 'VERSION', 'RpcClient', 'SettingsManager', 'DefaultResourceLoader', 'createCodemodeExtension', 'createMcpExtension', 'createToolSearchExtension', 'parseSessionEntries', 'SessionManager']) {
    has[name] = typeof mod[name] !== 'undefined';
  }
  cachedSdkInfo = {
    available: true,
    version: mod.VERSION || info.version,
    name: info.name,
    exports: info.exports,
    runtimeExports,
    has,
    // Verified at runtime against SDK 1.6.0: createAgentSession,
    // SessionManager, getAgentDir and VERSION all present.
    // SessionManager.list/create/open/continueRecent/
    // inMemory are documented in docs/sdk.md + examples/sdk/11-sessions.ts.
  };
  return cachedSdkInfo;
}

// Validate the SDK enough to start a worker. This does NOT create a live
// session and does NOT call createAgentSession: session creation, model
// selection and prompting are not yet wired (see worker.cjs), and calling
// them at startup would need provider credentials and could hang the boot.
// Init succeeds when the bundled package loads and the exports the worker
// depends on (getAgentDir, SessionManager) are present.
async function initRuntime({ cwd } = {}) {
  const info = await probeSdk();
  if (!info.available) throw new Error('bundled Pi SDK unavailable — no global fallback');
  if (!info.has.getAgentDir || !info.has.SessionManager) {
    throw new Error('bundled Pi SDK is missing required exports (getAgentDir/SessionManager)');
  }
  const mod = await loadSdk();
  let agentDir = null;
  try { agentDir = mod.getAgentDir(); } catch (e) { throw new Error(`getAgentDir() failed: ${e.message}`); }
  return { sdk: mod, version: info.version, exports: info.runtimeExports, has: info.has, agentDir, cwd: cwd || process.cwd() };
}

module.exports = { probe, loadSdk, probeSdk, initRuntime };
