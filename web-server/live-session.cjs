'use strict';
// Live Pi session helpers. All SDK access goes through the
// bundled @earendil-works/pi-coding-agent 1.10.0 package only; never a global
// `pi` binary. No provider/model is hardcoded and no auth is invented: the
// session is created from Pi defaults so the SDK resolves model/thinking
// itself. On this machine Pi defaults resolve to NO model (no configured
// auth anywhere), so createAgentSession succeeds with placeholder
// model unknown/unknown and a modelFallbackMessage, and a live prompt fails
// with "No API key found for the selected model…" — callers must surface
// that failure via the prompt-return path, never fake a delivery.
// Never read ~/.pi/agent/auth.json or any credential file here; only
// booleans (hasConfiguredAuth) are ever surfaced.
const fs = require('node:fs');
const path = require('node:path');
const { loadSdk } = require('./pi-loader.cjs');
const { sanitizeErrorMessage } = require('./sanitize-error.cjs');

const PLACEHOLDER_MODEL = Object.freeze({ provider: 'unknown', id: 'unknown' });

function redactError(e) {
  const msg = String((e && e.message) || e || 'unknown error');
  // SDK error strings contain no credentials, but they DO contain host
  // filesystem paths (the no-API-key error embeds the
  // bundled SDK's docs/providers.md absolute path). Sanitise first —
  // redactError is the single choke point every server error surface
  // (worker safeError) funnels through — then truncate only for size.
  const clean = sanitizeErrorMessage(msg);
  return clean.length > 2000 ? `${clean.slice(0, 2000)}…` : clean;
}

function modelInfo(model) {
  if (!model || typeof model !== 'object') return { ...PLACEHOLDER_MODEL };
  return {
    provider: typeof model.provider === 'string' ? model.provider : 'unknown',
    id: typeof model.id === 'string' ? model.id : 'unknown',
  };
}

// Queue entries carry images as strings (usually data URLs from the
// composer) or ImageContent objects. The SDK's prompt images are
// { data: <base64>, mimeType }. Convert data URLs; anything else is left
// out of the SDK call (it stays in the queue entry for prompt-return).
function toImageContent(images) {
  const out = [];
  for (const img of Array.isArray(images) ? images : []) {
    if (img && typeof img === 'object' && typeof img.data === 'string') {
      out.push({ data: img.data, mimeType: img.mimeType || 'image/png' });
      continue;
    }
    if (typeof img === 'string') {
      const m = img.match(/^data:([^;,]+)[;,]base64,(.+)$/);
      if (m) out.push({ data: m[2], mimeType: m[1] });
    }
  }
  return out;
}

// Find a saved session's file path via the SDK list (never parses JSONL).
async function findSavedSessionPath(sdk, cwd, sessionId) {
  const sessions = await sdk.SessionManager.list(cwd);
  const found = (sessions || []).find((s) => s && s.id === sessionId);
  return found && found.path ? found.path : null;
}

// Default live-session factory: createAgentSession with NO model/provider/
// thinking overrides, SessionManager.create(cwd) for a workspace worker or
// SessionManager.open(savedPath) for a session-scoped worker. An explicit
// options.sessionManager is used as-is (fork path: a manager built by
// SessionManager.forkFrom / createBranchedSession); an explicit
// options.settingsManager is shared with the worker so settings mutations
// (typed setters + flush) are visible to the live session. Returns
// { session, modelFallbackMessage, method, sessionManager, resourceLoader }.
//
// MCP / BUILTIN EXTENSIONS: createAgentSession on its own
// loads NO builtin extensions — dist/core/sdk.js builds its fallback
// DefaultResourceLoader with no extensionFactories, so mcp.json was never
// read and no mcp__ tool ever appeared. The CLI instead registers its
// builtins (dist/extensions/index.js: builtInExtensions) and passes them
// into createAgentSessionServices, which builds
// new DefaultResourceLoader({ ...resourceLoaderOptions, cwd, agentDir,
// settingsManager }) and awaits reload(). This factory does the same,
// with the three builtins the CLI registers that matter to a session
// (codemode, tool-search, mcp — all default options, no custom exposure):
//   const loader = new DefaultResourceLoader({ cwd, agentDir,
//     settingsManager, extensionFactories: [
//       { name: 'codemode', factory: createCodemodeExtension(), ... },
//       { name: 'tool-search', factory: createToolSearchExtension(), ... },
//       { name: 'mcp', factory: createMcpExtension(), ... } ] });
//   await loader.reload();
//   createAgentSession({ ..., resourceLoader: loader, ... })
//   await session.bindExtensions({});   // REQUIRED, see below
// DECISION: codemode is the DEFAULT MCP exposure — no
// direct/deferred exposure is set anywhere. Consequence, verified live:
// an MCP tool registers with exposure "deferred" (the SDK maps the
// default "codemode" exposure to deferred: dist/extensions/mcp/tools.js
// maps codemode→deferred, and getMcpToolExposure defaults to "codemode"),
// so getAllTools() lists mcp__<server>__<tool> but getActiveToolNames()
// (the model tool list) does NOT contain it — the model cannot call MCP
// tools directly. The codemode tool IS auto-activated instead
// (autoEnableCodemode, default true), so MCP tools are reachable through
// codemode scripts and through tool search. That "deferred" label is the
// configured behaviour, not a misconfiguration — do not "fix" it.
// bindExtensions({}) is MANDATORY: without it session_start never fires,
// mcp.json is never read and no server connects, even with the extension
// wired in. It must run after createAgentSession and before the worker
// subscribes (the worker subscribes in attachLiveSession).
// AGENTDIR / MCP CONFIG: the MCP extension's default config
// loader ignores the agentDir option — defaultLoadConfig calls
// loadMcpConfig({ agentDir: getAgentDir(), ... }), and getAgentDir()
// reads PI_CODING_AGENT_DIR else ~/.pi/agent. That is safe here because
// the worker's agentDir IS getAgentDir() in the same process (initRuntime
// in pi-loader.cjs), and the supervisor forks workers with an inherited
// env, so the two always agree in production. No env mutation and no
// deep-path loadMcpConfig import (dist/extensions/mcp/config.js is NOT
// exported from the SDK index) — if the worker ever gets an agentDir from
// anywhere other than getAgentDir(), this wiring must be revisited.
// FAILURE MODE: loader.reload() or bindExtensions() throwing fails the
// factory loudly — the caller (worker startLiveSession /
// replaceLiveSession) records liveSessionError and the routes report it;
// nothing is swallowed or faked as a working session.
// options.disabledBuiltinExtensions: builtin names not to load (SDK 1.6.0
// DefaultResourceLoader option — see web-server/disabled-extensions.cjs).
// Read from the persisted wepi-disabled-extensions.json by the worker on
// every start/replace; takes effect for the session built here.
async function createDefaultLiveSession({ cwd, agentDir, sessionId, requireExisting = false, sessionManager: providedManager, settingsManager, method: methodOverride, disabledBuiltinExtensions }) {
  const sdk = await loadSdk();
  let sessionManager = providedManager || null;
  let method = methodOverride || null;
  if (!sessionManager && sessionId) {
    const savedPath = await findSavedSessionPath(sdk, cwd, sessionId).catch(() => null);
    if (savedPath) {
      sessionManager = sdk.SessionManager.open(savedPath, undefined, cwd);
      method = 'createAgentSession+SessionManager.open';
    } else if (requireExisting) {
      throw Object.assign(new Error(`unknown session ${sessionId}`), { status: 404 });
    }
  }
  if (!sessionManager) {
    sessionManager = sdk.SessionManager.create(cwd);
    method = method || 'createAgentSession+SessionManager.create';
  }
  // Builtin extensions (see the block comment above): the three CLI
  // builtins, default options, no custom exposure. All three are required
  // for default exposure to be usable — MCP-only would register tools
  // nothing can call. Fail loudly if the pinned SDK ever drops one.
  for (const name of ['DefaultResourceLoader', 'createCodemodeExtension', 'createToolSearchExtension', 'createMcpExtension']) {
    if (typeof sdk[name] !== 'function') {
      throw new Error(`bundled Pi SDK is missing required export ${name} for builtin extension wiring`);
    }
  }
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir,
    ...(settingsManager ? { settingsManager } : {}),
    // Disabled builtins (persisted by the Extensions page): the SDK
    // filters builtin:<name> paths out before loading, so a disabled
    // builtin never appears in getExtensions() for this session.
    ...(Array.isArray(disabledBuiltinExtensions) && disabledBuiltinExtensions.length
      ? { disabledBuiltinExtensions } : {}),
    extensionFactories: [
      { name: 'codemode', factory: sdk.createCodemodeExtension(), replaceable: true, builtin: true },
      { name: 'tool-search', factory: sdk.createToolSearchExtension(), replaceable: true, builtin: true },
      { name: 'mcp', factory: sdk.createMcpExtension(), replaceable: true, builtin: true },
    ],
  });
  await resourceLoader.reload();
  const result = await sdk.createAgentSession({
    cwd, agentDir, sessionManager, resourceLoader,
    ...(settingsManager ? { settingsManager } : {}),
  });
  // REQUIRED: without bindExtensions({}) session_start never fires and
  // the MCP extension never reads mcp.json or connects any server.
  if (typeof result.session.bindExtensions !== 'function') {
    throw new Error('AgentSession.bindExtensions is not available in SDK 1.10.0; builtin extensions cannot start');
  }
  await result.session.bindExtensions({});
  return {
    session: result.session,
    // modelFallbackMessage is SDK text too ("No models available. Use
    // /login… See: <absolute docs path>") — sanitise at the source so
    // every surface that renders it (/api/info, /api/state, SSE
    // session_changed, /api/model) never sees a host path.
    modelFallbackMessage: result.modelFallbackMessage
      ? sanitizeErrorMessage(result.modelFallbackMessage) : null,
    method,
    sessionManager,
    resourceLoader,
  };
}

// Dispose a live session AND the MCP stdio children it spawned.
//
// ROOT CAUSE (SDK 1.6.0, verified in the bundled dist): AgentSession.
// dispose() NEVER emits `session_shutdown` — dist/core/agent-session.js
// :1074 only aborts the agent/run state, invalidates the extension
// runner and disconnects. The MCP extension's teardown lives entirely
// in its `session_shutdown` handler (dist/extensions/mcp/index.js:1112),
// which closes every server connection; each connection's close()
// (dist/extensions/mcp/runtime.js) closes the MCP client, whose
// transport close() (@earendil-works/pi-mcp/dist/transports/stdio.js)
// closes the child's stdin, then SIGTERMs and SIGKILLs the child's
// process group (stdin grace 500ms, kill after +2000ms). So a bare
// session.dispose() leaves every stdio MCP server alive as an orphan —
// the test process hung at exit with the echo server still running,
// and a killed worker left its MCP children behind.
// The SDK's own full teardown is AgentSessionRuntime.dispose()
// (dist/core/agent-session-runtime.js:331): abort, emit
// session_shutdown {reason:'quit'}, session.dispose(). But
// createAgentSession returns NO runtime — only { session,
// extensionsResult, modelFallbackMessage } (dist/core/sdk.js) — so the
// worker reproduces those three steps here, through the session's
// PUBLIC extensionRunner getter (dist/core/agent-session.js:3747;
// ExtensionRunner.emit awaits each handler in turn and swallows
// handler errors via emitError, so a failing extension cannot block
// disposal). The emit is capped: a hung handler must not stall a
// worker replace/shutdown forever — on timeout disposal still
// proceeds to session.dispose(), and the MCP close promises already
// in flight keep running to the child kill. Never throws: every step
// is guarded, so callers can dispose unconditionally (including fake
// sessions in tests, which have no extensionRunner at all).
async function disposeLiveSession(session, { timeoutMs = 5000 } = {}) {
  if (!session) return;
  try { if (typeof session.abort === 'function') await session.abort(); } catch {}
  try {
    const runner = session.extensionRunner;
    if (runner && typeof runner.hasHandlers === 'function'
        && typeof runner.emit === 'function'
        && runner.hasHandlers('session_shutdown')) {
      const emitted = runner.emit({ type: 'session_shutdown', reason: 'quit' });
      if (timeoutMs && timeoutMs > 0) {
        await Promise.race([
          emitted,
          new Promise((resolve) => setTimeout(resolve, timeoutMs)),
        ]);
      } else {
        await emitted;
      }
    }
  } catch {}
  try { if (typeof session.dispose === 'function') session.dispose(); } catch {}
}

// Lazily create a ModelRuntime for provider/model listing. refreshOnCreate
// is off so this does not do a network catalog refresh at call time; the
// static catalog + local auth state is what /api/providers and /api/model
// report. Returns null on failure (callers report an honest empty list).
async function createModelRuntime() {
  const sdk = await loadSdk();
  if (!sdk.ModelRuntime || typeof sdk.ModelRuntime.create !== 'function') return null;
  return sdk.ModelRuntime.create({ refreshOnCreate: false });
}

// Resolve the shipped settings schema JSON bundled with the SDK package.
// The SettingsSchema type is NOT re-exported from the SDK index, so the
// JSON file is the source of truth. SettingsManager exposes no layout API,
// so layout is always null here and the client falls back to its built-in
// SETTINGS_GROUPS (see worker /api/settings/schema).
function loadSettingsSchema() {
  try {
    let dir = __dirname;
    for (let i = 0; i < 6; i++) {
      const cand = path.join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'schemas', 'settings.schema.json');
      if (fs.existsSync(cand)) {
        return { schema: JSON.parse(fs.readFileSync(cand, 'utf8')), source: 'sdk-bundled', path: cand };
      }
      dir = path.dirname(dir);
    }
  } catch (e) {
    return { schema: null, source: 'unavailable', error: redactError(e) };
  }
  return { schema: null, source: 'unavailable', error: 'settings.schema.json not found in bundled SDK' };
}

module.exports = {
  PLACEHOLDER_MODEL, redactError, modelInfo, toImageContent,
  findSavedSessionPath, createDefaultLiveSession, disposeLiveSession, createModelRuntime, loadSettingsSchema,
};
