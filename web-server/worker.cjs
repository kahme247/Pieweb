'use strict';
// Workspace worker child. Forked by the supervisor with
// WEPI_WORKSPACE_CHILD=1, WEPI_CWD set to the workspace root, an IPC channel.
// Binds an ephemeral loopback port and sends { type: 'ready', port } ONLY
// after PiRuntime init succeeds (bundled SDK loads, required exports present,
// agent dir resolves). A startup failure sends `runtime-error` and exits —
// no fallback to a global pi CLI.
//
// LIVE SESSION: the worker creates ONE
// live AgentSession from Pi defaults — createAgentSession({cwd, agentDir,
// sessionManager, resourceLoader}) with NO model/provider/thinking
// overrides — ASYNCHRONOUSLY in the background AFTER 'ready' is sent,
// because SDK startup takes ~60s and the worker startup deadline is 30s. The resourceLoader is a DefaultResourceLoader built in
// createDefaultLiveSession with the three CLI builtin extension factories
// (codemode, tool-search, mcp — default options, no custom exposure) and
// the session is started with bindExtensions({}) — without that call
// session_start never fires and mcp.json is never read. With the default
// codemode exposure the model does NOT see MCP tools directly
// (getAllTools() lists them as "deferred", getActiveToolNames() omits
// them); they are reachable via the auto-activated codemode tool and tool
// search. 'ready' and prompt-queueing never block on it.
// When the session is ready the worker broadcasts session_changed (with
// modelFallbackMessage) and drains the durable queue in order. On this
// machine Pi defaults resolve to NO model (no configured auth), so the
// session carries placeholder model unknown/unknown, thinkingLevel "off",
// and modelFallbackMessage "No models available. Use /login…"; a live
// prompt then fails with "No API key found for the selected model…" and the
// queue entry is returned to the composer via a prompt_return broadcast —
// never faked as delivered, never retried in a loop.
// No provider/model is hardcoded and no auth is invented anywhere here.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { probeSdk, initRuntime, loadSdk } = require('./pi-loader.cjs');
const {
  PLACEHOLDER_MODEL, redactError, modelInfo, toImageContent,
  createDefaultLiveSession, disposeLiveSession, createModelRuntime, loadSettingsSchema,
} = require('./live-session.cjs');
const { sanitizeErrorMessage } = require('./sanitize-error.cjs');
const { projectUiMessages } = require('./ui-messages.cjs');
const {
  validateWebKey, planSdkSetting, loadSchemaOrNull,
} = require('./settings.cjs');
const queue = require('./queue.cjs');
const { formatFrame, SseHub } = require('./sse.cjs');
const {
  KNOWN_BUILTINS, BUILTIN_ORDER, readDisabledExtensions, writeDisabledExtensions,
} = require('./disabled-extensions.cjs');

const BODY_CAP = 16 * 1024 * 1024; // child API bodies capped at 16 MiB
const NOT_IMPLEMENTED = 'not implemented';
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];

function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function notImplemented(res, what) { return json(res, 501, { error: `${NOT_IMPLEMENTED}: ${what}` }); }
function readBytes(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= cap) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > cap) return reject(Object.assign(new Error('body too large'), { status: 413 }));
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', () => reject(new Error('request aborted')));
    req.on('error', reject);
  });
}
async function readBody(req, cap = BODY_CAP) {
  const bytes = await readBytes(req, cap);
  if (!bytes.length) return {};
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

function settingsPathFor({ sessionId }) {
  const runtimeDir = process.env.WEPI_RUNTIME_DIR || path.join(__dirname, '..', '.runtime');
  if (sessionId) return path.join(runtimeDir, 'session-panes', `session-${sessionId}`, 'web-settings.json');
  return path.join(runtimeDir, 'web-settings.json');
}
function seedSettingsFile(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) {
      // Seed a per-pane copy from the workspace file, else an empty object.
      // Exclusive create so two workers never race on the same file.
      const workspaceFile = path.join(path.dirname(path.dirname(file)), 'web-settings.json');
      let seed = '{}';
      try { if (fs.existsSync(workspaceFile)) seed = fs.readFileSync(workspaceFile, 'utf8'); } catch {}
      try { fs.writeFileSync(file, seed, { flag: 'wx', mode: 0o600 }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return {}; }
}

// Strip an error to a safe, short message for HTTP/SSE surfaces.
function safeError(e) { return redactError(e); }

function createWorkerApp(opts) {
  const cwd = opts.cwd || process.cwd();
  const key = opts.key || 'unknown';
  const sessionId = opts.sessionId || null;
  const sdkInfo = opts.sdkInfo;
  const agentDir = opts.agentDir;
  const send = opts.send || null; // IPC send to supervisor, or null (standalone/test)
  const createSession = opts.createSession || null; // injected factory (tests) or null = real SDK factory
  const modelRuntimeFactory = opts.modelRuntimeFactory || null;
  const state = {
    cwd, key, sessionId, sdkInfo, agentDir,
    streaming: false,
    model: { ...PLACEHOLDER_MODEL }, thinkingLevel: 'off',
    modelFallbackMessage: null,
    liveSession: null, liveSessionReady: false, liveSessionError: null,
    liveSessionId: null, sessionMethod: null, liveSessionReadyPromise: null,
    availableModels: [],
    // Cached model list for the session snapshot: the Composer's model
    // picker, tools popover and context inspector all read session.models /
    // session.tools / session.context, but sessionSnapshot() never carried
    // them — every popover was permanently empty. Models are async
    // (ModelRuntime), so they are cached here and refreshed when the live
    // session attaches; tools/context are cheap sync getters read fresh
    // in sessionSnapshot() itself.
    settings: {}, settingsFile: settingsPathFor({ sessionId }),
    settingsManager: opts.settingsManager || null,
    settingsManagerFactory: opts.settingsManagerFactory || null,
    claims: new Set(sessionId ? [sessionId] : []),
    // Stale-pane guard: one worker per session key, one
    // claim per session. The live session this worker held BEFORE the
    // current one (fork/open target): a transfer-out switches back to it
    // so the workspace worker stops owning a session a pane now owns.
    previousLiveSessionId: null,
    // A transfer-out that arrived while streaming: honoured when the turn
    // ends (agent_end/agent_settled), never by interrupting the turn.
    pendingTransferOut: null,
    // `mtimeMs:size` of the live session file at the last load, so a
    // session-pane worker can tell (cheaply) whether another worker has
    // appended to the file since it loaded it.
    sessionFileStat: null,
    pendingExtensionUi: [],
    pendingQueue: new Map(),
    sse: new SseHub(),
    inFlight: 0,
    terminals: new Map(),
    bashTerminalId: null,
    draining: false,
    deliveryChain: Promise.resolve(),
    shuttingDown: false,
    // Monotonic prompt sequence: each prompt POST bumps
    // promptSeq and records the entry id; a return for an entry that is
    // no longer the latest must not overwrite newer composer state.
    promptSeq: 0,
    postedSeq: new Map(),
  };
  state.settings = seedSettingsFile(state.settingsFile);

  function broadcast(frame) { state.sse.broadcastAll(frame); }

  // Single broadcast point for full session snapshots (perf: a model turn
  // used to send session_changed 3x — agent_start, agent_end and
  // agent_settled each broadcast a full snapshot, and the last two are
  // byte-identical). Sends the snapshot only when it actually changed
  // since the last one sent: an identical snapshot is a repeat, not a
  // real change, so it is dropped. An error-bearing frame is always sent
  // (an error is a real change even if the snapshot matches).
  // Callers with nothing new to report must not call this at all — the
  // agent_start snapshot is dropped at its call site instead: it carries
  // no new messages (user+assistant messages only appear at turn end)
  // and only streaming=true, which the client already sets from the
  // agent_start frame itself (PaneDocument.svelte).
  let lastSessionChangedJson = null;
  function broadcastSessionChanged(extra) {
    const frame = { type: 'session_changed', session: sessionSnapshot() };
    if (extra && extra.error !== undefined) frame.error = extra.error;
    let json = null;
    try { json = JSON.stringify(frame.session); } catch { json = null; }
    if (json !== null && !frame.error && json === lastSessionChangedJson) return false;
    lastSessionChangedJson = json;
    broadcast(frame);
    return true;
  }
  function sessionSnapshot() {
    // messages: the live session's AgentMessage[] projected into the
    // Transcript UI shape. Previously the
    // snapshot carried no messages at all, so a saved session opened in
    // a pane rendered an empty transcript. Guarded: a mapping failure
    // must never break the snapshot.
    let messages = [];
    try {
      const m = state.liveSession && state.liveSession.messages;
      if (Array.isArray(m)) messages = projectUiMessages(m);
    } catch { messages = []; }
    // Forked session: the SDK stores the parent in the session
    // manager header (parentSession = source file path, or a bare id for a
    // fresh-session fork). Project it as forkedFrom so the Transcript
    // renders the banner linking to the parent; without this the banner
    // could never appear, since nothing else feeds it. Title is not in
    // the header, so the Transcript falls back to the id.
    let forkedFrom = null;
    try {
      const sm = state.liveSession && state.liveSession.sessionManager;
      const header = sm && typeof sm.getHeader === 'function' ? sm.getHeader() : null;
      const parent = header && typeof header.parentSession === 'string' ? header.parentSession : null;
      if (parent) {
        // Parent is a session file path (<ISO-timestamp>_<uuid>.jsonl) or a
        // bare id (fresh-session fork). The id is the trailing UUID.
        const m = parent.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        const id = m ? m[1] : parent.split(/[\\/]/).pop().replace(/\.jsonl$/, '').replace(/^.*_/, '');
        const selfId = state.liveSessionId || sessionId;
        if (id && id !== selfId) forkedFrom = { id };
      }
    } catch { forkedFrom = null; }
    // The Composer reads session.models / session.tools / session.context
    // for its model picker, Session tools popover and context inspector —
    // previously sessionSnapshot() carried none of them, so all three
    // popovers were permanently empty ("No models available" even with a
    // live model). Tools/context are cheap sync getters read fresh here;
    // models are async and come from the cached refreshAvailableModels().
    let snapshotTools = [];
    try {
      const live = state.liveSession;
      if (live && typeof live.getAllTools === 'function') {
        snapshotTools = (live.getAllTools() || [])
          .map((t) => ({ name: t.name, description: t.description || null }))
          .filter((t) => t.name);
      }
    } catch { snapshotTools = []; }
    let snapshotContext = null;
    try {
      const live = state.liveSession;
      if (live && typeof live.getContextUsage === 'function') {
        const u = live.getContextUsage();
        if (u) {
          // The SDK shape is {tokens, contextWindow, percent}; the
          // Composer reads {used, total, messageCount, imageCount,
          // toolCount}, so project it here (the client never calls
          // /api/context — this snapshot field is its only source).
          let toolCount = 0;
          try { toolCount = typeof live.getActiveToolNames === 'function' ? (live.getActiveToolNames() || []).length : 0; } catch { toolCount = 0; }
          snapshotContext = {
            used: u.tokens ?? 0, total: u.contextWindow ?? 0,
            messageCount: messageCount() ?? 0, imageCount: 0, toolCount,
          };
        }
      }
    } catch { snapshotContext = null; }
    return {
      id: state.liveSessionId || sessionId, cwd, streaming: state.streaming,
      model: state.model, thinkingLevel: state.thinkingLevel,
      modelFallbackMessage: state.modelFallbackMessage,
      liveSessionReady: state.liveSessionReady,
      messages, forkedFrom,
      models: state.availableModels || [], tools: snapshotTools, context: snapshotContext,
    };
  }

  // Queue writes go through the supervisor over IPC when available, so pane
  // workers cannot overwrite each other; direct file write is the
  // fallback when there is no supervisor (tests / standalone child).
  function queueOp(op, payload) {
    // A dead IPC channel (supervisor SIGKILLed mid-drain) must fall back
    // to the direct file write, not crash the worker: process.send()
    // fails with EPIPE as an async 'error' event on the process, which no
    // try/catch around send() can catch — a worker died with an
    // unhandled EPIPE during a supervisor restart instead of letting
    // the fresh worker redrain the entry.
    if (send && typeof process.connected === 'boolean' && !process.connected) {
      return Promise.resolve(queueFallback(op, payload));
    }
    if (send) {
      const requestId = crypto.randomUUID();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          state.pendingQueue.delete(requestId);
          resolve(queueFallback(op, payload));
        }, 5000);
        state.pendingQueue.set(requestId, (msg) => { clearTimeout(timer); resolve(msg); });
        try { send({ type: `queue-${op}`, requestId, agentDir, ...payload }); }
        catch { clearTimeout(timer); state.pendingQueue.delete(requestId); resolve(queueFallback(op, payload)); }
      });
    }
    return Promise.resolve(queueFallback(op, payload));
  }
  async function queueFallback(op, payload) {
    try {
      if (op === 'enqueue') return { ok: true, entry: await queue.enqueue(agentDir, payload.entry) };
      if (op === 'remove') return { ok: true, entries: await queue.removeEntry(agentDir, payload.id) };
      if (op === 'clear') return { ok: true, ...(await queue.clearQueue(agentDir)) };
      if (op === 'list') return { ok: true, entries: queue.loadQueueSync(agentDir) };
      return { ok: false, error: `unknown queue op ${op}` };
    } catch (e) { return { ok: false, error: sanitizeErrorMessage(e.message || e) }; }
  }
  function handleQueueAck(msg) {
    const pending = msg && state.pendingQueue.get(msg.requestId);
    if (pending) { state.pendingQueue.delete(msg.requestId); pending(msg); }
  }

  // Supervisor claim bookkeeping: the supervisor's
  // sessionOwners map is the single source of truth for which worker
  // owns a session. This worker tells it when it adopts a live session
  // (claim) and when it gives one up (release), so a fork that adopts a
  // session in the workspace worker is VISIBLE to the supervisor — the
  // fork id was only added to this worker's local `claims` set before,
  // and never sent anything, so the supervisor never saw the conflict.
  // Best-effort IPC: a dead channel (supervisor restarting) must never
  // break session attach/detach, and tests run with send === null.
  function notifySupervisor(msg) {
    if (!send) return;
    try {
      if (typeof process.connected === 'boolean' && !process.connected) return;
      send(msg);
    } catch { /* supervisor gone; claims are re-established on restart */ }
  }
  function notifyClaim(id) {
    if (!id) return;
    state.claims.add(id);
    notifySupervisor({ type: 'claim', sessionId: id, pane: key });
  }
  function notifyRelease(id) {
    if (!id) return;
    state.claims.delete(id);
    notifySupervisor({ type: 'release', sessionId: id });
  }
  // Tell the supervisor whether a turn is running, so its idle-release
  // check (scheduleReleaseCheck) never stops a worker mid-turn. The
  // supervisor already handles this message type; nothing ever sent it,
  // so entry.streaming was always false and the guard was hollow.
  function notifyStatus() {
    notifySupervisor({ type: 'status', streaming: state.streaming });
  }

  // Saved sessions via the VERIFIED SDK call SessionManager.list(cwd)
  // (docs/sdk.md + examples/sdk/11-sessions.ts). Falls back to a plain
  // directory scan of ~/.pi/agent/sessions/<encoded-cwd>/ if the SDK call
  // fails; never parses session JSONL content here.
  async function listSavedSessions() {
    try {
      const mod = await loadSdk();
      const sessions = await mod.SessionManager.list(cwd);
      return {
        source: 'sdk',
        sessions: (sessions || []).map((s) => {
          const out = {};
          for (const k of ['id', 'path', 'firstMessage', 'name', 'timestamp', 'modified', 'cwd', 'parentSessionPath']) if (s[k] !== undefined) out[k] = s[k];
          return out;
        }),
      };
    } catch (e) {
      const encoded = `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') }--`;
      const dir = path.join(agentDir, 'sessions', encoded);
      let sessions = [];
      try {
        sessions = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
          .map((f) => ({ id: f.replace(/^\d+_/, '').replace(/\.jsonl$/, ''), path: path.join(dir, f) }));
      } catch {}
      return { source: 'filesystem', sessions, error: sanitizeErrorMessage(e.message || e) };
    }
  }

  // ---- SettingsManager (shared with the live session) -------------------
  // One manager for the worker: the live session is created with it (so
  // typed-setter mutations are visible to the running session) and the
  // settings routes mutate through it. Created lazily so workers with an
  // injected fake session factory (tests) never load the real SDK for
  // this. Never reads auth.json or any credential file: SettingsManager
  // only reads/writes settings.json (global) and .pi/settings.json.
  async function getSettingsManager() {
    if (state.settingsManager) return state.settingsManager;
    if (state.settingsManagerFactory) {
      try { state.settingsManager = await state.settingsManagerFactory(); } catch { state.settingsManager = null; }
      return state.settingsManager;
    }
    if (createSession) return null; // injected fake factory: no real manager
    if (!agentDir) return null;
    try {
      const sdk = await loadSdk();
      state.settingsManager = sdk.SettingsManager.create(cwd, agentDir);
    } catch { state.settingsManager = null; }
    return state.settingsManager;
  }

  // ---- Skills / prompt templates / MCP servers / packages
  // Probed against SDK 1.6.0: loadSkills IS
  // exported and lists real skills; session.promptTemplates and
  // session.resourceLoader.getSkills()/getPrompts() list what the live
  // session actually loaded; loadPromptTemplates is NOT exported (only the
  // PromptTemplate type), so templates have no standalone path and need a
  // live session; DefaultPackageManager IS exported (listConfiguredPackages
  // + resolve/install/remove/update); loadMcpConfig and McpServerRegistry
  // are NOT exported, so MCP servers still have no live list/status API —
  // the route below reads the documented config source (agentDir/mcp.json
  // + trusted-project .pi/mcp.json) and derives "connected" only from live
  // mcp__ tools. The worker's live
  // session DOES now load the builtin MCP extension (plus codemode and
  // tool-search) — createDefaultLiveSession builds a DefaultResourceLoader
  // with the three CLI builtin factories and calls bindExtensions({}) —
  // so configured servers actually connect. Nothing here is faked: an
  // unlistable source returns an empty list plus an error/note naming the
  // exact SDK reason. No credential or path data is ever returned — only
  // names, descriptions, counts and booleans.
  function withTimeoutMs(promise, ms) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  // Scope of a resource path, for the panel's "scope is always explicit"
  // rule. Derived internally only; the path itself is never returned.
  function scopeOfPath(p) {
    if (!p || typeof p !== 'string') return 'package';
    if (agentDir) {
      const relAgent = path.relative(agentDir, p);
      if (relAgent && !relAgent.startsWith('..') && !path.isAbsolute(relAgent)) return 'user';
    }
    const relCwd = path.relative(cwd, p);
    if (relCwd && !relCwd.startsWith('..') && !path.isAbsolute(relCwd)) return 'project';
    return 'package';
  }

  // Skills: the live session's resourceLoader when ready (what the session
  // actually loaded), else the exported standalone loadSkills().
  async function listSkills() {
    const live = state.liveSession;
    if (live && live.resourceLoader && typeof live.resourceLoader.getSkills === 'function') {
      try {
        const { skills } = live.resourceLoader.getSkills() || {};
        return {
          source: 'live-session',
          skills: (skills || []).map((s) => ({ name: s.name, description: s.description || '', scope: scopeOfPath(s.baseDir) })),
        };
      } catch (e) { return { source: 'live-session', skills: [], error: safeError(e) }; }
    }
    try {
      const sdk = await loadSdk();
      if (!sdk.loadSkills || typeof sdk.loadSkills !== 'function') {
        return { source: 'none', skills: [], error: 'loadSkills is not exported by the SDK (1.10.0)' };
      }
      let skillPaths = [];
      try {
        const manager = await getSettingsManager();
        const configured = manager && typeof manager.getSkillPaths === 'function' ? manager.getSkillPaths() : null;
        if (Array.isArray(configured)) skillPaths = configured.filter((x) => typeof x === 'string');
      } catch {}
      const { skills } = sdk.loadSkills({ cwd, agentDir, skillPaths, includeDefaults: true }) || {};
      return {
        source: 'loadSkills',
        skills: (skills || []).map((s) => ({ name: s.name, description: s.description || '', scope: scopeOfPath(s.baseDir) })),
      };
    } catch (e) { return { source: 'loadSkills', skills: [], error: safeError(e) }; }
  }

  // Prompt templates: only the live session exposes them
  // (session.promptTemplates / resourceLoader.getPrompts()).
  // loadPromptTemplates is NOT exported from the SDK index (only the
  // PromptTemplate type), so without a live session there is no list.
  async function listPromptTemplates() {
    const live = state.liveSession;
    if (!live) {
      return { source: 'none', templates: [], error: 'prompt templates need a live session: loadPromptTemplates is not exported by SDK 1.10.0 (only the PromptTemplate type)' };
    }
    try {
      let templates = null;
      if (Array.isArray(live.promptTemplates)) templates = live.promptTemplates;
      else if (live.resourceLoader && typeof live.resourceLoader.getPrompts === 'function') {
        templates = (live.resourceLoader.getPrompts() || {}).prompts || [];
      }
      return {
        source: 'live-session',
        templates: (templates || []).map((t) => ({ name: t.name, description: t.description || '', scope: scopeOfPath(t.filePath) })),
      };
    } catch (e) { return { source: 'live-session', templates: [], error: safeError(e) }; }
  }

  // MCP servers: no list API is exported (loadMcpConfig and
  // McpServerRegistry are not exported from the SDK index). Read the
  // documented config source instead — agentDir/mcp.json always,
  // cwd/.pi/mcp.json only when the live session reports the project
  // trusted — and merge project over global by name, as loadMcpConfig
  // does. Only name/enabled/description/transport/scope are returned:
  // command, args, env, headers, oauth and auth are never read out.
  // "connected" is derived only from live mcp__<server>__<tool> names;
  // anything else is "unknown" once the session has settled — except
  // while session creation is still in flight, when it is "connecting"
  // (see below) — never a claimed disconnected/failed state
  // the SDK cannot report. The live session loads the
  // builtin MCP extension (createDefaultLiveSession: DefaultResourceLoader
  // with the codemode/tool-search/mcp factories + bindExtensions({})),
  // so a configured server really does connect and its tools appear in
  // getAllTools() — with the default codemode exposure, which the SDK
  // reports as exposure "deferred": the tools are callable via codemode /
  // tool search but NOT in the model's active tool list. Per-server
  // toolCount/exposure are surfaced from the same getAllTools() scan, so
  // the panel can show what each connected server actually exposes.
  function readMcpConfigFile(file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const servers = raw && typeof raw === 'object' && raw.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers : {};
      return { servers, error: null };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { servers: {}, error: null };
      return { servers: {}, error: safeError(e) };
    }
  }
  async function listMcpServers() {
    const global = agentDir ? readMcpConfigFile(path.join(agentDir, 'mcp.json')) : { servers: {}, error: null };
    const merged = new Map();
    for (const [name, config] of Object.entries(global.servers || {})) {
      if (!config || typeof config !== 'object') continue;
      merged.set(name, { name, config, scope: 'global' });
    }
    let projectTrusted = false;
    try {
      const live = state.liveSession;
      if (live && live.extensionRunner && typeof live.extensionRunner.createContext === 'function') {
        const ctx = live.extensionRunner.createContext();
        if (ctx && typeof ctx.isProjectTrusted === 'function') projectTrusted = !!ctx.isProjectTrusted();
      }
    } catch {}
    let projectError = null;
    if (projectTrusted) {
      const project = readMcpConfigFile(path.join(cwd, '.pi', 'mcp.json'));
      projectError = project.error;
      for (const [name, config] of Object.entries(project.servers || {})) {
        if (!config || typeof config !== 'object') continue;
        const prev = merged.get(name);
        if (prev && !('command' in config) && !('url' in config) && !('type' in config)) {
          // Override-only entry: keeps the global transport/credentials and
          // changes only enabled/exposure/toolExposure (config.d.ts).
          const next = { ...prev.config };
          for (const k of ['enabled', 'exposure', 'toolExposure']) if (k in config) next[k] = config[k];
          merged.set(name, { name, config: next, scope: 'project' });
        } else {
          merged.set(name, { name, config, scope: 'project' });
        }
      }
    }
    // Live "connected" signal only: tool names are mcp__<server>__<tool>.
    // Also count each server's tools and record the exposure the SDK
    // reports for them (default codemode exposure reads as "deferred").
    // "connecting": a configured server whose session is still being
    // created (liveSessionReadyPromise pending, not ready, no error) —
    // the ~2s after worker start while the SDK imports and the session
    // binds, during which the route used to say "unknown". It is ONLY
    // that in-flight window: once the session has settled (ready or
    // errored) a server with no mcp__ tools is "unknown" again, because
    // the SDK exposes no connection status to distinguish "still
    // connecting" from "failed to connect" after settle, and reporting
    // "connecting" unbounded would lie about a failed server. The
    // "connected" derivation is untouched (live mcp__ tools only).
    const sessionCreating = !!(state.liveSessionReadyPromise && !state.liveSessionReady && !state.liveSessionError);
    const connected = new Map();
    try {
      const live = state.liveSession;
      const tools = live && typeof live.getAllTools === 'function' ? live.getAllTools() : [];
      for (const t of tools || []) {
        const name = typeof t === 'string' ? t : (t && t.name);
        const m = typeof name === 'string' ? /^mcp__(.+?)__(.+)$/.exec(name) : null;
        if (m) {
          const entry = connected.get(m[1]) || { count: 0, exposure: null };
          entry.count++;
          if (!entry.exposure && t && typeof t.exposure === 'string') entry.exposure = t.exposure;
          connected.set(m[1], entry);
        }
      }
    } catch {}
    const errors = [global.error, projectError].filter(Boolean);
    return {
      servers: [...merged.values()].map(({ name, config, scope }) => ({
        name, scope,
        enabled: config.enabled !== false,
        description: typeof config.description === 'string' ? config.description : '',
        transport: 'url' in config ? 'http' : ('command' in config ? 'stdio' : 'unknown'),
        status: connected.has(name) ? 'connected' : (sessionCreating ? 'connecting' : 'unknown'),
        toolCount: connected.has(name) ? connected.get(name).count : 0,
        exposure: connected.has(name) ? connected.get(name).exposure : null,
      })),
      projectTrusted,
      note: 'MCP servers are read from mcp.json configuration; SDK 1.10.0 exposes no live MCP server list or connection-status API (loadMcpConfig / McpServerRegistry are not exported). The worker session now loads the builtin MCP extension (plus codemode + tool-search) via a DefaultResourceLoader and calls bindExtensions({}), so configured servers connect and "connected" is derived from live mcp__ tools. MCP tools use the default codemode exposure (reported as "deferred"): they are NOT in the model\'s active tool list — reachable via codemode / tool search.',
      ...(errors.length ? { configErrors: errors } : {}),
    };
  }

  async function resolveExtensionResources() {
    const manager = await getSettingsManager();
    const pm = await getPackageManager();
    const resolved = pm && await pm.resolve(async () => 'skip');
    const resources = (resolved?.extensions || []).filter((r) =>
      path.isAbsolute(r.path) && (r.metadata.scope === 'user' || (r.metadata.scope === 'project' && manager.isProjectTrusted()))
    );
    return { manager, resources };
  }

  async function listExtensions(resources) {
    let configError = null;
    if (!resources) {
      try { ({ resources } = await resolveExtensionResources()); }
      catch (e) { configError = safeError(e); resources = []; }
    }
    const disabled = readDisabledExtensions(agentDir);
    const disabledSet = new Set(disabled);
    let loaded = [];
    let live = false;
    let liveError = null;
    try {
      const loader = state.liveSession && state.liveSession.resourceLoader;
      if (loader && typeof loader.getExtensions === 'function') {
        const out = loader.getExtensions();
        if (out && Array.isArray(out.extensions)) { loaded = out.extensions; live = true; }
      }
    } catch (e) { liveError = safeError(e); }
    const byPath = new Map();
    for (const ext of loaded) {
      if (!ext || typeof ext.path !== 'string') continue;
      const p = ext.path;
      const kind = p.startsWith('builtin:') ? 'builtin' : (p.startsWith('<inline:') ? 'inline' : 'path');
      const name = kind === 'builtin' ? p.slice('builtin:'.length)
        : kind === 'inline' ? p.slice('<inline:'.length).replace(/>$/, '') : p;
      byPath.set(p, {
        name, path: p, kind,
        badge: kind === 'builtin' ? 'BUILT-IN' : (kind === 'inline' ? 'INLINE' : 'PATH'),
        enabled: true, loaded: true, canToggle: kind === 'builtin',
        tools: [...(ext.tools instanceof Map ? ext.tools.keys() : [])],
        ...(ext.sourceInfo ? {
          source: typeof ext.sourceInfo.source === 'string' ? ext.sourceInfo.source : '',
          scope: typeof ext.sourceInfo.scope === 'string' ? ext.sourceInfo.scope : '',
          origin: typeof ext.sourceInfo.origin === 'string' ? ext.sourceInfo.origin : '',
        } : {}),
      });
    }
    for (const resource of resources) {
      const { source, scope, origin } = resource.metadata;
      const p = resource.path;
      const row = byPath.get(p);
      byPath.set(p, {
        name: path.basename(p), path: p, kind: 'path', badge: origin === 'package' ? 'Package' : (scope === 'project' ? 'Project' : 'User'),
        enabled: resource.enabled, loaded: !!row, canToggle: true, tools: row?.tools || [], source, scope, origin,
      });
    }
    // Disabled builtins are absent from the live list — re-list them
    // from the persisted set so the page can show (and re-enable) them.
    // A builtin disabled AFTER this session started is still loaded by
    // the running session: its row shows enabled:false (the persisted
    // intent, which the toggle reflects) with loaded:true (it is still
    // in this session until the next start) — never the reverse.
    for (const name of disabled) {
      const p = `builtin:${name}`;
      if (byPath.has(p)) {
        byPath.get(p).enabled = false;
      } else {
        byPath.set(p, {
          name, path: p, kind: 'builtin', badge: 'BUILT-IN',
          enabled: false, loaded: false, canToggle: true, tools: [],
          source: 'builtin', scope: '', origin: '',
        });
      }
    }
    // The three known builtins are ALWAYS listed (they are what the
    // factory wires on every session start): a builtin that was disabled
    // in an earlier session and re-enabled while the current session —
    // which never loaded it — is still running must still appear, as
    // enabled:true / loaded:false, instead of vanishing until the next
    // session start. Without a live session the same fallback is the
    // whole list; any inline/path extension needs a live session to be
    // seen at all.
    for (const name of KNOWN_BUILTINS) {
      const p = `builtin:${name}`;
      if (!byPath.has(p)) {
        byPath.set(p, {
          name, path: p, kind: 'builtin', badge: 'BUILT-IN',
          enabled: !disabledSet.has(name), loaded: false, canToggle: true, tools: [],
          source: 'builtin', scope: '', origin: '',
        });
      }
    }
    const order = (row) => {
      if (row.kind === 'builtin') return BUILTIN_ORDER.indexOf(row.name);
      if (row.kind === 'inline') return 100;
      return 200;
    };
    const extensions = [...byPath.values()].sort((a, b) => (order(a) - order(b)) || a.path.localeCompare(b.path));
    return {
      extensions,
      total: extensions.length,
      enabledCount: extensions.filter((e) => e.enabled).length,
      live,
      disabled,
      ...(liveError || configError ? { liveError: liveError || configError } : {}),
      note: 'Built-in changes apply to new sessions. File and package changes apply on reload or in new sessions. Inline extensions are read-only.',
    };
  }

  async function setConfiguredExtension({ manager, resource, enabled }) {
    const { origin, scope, source, packageRoot } = resource.metadata;
    const project = scope === 'project';
    if (project && !manager.isProjectTrusted()) throw Object.assign(new Error('Trust the project before changing project extensions'), { status: 403 });
    const settings = project ? manager.getProjectSettings() : manager.getGlobalSettings();
    const root = origin === 'package' ? packageRoot : (project ? path.join(cwd, '.pi') : agentDir);
    if (!root) throw new Error('Extension configuration directory is unknown');
    const relative = path.relative(root, resource.path);
    if (origin === 'package' && (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) {
      throw new Error('Extension is outside its package');
    }
    const exact = (p) => path.normalize(path.resolve(root, p));
    const update = (patterns) => [
      ...patterns.filter((p) => !((p.startsWith('+') || p.startsWith('-')) && exact(p.slice(1)) === exact(resource.path))),
      (enabled ? '+' : '-') + relative.split(path.sep).join('/'),
    ];
    if (origin === 'package') {
      const entries = [...(settings.packages || [])];
      const index = entries.findIndex((entry) => (typeof entry === 'string' ? entry : entry.source) === source);
      if (index < 0) throw new Error('Configured package not found');
      const entry = typeof entries[index] === 'string' ? { source: entries[index] } : entries[index];
      // An explicit empty array disabled every extension, not just this one.
      const patterns = entry.extensions?.length === 0 && entry.autoload !== false ? ['!**/*'] : (entry.extensions || []);
      entries[index] = { ...entry, extensions: update(patterns) };
      if (project) manager.setProjectPackages(entries); else manager.setPackages(entries);
    } else {
      const next = update(settings.extensions || []);
      if (project) manager.setProjectExtensionPaths(next); else manager.setExtensionPaths(next);
    }
    await manager.flush();
  }

  // Packages: DefaultPackageManager IS exported. listConfiguredPackages()
  // is the configured list (settings `packages`); resolve(onMissing) with a
  // 'skip' handler resolves resources without installing anything, and its
  // per-resource metadata (origin "package", packageRoot) gives capability
  // counts plus the package.json to read name/version/description from.
  // Installed paths are used only to read that package.json and are never
  // returned. No npm search API exists in the SDK, so Discover stays 501.
  let cachedPackageManager = null;
  async function getPackageManager() {
    if (cachedPackageManager) return cachedPackageManager;
    try {
      const sdk = await loadSdk();
      const manager = await getSettingsManager();
      if (!sdk.DefaultPackageManager || typeof sdk.DefaultPackageManager !== 'function' || !manager) return null;
      // commandOutput 'capture': npm/git output must not leak onto the
      // server's stdout; failures carry the tail of the output instead.
      cachedPackageManager = new sdk.DefaultPackageManager({ cwd, agentDir, settingsManager: manager, commandOutput: 'capture' });
    } catch { cachedPackageManager = null; }
    return cachedPackageManager;
  }
  function packageDisplayName(source, pkgJson) {
    if (pkgJson && typeof pkgJson.name === 'string' && pkgJson.name) return pkgJson.name;
    if (typeof source !== 'string') return 'unknown package';
    if (source.startsWith('npm:')) return source.slice(4);
    if (source.startsWith('git:')) return source.slice(4);
    const base = source.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
    return base || source;
  }
  function readPackageJson(dir) {
    try {
      if (!dir) return null;
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch { return null; }
  }
  async function listPackages({ resolveTimeoutMs = 30000 } = {}) {
    const pm = await getPackageManager();
    if (!pm || typeof pm.listConfiguredPackages !== 'function') {
      return { packages: [], total: 0, error: 'package manager unavailable: DefaultPackageManager or SettingsManager missing in SDK 1.10.0' };
    }
    let configured;
    try { configured = pm.listConfiguredPackages() || []; }
    catch (e) { return { packages: [], total: 0, error: safeError(e) }; }
    let resolved = null;
    let resolveError = null;
    try {
      if (typeof pm.resolve === 'function') {
        resolved = await withTimeoutMs(pm.resolve(async () => 'skip'), resolveTimeoutMs);
        if (!resolved) resolveError = 'package resolution timed out';
      }
    } catch (e) { resolveError = safeError(e); }
    const bySource = new Map();
    if (resolved) {
      for (const kind of ['extensions', 'skills', 'prompts']) {
        for (const r of resolved[kind] || []) {
          const meta = r && r.metadata;
          if (r.enabled === false || !meta || meta.origin !== 'package') continue;
          if (!bySource.has(meta.source)) bySource.set(meta.source, { extensions: 0, skills: 0, prompts: 0, packageRoot: null });
          const entry = bySource.get(meta.source);
          entry[kind]++;
          if (meta.packageRoot) entry.packageRoot = meta.packageRoot;
        }
      }
    }
    const manager = await getSettingsManager();
    const settingsByScope = { user: manager.getGlobalSettings().packages || [], project: manager.getProjectSettings().packages || [] };
    const packages = configured.map((c) => {
      const config = settingsByScope[c.scope]?.find((p) => (typeof p === 'string' ? p : p.source) === c.source);
      const entry = bySource.get(c.source) || null;
      const dir = (entry && entry.packageRoot) || c.installedPath || null;
      const pkgJson = readPackageJson(dir);
      const capabilities = entry ? { extensions: entry.extensions, skills: entry.skills, prompts: entry.prompts } : null;
      const category = capabilities
        ? [['extensions', 'extension'], ['skills', 'skill'], ['prompts', 'prompt']]
          .filter(([k]) => capabilities[k] > 0).map(([, label]) => label).join(' · ') || 'package'
        : 'package';
      return {
        name: packageDisplayName(c.source, pkgJson),
        source: c.source,
        scope: c.scope === 'project' ? 'project' : 'user',
        installed: !!c.installedPath,
        // The SDK marks any object entry as filtered, even with autoload on.
        enabled: config?.autoload !== false,
        version: pkgJson && typeof pkgJson.version === 'string' ? pkgJson.version : null,
        description: pkgJson && typeof pkgJson.description === 'string' ? pkgJson.description : '',
        category, capabilities,
        filtered: !!c.filtered,
      };
    });
    return {
      packages, total: packages.length,
      installFailures: Array.isArray(resolved && resolved.installFailures)
        ? resolved.installFailures.map((f) => ({ source: f.source, scope: f.scope, message: safeError(f.message || 'install failed') }))
        : [],
      capabilitiesAvailable: !!resolved,
      ...(resolveError ? { resolveError } : {}),
    };
  }

  // Atomically persist the web settings file (temp file + rename, 0600).
  function saveWebSettingsFile() {
    const tmp = `${state.settingsFile}.tmp-${process.pid}-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(state.settings, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, state.settingsFile);
  }

  // ---- Session fork / rename (SDK SessionManager) -----------------------
  // Fork uses SessionManager.forkFrom (full-history copy) or, for an
  // entryId, createBranchedSession on a THROWAWAY manager opened from the
  // source file. createBranchedSession MUTATES its manager (probed
  // 2026-11-25: after the call the manager's id/file/leaf are the branch's
  // and later appends land in the branch file), so it must never run on
  // the live session's manager. AgentSessionRuntime.fork() also exists
  // but requires migrating the worker to AgentSessionRuntime; the
  // manager-level fork produces the same persisted result (new id,
  // parentSession header, copied entries) without that migration.
  function userMessageText(entry) {
    const msg = entry && entry.message;
    if (!msg) return '';
    const c = msg.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.filter((p) => p && p.type === 'text').map((p) => p.text || '').join('');
    return '';
  }

  async function buildForkManager(sourcePath, entryId) {
    const sdk = await loadSdk();
    if (!sdk.SessionManager || typeof sdk.SessionManager.forkFrom !== 'function') {
      throw Object.assign(new Error('not implemented: SessionManager.forkFrom is not available in SDK 1.10.0'), { status: 501 });
    }
    const sessionDir = path.dirname(sourcePath);
    if (entryId) {
      const source = sdk.SessionManager.open(sourcePath, sessionDir);
      const entry = source.getEntry(entryId);
      if (!entry) throw Object.assign(new Error(`unknown entry ${entryId}`), { status: 400 });
      if (entry.type !== 'message' || !entry.message || entry.message.role !== 'user') {
        throw Object.assign(new Error('fork entry must be a user message'), { status: 400 });
      }
      const branchedPath = source.createBranchedSession(entryId);
      if (!branchedPath) throw Object.assign(new Error('fork failed: branched session was not persisted'), { status: 502 });
      return sdk.SessionManager.open(branchedPath, sessionDir);
    }
    return sdk.SessionManager.forkFrom(sourcePath, cwd, sessionDir);
  }

  // ---- Transcript (read-only) -------------------------------------------
  // GET /api/sessions/:id/transcript returns the transcript in the
  // Transcript UI shape only: { uiMessages, thinkingLevel, model }.
  // It used to also return the SDK projection's `entries` (each
  // { sourceEntry, messages } — the messages embedded AGAIN inside every
  // entry) and flat `messages`, so the same transcript was sent three
  // times in different shapes (~1 MB for a 150-turn session vs ~238 KB
  // uiMessages-only). Nothing consumes the SDK shapes from this route:
  // the only client reader (PaneDocument.svelte via getTranscript) reads
  // t.uiMessages (+ t.model / t.thinkingLevel), and the fork-messages
  // route reads the manager directly, not this route. So the route now
  // projects once through projectUiMessages() and drops the duplicated
  // shapes entirely — the response is the canonical shape, not a second
  // copy alongside the old one. Read-only: it reads the live session's
  // own manager, or opens a throwaway manager on the saved file; it
  // never calls replaceLiveSession, never claims the session, never
  // writes the file — so it cannot steal a session owned by another
  // worker. For a session owned by another worker the projection is the
  // on-disk snapshot, which may lag in-memory entries not yet flushed
  // (the SDK saves messages on message_end).
  function projectTranscript(manager, session) {
    if (manager && typeof manager.buildSessionProjection === 'function') {
      const p = manager.buildSessionProjection();
      const messages = p.messages || [];
      return {
        uiMessages: projectUiMessages(messages),
        thinkingLevel: p.thinkingLevel || 'off', model: p.model || null,
      };
    }
    // No manager (e.g. an injected session without one): fall back to the
    // live session's in-memory messages.
    const messages = session && Array.isArray(session.messages) ? session.messages : [];
    return {
      uiMessages: projectUiMessages(messages),
      thinkingLevel: (session && typeof session.thinkingLevel === 'string') ? session.thinkingLevel : 'off',
      model: session ? modelInfo(session.model) : null,
    };
  }

  // Resolve a fork/rename target: the live session, else a saved session.
  // Returns { sourceId, sourcePath, isLive } or throws 404.
  async function resolveSessionTarget(targetId) {
    if (state.liveSession && state.liveSessionId === targetId) {
      const file = state.liveSession.sessionFile || null;
      return { sourceId: targetId, sourcePath: file, isLive: true };
    }
    const out = await listSavedSessions();
    const found = out.sessions.find((s) => s.id === targetId);
    if (!found) throw Object.assign(new Error(`unknown session ${targetId}`), { status: 404 });
    return { sourceId: targetId, sourcePath: found.path || null, isLive: false };
  }

  // ---- Live session -----------------------------------------------------
  let unsubscribeSession = null;

  function isSessionStreaming(session) {
    const s = session || state.liveSession;
    if (!s) return false;
    if (typeof s.isStreaming === 'boolean') return s.isStreaming;
    return state.streaming;
  }

  function onSessionEvent(event) {
    if (!event || typeof event !== 'object') return;
    const session = state.liveSession;
    switch (event.type) {
      case 'agent_start':
        state.streaming = true;
        broadcast({ type: 'agent_start' });
        // No session_changed here (perf: 3x/turn): this snapshot carries
        // no new messages and only streaming=true, which the client
        // already sets from the agent_start frame itself. The turn's one
        // snapshot goes out at agent_end (or agent_settled on abort).
        break;
      case 'message_update': {
        const ae = event.assistantMessageEvent || {};
        broadcast({
          type: 'message_update',
          textDelta: ae.type === 'text_delta' ? (ae.delta || ae.text || '') : '',
          eventType: ae.type || null,
        });
        break;
      }
      case 'message_end':
        broadcast({ type: 'message_end' });
        break;
      case 'agent_end':
        state.streaming = false;
        broadcast({ type: 'agent_end' });
        broadcastSessionChanged();
        enqueueDelivery();
        void honourPendingTransferOut();
        break;
      case 'agent_settled':
        state.streaming = false;
        broadcast({ type: 'agent_settled', aborted: !!event.aborted });
        broadcastSessionChanged();
        enqueueDelivery();
        void honourPendingTransferOut();
        break;
      case 'queue_update':
        broadcast({ type: 'queue_update', steering: event.steering || [], followUp: event.followUp || [] });
        break;
      case 'compaction_start':
        broadcast({ type: 'compaction_start', reason: event.reason || null });
        break;
      case 'compaction_end':
        broadcast({ type: 'compaction_end', reason: event.reason || null, aborted: !!event.aborted, error: event.errorMessage ? sanitizeErrorMessage(event.errorMessage) : null });
        break;
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end':
        broadcast({
          type: event.type, toolCallId: event.toolCallId || null, toolName: event.toolName || null,
          isError: !!event.isError, durationMs: event.durationMs ?? null,
        });
        break;
      case 'bash_execution_update':
        // PERF (2026-11-28): deliberately NOT broadcast. runBash's own
        // executeBash chunk callback already broadcasts the identical
        // delta as { type:'bash_chunk', terminalId, delta } for every
        // shell chunk, so forwarding the session event too delivered
        // every chunk twice over SSE (measured: 2 frames per tick, same
        // delta, one with and one without terminalId). Nothing consumes
        // bash_chunk client-side — the turn's output reaches the UI via
        // the snapshot's bashExecution message — so this was pure 2x
        // stream traffic. Terminal runs go through runBash too.
        break;
      case 'thinking_level_changed':
        if (typeof event.level === 'string') state.thinkingLevel = event.level;
        broadcast({ type: 'session_updated', thinkingLevel: state.thinkingLevel });
        break;
      case 'session_info_changed':
        broadcast({ type: 'session_updated', name: event.name ?? null });
        break;
      case 'entry_appended':
        broadcast({ type: 'entry_appended', messageCount: messageCount() });
        break;
      default:
        // Forward anything else verbatim (SDK event types only; no secrets).
        broadcast({ type: event.type || 'session_event' });
        break;
    }
    // A turn starting or ending changes what the supervisor may do with
    // this worker (idle release): report it over IPC.
    if (event.type === 'agent_start' || event.type === 'agent_end' || event.type === 'agent_settled') notifyStatus();
  }

  function messageCount() {
    try {
      const m = state.liveSession && state.liveSession.messages;
      return Array.isArray(m) ? m.length : null;
    } catch { return null; }
  }

  function attachLiveSession(result) {
    if (unsubscribeSession) { try { unsubscribeSession(); } catch {} unsubscribeSession = null; }
    const session = result.session;
    state.liveSession = session;
    state.liveSessionReady = true;
    state.liveSessionError = null;
    // Defence in depth: the factory (real SDK via live-session, or an
    // injected test factory) may hand back raw SDK text; sanitise here so
    // every downstream surface (sessionSnapshot, /api/info, /api/state,
    // /api/model, fork responses) only ever sees clean text.
    state.modelFallbackMessage = result.modelFallbackMessage
      ? sanitizeErrorMessage(result.modelFallbackMessage) : null;
    state.sessionMethod = result.method || null;
    try { state.model = modelInfo(session.model); } catch { state.model = { ...PLACEHOLDER_MODEL }; }
    try { if (typeof session.thinkingLevel === 'string') state.thinkingLevel = session.thinkingLevel; } catch {}
    try {
      const sm = session.sessionManager;
      if (sm && typeof sm.getSessionId === 'function') state.liveSessionId = sm.getSessionId();
    } catch {}
    // Claim the live session with the supervisor and record the
    // session file's stat at load time, so reloadSessionIfStale can tell
    // later whether another worker appended to the file.
    if (state.liveSessionId) notifyClaim(state.liveSessionId);
    state.sessionFileStat = liveSessionFileStat();
    state.streaming = isSessionStreaming(session);
    if (session && typeof session.subscribe === 'function') {
      try { unsubscribeSession = session.subscribe(onSessionEvent) || null; } catch {}
    }
    broadcastSessionChanged();
    void refreshAvailableModels();
    enqueueDelivery();
  }

  // Detach the live session, killing its MCP stdio children too.
  // A bare session.dispose() does NOT stop MCP servers (live-session.cjs
  // disposeLiveSession: the SDK only tears MCP down on the
  // session_shutdown event, which dispose() never emits) — a bare
  // dispose orphaned one stdio child per replaced/killed worker.
  // Async: the
  // emit waits for the MCP close (stdin close, then SIGTERM/SIGKILL),
  // capped at 5s inside disposeLiveSession so a hung server cannot
  // stall a replace/shutdown forever.
  async function detachLiveSession() {
    if (unsubscribeSession) { try { unsubscribeSession(); } catch {} unsubscribeSession = null; }
    const old = state.liveSession;
    const oldId = state.liveSessionId;
    // Release the supervisor claim BEFORE disposing, so the session is
    // free for its next owner while this worker tears the old session
    // down; the supervisor's release is workerKey-guarded, so a
    // claim already transferred to another worker is untouched.
    if (oldId) notifyRelease(oldId);
    state.liveSession = null;
    state.liveSessionReady = false;
    state.liveSessionId = null;
    state.streaming = false;
    await disposeLiveSession(old);
  }

  // The live session's file on disk, if it has one (a fresh session with
  // no user/assistant message yet has no file — the SDK only creates it
  // once the session holds a conversation).
  function liveSessionFile() {
    try {
      const sm = state.liveSession && state.liveSession.sessionManager;
      if (sm && typeof sm.getSessionFile === 'function') return sm.getSessionFile() || null;
    } catch { /* fall through */ }
    try {
      const f = state.liveSession && state.liveSession.sessionFile;
      return typeof f === 'string' && f ? f : null;
    } catch { return null; }
  }
  function liveSessionFileStat() {
    try {
      const file = liveSessionFile();
      if (!file) return null;
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch { return null; }
  }

  // Reload the live session from its file when another worker has
  // appended to it. Session-pane workers only (sessionId set):
  // a workspace worker's live session is its own to write, and the
  // pane worker is the one that goes stale. `session.reload()` does
  // NOT re-read the session file (SDK 1.6.0: it reloads settings,
  // resources and extensions only), and `session.messages` is the
  // agent's in-memory state — so the only honest reload is to dispose
  // the live session and create a fresh AgentSession from the file on
  // disk (replaceLiveSession with requireExisting), which rebuilds the
  // agent state from the file's projection. Cheap path first: the file
  // stat is unchanged in the common case (own appends included — the
  // live manager's entry count moves with the file), and the on-disk
  // entry count is only compared when the stat moved. Never reloads
  // backwards (on-disk <= live), never while streaming, and never when
  // there is no file yet. Returns true when a reload happened.
  async function reloadSessionIfStale() {
    if (!sessionId || !state.liveSession || isSessionStreaming()) return false;
    const file = liveSessionFile();
    if (!file) return false;
    const stat = liveSessionFileStat();
    if (stat && stat === state.sessionFileStat) return false;
    let onDisk = null;
    try {
      const sdk = await loadSdk();
      const tmp = sdk.SessionManager.open(file, path.dirname(file));
      onDisk = typeof tmp.getEntryCount === 'function' ? tmp.getEntryCount() : null;
    } catch { return false; }
    const sm = state.liveSession.sessionManager;
    const liveCount = sm && typeof sm.getEntryCount === 'function' ? sm.getEntryCount() : null;
    if (onDisk === null || liveCount === null || onDisk <= liveCount) {
      state.sessionFileStat = stat;
      return false;
    }
    await replaceLiveSession({ cwd, agentDir, sessionId, requireExisting: true });
    state.sessionFileStat = liveSessionFileStat();
    return true;
  }

  // Switch this worker's live session away from `id` (transfer-out):
  // back to the session it held before adopting `id` (usually the
  // source of a fork), else a fresh session. Used when the supervisor
  // hands the session to a session-pane worker.
  async function switchAwayFromSession(id) {
    const prev = state.previousLiveSessionId && state.previousLiveSessionId !== id
      ? state.previousLiveSessionId : null;
    if (prev) {
      try {
        await replaceLiveSession({ cwd, agentDir, sessionId: prev, requireExisting: true });
        return;
      } catch { /* previous session is gone; fall through to a fresh one */ }
    }
    await replaceLiveSession({ cwd, agentDir, sessionId: null });
  }

  // Supervisor IPC addressed to this worker (runChild delegates here;
  // also the test seam for transfer-out). 'claim'/'release' maintain
  // the local claims set; 'transfer-out' switches the live session away
  // (deferred past a running turn) and always acks, so the supervisor's
  // transfer wait can never hang on a worker that died mid-switch.
  async function handleSupervisorMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'claim' && msg.sessionId) { state.claims.add(msg.sessionId); return; }
    if (msg.type === 'release' && msg.sessionId) { state.claims.delete(msg.sessionId); return; }
    if (msg.type !== 'transfer-out' || !msg.sessionId) return;
    const id = msg.sessionId;
    try {
      if (state.liveSessionId === id && state.liveSession) {
        if (isSessionStreaming()) {
          state.pendingTransferOut = id;
          notifySupervisor({ type: 'transfer-deferred', sessionId: id });
          return;
        }
        await switchAwayFromSession(id);
      }
      notifySupervisor({ type: 'transferred', sessionId: id });
    } catch (e) {
      notifySupervisor({ type: 'transfer-failed', sessionId: id, error: safeError(e) });
    }
  }

  // A transfer-out deferred past a running turn: honour it now that
  // the turn has ended. Runs after the turn-end broadcast so the pane
  // that owns the session has already seen the final snapshot.
  async function honourPendingTransferOut() {
    const id = state.pendingTransferOut;
    if (!id) return;
    state.pendingTransferOut = null;
    if (state.liveSessionId !== id || !state.liveSession) return;
    // The turn-end flag may lag the event: keep the transfer pending
    // rather than dropping it — the next turn end retries it.
    if (isSessionStreaming()) { state.pendingTransferOut = id; return; }
    try {
      await switchAwayFromSession(id);
      notifySupervisor({ type: 'transferred', sessionId: id });
    } catch (e) {
      notifySupervisor({ type: 'transfer-failed', sessionId: id, error: safeError(e) });
    }
  }

  // Create the live session asynchronously. NEVER awaited by 'ready' or by
  // prompt queueing: the caller (runChild / createWorkerApp auto-start)
  // fires this and moves on. Resolves state.liveSessionReadyPromise.
  function startLiveSession() {
    if (state.liveSessionReadyPromise) return state.liveSessionReadyPromise;
    const factory = createSession || createDefaultLiveSession;
    state.liveSessionReadyPromise = (async () => {
      const settingsManager = await getSettingsManager();
      const result = await factory({ cwd, agentDir, sessionId, disabledBuiltinExtensions: readDisabledExtensions(agentDir), ...(settingsManager ? { settingsManager } : {}) });
      if (!result || !result.session) throw new Error('session factory returned no session');
      // Race (found by the bug-1 repro): this factory was fired at
      // worker start, but an open/fork may already have attached a
      // different live session while it was still starting. Attaching
      // the stale result here would silently overwrite the session the
      // user just opened. Dispose it instead; the attached session wins.
      if (state.liveSession && state.liveSession !== result.session) {
        await disposeLiveSession(result.session);
        // The attached session wins; the resolved value is unused by
        // callers (readiness is read off state.liveSessionReady).
        return result;
      }
      attachLiveSession(result);
      return result;
    })().catch((e) => {
      state.liveSessionError = safeError(e);
      state.liveSessionReady = false;
      broadcastSessionChanged({ error: state.liveSessionError });
      throw e;
    });
    return state.liveSessionReadyPromise;
  }

  // Replace the current live session (new/open). Disposes the old one.
  // Method is recorded in state.sessionMethod and in the HTTP response.
  async function replaceLiveSession(factoryArgs) {
    if (isSessionStreaming()) {
      throw Object.assign(new Error('session is streaming'), { status: 409 });
    }
    // Remember the session being replaced: a transfer-out switches back
    // to it instead of stranding the worker on a fresh session.
    if (state.liveSessionId) state.previousLiveSessionId = state.liveSessionId;
    const factory = createSession || createDefaultLiveSession;
    const settingsManager = await getSettingsManager();
    const result = await factory({ ...factoryArgs, disabledBuiltinExtensions: readDisabledExtensions(agentDir), ...(settingsManager ? { settingsManager } : {}) });
    if (!result || !result.session) throw new Error('session factory returned no session');
    await detachLiveSession();
    state.liveSessionReadyPromise = Promise.resolve(result);
    attachLiveSession(result);
    return result;
  }

  // Use the session runtime so providers registered by extensions are visible
  // to the picker and selectable on the same session.
  function getModelRuntime() {
    if (!modelRuntimeFactory && state.liveSession?.modelRuntime) return Promise.resolve(state.liveSession.modelRuntime);
    if (state.modelRuntimePromise) return state.modelRuntimePromise;
    const factory = modelRuntimeFactory || createModelRuntime;
    state.modelRuntimePromise = Promise.resolve()
      .then(() => factory())
      .catch(() => null);
    return state.modelRuntimePromise;
  }
  async function reloadLiveConfig() {
    await state.liveSession.reload();
    const rt = await getModelRuntime();
    if (typeof rt?.refresh === 'function') await rt.refresh({ allowNetwork: false });
    await refreshAvailableModels();
  }
  async function listAvailableModels() {
    try {
      const rt = await getModelRuntime();
      if (!rt || typeof rt.getAvailable !== 'function') return [];
      const models = await rt.getAvailable();
      return (models || []).map((m) => ({ provider: m.provider, id: m.id }));
    } catch { return []; }
  }

  // Refresh the cached model list for the session snapshot and broadcast
  // it. The current session model is always included even if the runtime
  // does not list it (e.g. a custom endpoint with a dummy key) — the
  // picker must at least show the model in use.
  async function refreshAvailableModels() {
    try {
      const session = state.liveSession;
      const available = await listAvailableModels();
      if (state.liveSession !== session) return;
      const mapped = (available || []).map((m) => ({ name: m.id, provider: m.provider }));
      const cur = state.model && state.model.provider !== 'unknown' ? state.model : null;
      if (cur && !mapped.some((m) => m.name === cur.id && m.provider === cur.provider)) {
        mapped.unshift({ name: cur.id, provider: cur.provider });
      }
      state.availableModels = mapped;
      broadcastSessionChanged();
    } catch { /* keep the previous list */ }
  }

  // ---- Prompt delivery --------------------------------------------------
  // Deliver one queue entry to the live session. Returns
  // { delivered, mode, disposition } or throws on a refused/failed send.
  // Streaming entries go through steer()/followUp() (per body.mode,
  // default steer); idle entries go through prompt() and are accepted as
  // soon as the SDK preflight fires ('started'/'queued'/'handled') — the
  // prompt() promise itself only settles when the turn ends, so awaiting it
  // would block the POST for the whole turn.
  // How long to wait after an accepted prompt for its turn to START
  // (streaming / first output) before returning the text: the 20s
  // deferred-accept timeout only bounds waiting for preflight, not for
  // the turn itself, and a cold-start replay can lag minutes behind.
  const PROMPT_START_TIMEOUT_MS = 60 * 1000;

  // Assistant messages carrying visible output (text, thinking, or a tool
  // call). A turn that fails before producing any of these has given the
  // user nothing, so its prompt can safely come back to the composer.
  function assistantOutputCount(session) {
    const m = session && session.messages;
    if (!Array.isArray(m)) return 0;
    let n = 0;
    for (const raw of m) {
      if (!raw || raw.role !== 'assistant') continue;
      const parts = Array.isArray(raw.content) ? raw.content : [];
      const has = typeof raw.content === 'string'
        ? raw.content.trim() !== ''
        : parts.some((p) => p && ((p.type === 'text' && typeof p.text === 'string' && p.text.trim() !== '')
          || p.type === 'toolCall'
          || (p.type === 'thinking' && typeof p.thinking === 'string' && p.thinking.trim() !== '')));
      if (has) n++;
    }
    return n;
  }

  // An entry belongs to the worker that accepted it: a session entry
  // (sessionId set) to that session's worker, a workspace entry to that
  // workspace's worker. The queue file is shared (one per agent dir), so
  // without this filter a prompt queued for workspace A is consumed by
  // whichever worker's session becomes ready first — and its
  // prompt_return lands in the wrong pane's composer (e.g. text
  // restored in one workspace's pane instead of another's). Entries with
  // neither id (legacy) are deliverable by any worker.
  function entryBelongsToWorker(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.sessionId) return entry.sessionId === sessionId;
    if (entry.workspaceId) return !sessionId && entry.workspaceId === opts.workspaceId;
    return true;
  }

  async function deliverEntry(entry) {
    const session = state.liveSession;
    if (!session) return { delivered: false, reason: 'no-live-session' };
    const text = entry.sentText || entry.text || '';
    const images = toImageContent(entry.images);
    const imageArg = images.length ? images : undefined;
    if (isSessionStreaming(session)) {
      const mode = entry.mode === 'followUp' ? 'followUp' : 'steer';
      const fn = mode === 'followUp' ? session.followUp : session.steer;
      if (typeof fn !== 'function') throw new Error(`session.${mode} is not available`);
      const disposition = await fn.call(session, text, imageArg, { source: 'interactive' });
      return { delivered: true, mode, disposition: disposition || 'queued' };
    }
    let preflightResolve;
    const accepted = new Promise((resolve) => { preflightResolve = resolve; });
    const run = session.prompt(text, {
      images: imageArg,
      preflightResult: (d) => preflightResolve({ accepted: true, disposition: d }),
    }).then(
      () => ({ done: true }),
      (e) => ({ error: e }),
    );
    // prompt() while the agent is settling defers without firing preflight;
    // do not hang the POST on it — treat the timeout as a deferred accept
    // (the SDK replays the prompt after settling).
    const timeout = new Promise((resolve) => {
      setTimeout(() => resolve({ accepted: true, disposition: 'deferred', timeout: true }), 20000);
    });
    const outcome = await Promise.race([accepted, run, timeout]);
    if (outcome && outcome.error) throw outcome.error;
    state.streaming = true;
    notifyStatus(); // accepted but agent_start may not have fired yet
    // A turn failure after acceptance is a turn error, not a delivery
    // failure: surface it over SSE. But if the accepted turn then fails
    // before producing ANY assistant output, the entry was consumed as
    // "delivered" while the user got nothing (the 20s deferred
    // accept + no-model failure loses the text) — return it to the
    // composer. If the turn produced output first, the text stays with
    // the transcript and only the error is surfaced.
    const assistantBefore = assistantOutputCount(session);
    let turnSettled = false;
    let returnedByWatchdog = false;
    let watchdog = null;
    run.then((r) => {
      turnSettled = true;
      if (watchdog) clearTimeout(watchdog);
      if (r && r.error) {
        broadcast({ type: 'prompt_error', error: safeError(r.error) });
        if (!returnedByWatchdog && assistantOutputCount(session) === assistantBefore) {
          returnEntryToComposer(entry, r.error).catch(() => {});
        }
      }
    }).catch(() => { turnSettled = true; if (watchdog) clearTimeout(watchdog); });
    // Watchdog: the deferred accept assumes the SDK replays the
    // prompt after settling, but the replay can take minutes on a cold
    // start — or never come — while prompt() stays pending and the entry
    // is already consumed. If the turn has still not STARTED (not
    // streaming, no assistant output) 60s after acceptance, return the
    // text instead of losing it. A turn that did start is left alone:
    // its prompt() settles at turn end and the handler above deals with
    // it. The Composer dedupes by entry id if both paths ever fire.
    watchdog = setTimeout(() => {
      if (turnSettled || state.shuttingDown || returnedByWatchdog) return;
      if (isSessionStreaming(session)) return;
      if (assistantOutputCount(session) !== assistantBefore) return;
      returnedByWatchdog = true;
      returnEntryToComposer(entry, new Error('prompt was accepted but the turn never started')).catch(() => {});
    }, PROMPT_START_TIMEOUT_MS);
    return { delivered: true, mode: 'prompt', disposition: outcome.disposition || 'started' };
  }

  // Remove a refused/failed entry and broadcast prompt-return so the
  // composer restores text + attachments. No retry loop.
  // The return is also remembered (state.lastPromptReturn) and
  // replayed to late subscribers of this worker's own /api/events stream:
  // the drain can fire before any deck client subscribes, and a one-shot
  // broadcast would otherwise lose the composer's text — the queue entry
  // is already gone, so there is no second chance. The supervisor keeps
  // its own copy for deck clients that connect after its (shared) child
  // subscription; both layers expire after 5 minutes and are cleared by
  // the next prompt POST / queue clear.
  const PROMPT_RETURN_TTL_MS = 5 * 60 * 1000;
  async function returnEntryToComposer(entry, error) {
    await queueOp('remove', { id: entry.id });
    const frame = {
      type: 'prompt_return',
      entry: {
        id: entry.id, text: entry.text, images: entry.images, files: entry.files,
        contextFiles: entry.contextFiles, quotes: entry.quotes,
      },
      error: safeError(error),
    };
    // Store + persist only if this entry is still the latest prompt the
    // user posted: a late return (accepted turn failing minutes later)
    // must not overwrite — or erase — newer composer state. The live
    // broadcast below still goes out, so connected clients see the failure
    // and the Composer appends rather than clobbers, but nothing stale is
    // kept for later subscribers.
    const entrySeq = state.postedSeq.get(entry.id) || 0;
    if (entrySeq >= state.promptSeq) {
      state.lastPromptReturn = { frame, at: Date.now() };
      // Durable: the return must outlive this worker process, or
      // a restart between the drain and the composer's reconnect loses the
      // text — the queue entry is already gone.
      try { queue.savePromptReturnSync(agentDir, state.lastPromptReturn); } catch {}
    }
    broadcast(frame);
    broadcast({ type: 'queue_updated', queueLength: queue.loadQueueSync(agentDir).length });
  }

  // Drain the durable queue in order through the live session. Serialised
  // through state.deliveryChain so concurrent triggers (prompt POST,
  // agent_settled, session-ready) cannot deliver the same entry twice.
  // Returns a Map of entry id -> outcome.
  function enqueueDelivery() {
    const run = (state.deliveryChain || Promise.resolve()).then(async () => {
      const outcomes = new Map();
      if (state.draining) return outcomes;
      // A shutdown in flight must not consume the durable queue: a live
      // session that becomes ready while the worker is stopping would
      // otherwise drain (and, with no model, return-and-drop) entries
      // that must survive the restart — an entry drained here vanished
      // during a supervisor restart instead of surviving it.
      if (state.shuttingDown) return outcomes;
      state.draining = true;
      try {
        for (;;) {
          if (!state.liveSession) break;
          if (state.shuttingDown) break; // stop mid-drain; the rest stays queued
          const entries = queue.loadQueueSync(agentDir);
          if (!entries.length) break;
          // Only this worker's own entries: the file is shared, and
          // another worker's entry must wait for its own worker (see
          // entryBelongsToWorker) instead of being delivered here.
          const entry = entries.find((e) => entryBelongsToWorker(e));
          if (!entry) break;
          // A plain-prompt entry must wait for idle; steer/followUp entries
          // are injected into the running turn while streaming.
          if (isSessionStreaming() && entry.mode !== 'steer' && entry.mode !== 'followUp') break;
          // Record the effective mode before dispatch.
          const effectiveMode = entry.mode === 'followUp' ? 'followUp' : (entry.mode === 'steer' ? 'steer' : 'prompt');
          if (entry.mode !== effectiveMode) {
            const all = queue.loadQueueSync(agentDir);
            const found = all.find((e) => e.id === entry.id);
            if (found) { found.mode = effectiveMode; queue.saveQueueSync(agentDir, all); }
          }
          let outcome;
          try {
            outcome = await deliverEntry(entry);
          } catch (e) {
            // A shutdown that landed mid-delivery must not consume the
            // entry: the turn is killed with the process, so the entry
            // stays on disk and is delivered once after the restart.
            // Same for a successful delivery below.
            if (state.shuttingDown) { outcomes.set(entry.id, { delivered: false, error: safeError(e), deferredByShutdown: true }); break; }
            outcome = { delivered: false, error: safeError(e) };
            await returnEntryToComposer(entry, e);
            outcomes.set(entry.id, outcome);
            continue; // next entry: a refused send must not block the queue
          }
          if (state.shuttingDown) { outcomes.set(entry.id, { ...outcome, deferredByShutdown: true }); break; }
          if (outcome.delivered) {
            await queueOp('remove', { id: entry.id });
            broadcast({ type: 'queue_updated', queueLength: queue.loadQueueSync(agentDir).length });
            outcomes.set(entry.id, outcome);
            if (outcome.mode === 'prompt') break; // a turn just started; rest waits for idle
          } else {
            break; // no live session / not deliverable now; leave queued
          }
        }
      } finally {
        state.draining = false;
      }
      return outcomes;
    });
    state.deliveryChain = run.catch(() => {});
    return run;
  }

  // ---- Shell / terminal (executeBash; NO native PTY in the SDK) ---------
  async function runBash(command, { terminalId = null, excludeFromContext = false } = {}) {
    const session = state.liveSession;
    if (!session || typeof session.executeBash !== 'function') {
      throw Object.assign(new Error('live session not ready: shell needs a live SDK session'), { status: 501 });
    }
    if (session.isBashRunning) {
      throw Object.assign(new Error('a bash command is already running'), { status: 409 });
    }
    const id = terminalId || `bash-${crypto.randomUUID()}`;
    const record = { id, command, status: 'running', startedAt: Date.now(), output: '', exitCode: null };
    state.terminals.set(id, record);
    state.bashTerminalId = id;
    broadcast({ type: 'bash_start', terminalId: id, command });
    try {
      const result = await session.executeBash(command, (chunk) => {
        if (typeof chunk === 'string') {
          record.output = (record.output + chunk).slice(-65536);
          broadcast({ type: 'bash_chunk', terminalId: id, delta: chunk });
        }
      }, { excludeFromContext });
      record.status = result && result.cancelled ? 'stopped' : 'ended';
      record.exitCode = result ? result.exitCode ?? null : null;
      if (result && typeof result.output === 'string') record.output = result.output.slice(-65536);
      record.endedAt = Date.now();
      broadcast({ type: 'bash_end', terminalId: id, exitCode: record.exitCode, cancelled: !!(result && result.cancelled), truncated: !!(result && result.truncated) });
      return { id, result };
    } catch (e) {
      record.status = 'failed';
      record.endedAt = Date.now();
      broadcast({ type: 'bash_end', terminalId: id, exitCode: null, error: safeError(e) });
      throw e;
    } finally {
      if (state.bashTerminalId === id) state.bashTerminalId = null;
    }
  }

  const interactiveShells = new Map();
  function stopInteractiveShell(id) {
    const child = interactiveShells.get(id);
    if (!child) return;
    const record = state.terminals.get(id);
    record.status = 'stopped';
    if (child.pid && process.platform === 'win32') {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => { if (error) child.kill(); });
    } else if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
    } else child.kill();
    child.stdin.end();
  }
  function stopInteractiveShells() {
    for (const id of interactiveShells.keys()) stopInteractiveShell(id);
  }
  async function startInteractiveShell() {
    if (interactiveShells.size >= 4) throw Object.assign(new Error('At most four shells can run in one pane'), { status: 409 });
    const id = 'shell-' + crypto.randomUUID();
    const windows = process.platform === 'win32';
    const child = spawn(windows ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh', windows ? ['/D', '/Q'] : ['-s'], {
      cwd, env: { ...process.env, TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'], detached: !windows, windowsHide: true,
    });
    const record = { id, cwd, kind: 'shell', status: 'running', startedAt: Date.now(), output: '', exitCode: null };
    const finished = [...state.terminals.values()].filter((t) => t.kind === 'shell' && !interactiveShells.has(t.id));
    for (const old of finished.slice(0, Math.max(0, finished.length - 19))) state.terminals.delete(old.id);
    state.terminals.set(id, record);
    interactiveShells.set(id, child);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => { record.output = (record.output + chunk).slice(-65536); });
    }
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      interactiveShells.delete(id);
      if (record.status === 'running') record.status = code === 0 ? 'exited' : 'failed';
      record.exitCode = code;
      record.endedAt = Date.now();
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.on('error', (e) => { record.status = 'failed'; reject(e); });
    });
    return record;
  }

  const server = http.createServer(async (req, res) => {
    state.inFlight++;
    let counted = true;
    const decInFlight = () => { if (counted) { counted = false; state.inFlight--; } };
    res.on('finish', decInFlight);
    res.on('close', decInFlight);
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;

      if (p === '/api/info' && req.method === 'GET') {
        // The Pi panel reads providers/models/tools/contextFiles/
        // autoCompaction/autoRetry from this response, so enrich it with
        // the live data the worker can actually obtain. Every extra is
        // best-effort with a 3s cap: a slow/unavailable source must never
        // delay or fail /api/info itself (counts fall back to 0 / null).
        let activeTools = [];
        let providerCount = 0;
        let modelCount = 0;
        let autoCompaction = null;
        let autoRetry = null;
        try { if (state.liveSession && typeof state.liveSession.getActiveToolNames === 'function') activeTools = state.liveSession.getActiveToolNames() || []; } catch {}
        const withTimeout = withTimeoutMs;
        try {
          const rt = await withTimeout(getModelRuntime(), 3000);
          if (rt && typeof rt.getProviders === 'function') {
            const providers = rt.getProviders() || [];
            providerCount = providers.length;
            modelCount = typeof rt.getModels === 'function'
              ? providers.reduce((n, pr) => n + (rt.getModels(pr.id) || []).length, 0) : 0;
          }
        } catch {}
        try {
          const manager = await withTimeout(getSettingsManager(), 3000);
          const piSettings = manager && typeof manager.getSettings === 'function' ? manager.getSettings() : null;
          if (piSettings) {
            autoCompaction = piSettings.compaction?.enabled ?? null;
            autoRetry = piSettings.retry?.enabled ?? null;
          }
        } catch {}
        // Skills / prompt templates / MCP servers / packages: same
        // best-effort + 3s cap as the counts above — a slow or
        // unlistable source must never delay or fail /api/info itself.
        // The four dedicated routes (/api/skills, /api/prompt-templates,
        // /api/mcp, /api/packages) are the same data with full detail.
        const [skillsOut, templatesOut, mcpOut, packagesOut] = await Promise.all([
          withTimeout(listSkills(), 3000),
          withTimeout(listPromptTemplates(), 3000),
          withTimeout(listMcpServers(), 3000),
          withTimeout(listPackages({ resolveTimeoutMs: 3000 }), 3000),
        ]).catch(() => [null, null, null, null]);
        const skills = skillsOut && Array.isArray(skillsOut.skills) ? skillsOut.skills : [];
        const promptTemplates = templatesOut && Array.isArray(templatesOut.templates) ? templatesOut.templates : [];
        const mcpServers = mcpOut && Array.isArray(mcpOut.servers) ? mcpOut.servers : [];
        const packages = packagesOut && Array.isArray(packagesOut.packages) ? packagesOut.packages : [];
        const contextFiles = ['AGENTS.md', 'CLAUDE.md']
          .filter((name) => { try { return fs.existsSync(path.join(cwd, name)); } catch { return false; } })
          .map((name) => ({ name, path: path.join(cwd, name), scope: 'project' }));
        return json(res, 200, {
          version: '0.1.0', piSdk: sdkInfo.version, piSdkAvailable: sdkInfo.available,
          sdkExports: sdkInfo.runtimeExports || [], cwd, agentDir,
          sessionId, liveSessionId: state.liveSessionId, liveSessionReady: state.liveSessionReady,
          streaming: state.streaming, workerKey: key,
          model: state.model, thinkingLevel: state.thinkingLevel,
          modelFallbackMessage: state.modelFallbackMessage,
          sessionMethod: state.sessionMethod,
          queueLength: queue.loadQueueSync(agentDir).length,
          // Live Pi-panel data. providers/models are
          // counts; skills/promptTemplates/mcpServers/packages are the real
          // lists from the same helpers the dedicated routes use (empty on
          // failure, as the counts above fall back to 0 — never fabricated).
          providers: providerCount, models: modelCount,
          activeTools, tools: activeTools, contextFiles,
          skills, promptTemplates, mcpServers, packages,
          autoCompaction, autoRetry,
        });
      }
      if (p === '/api/state' && req.method === 'GET') {
        // session: the live snapshot (same object as the session_changed
        // frames). /api/state originally never carried a
        // session field, so a pane whose SSE frame arrived before it
        // mounted had nothing to render and stranded on Home; the
        // snapshot in state removes that race entirely.
        // A session-pane worker reloads its session file here
        // (pane open / focus / reconnect all re-fetch state), so a
        // session another worker appended to is fresh in the snapshot —
        // the worker's in-memory copy is no longer the only truth.
        try { await reloadSessionIfStale(); } catch { /* stale check must never break state */ }
        return json(res, 200, {
          cwd, agentDir, piSdk: sdkInfo.version, version: '0.1.0',
          session: sessionSnapshot(),
          sessionId, liveSessionId: state.liveSessionId, liveSessionReady: state.liveSessionReady,
          liveSessionError: state.liveSessionError,
          streaming: state.streaming, model: state.model,
          thinkingLevel: state.thinkingLevel,
          modelFallbackMessage: state.modelFallbackMessage,
          settings: state.settings,
          diagnostics: [], workerKey: key,
        });
      }
      if (p === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(formatFrame({ type: 'connected', session: sessionId }));
        // Per-subscriber snapshot, deliberately NOT via
        // broadcastSessionChanged(): every new subscriber needs its own
        // copy, and the dedupe there is about repeat broadcasts, not
        // about subscribes. This fires once per subscribe, never per turn.
        res.write(formatFrame({ type: 'session_changed', session: sessionSnapshot() }));
        // Replay a prompt_return this subscriber missed (see
        // returnEntryToComposer): the drain may have fired before anyone
        // subscribed. Only while fresh; the Composer dedupes by entry id.
        // A fresh worker process has no in-memory copy: reload the durable
        // one from disk (it survives restarts by design).
        if (!state.lastPromptReturn) {
          const saved = queue.loadPromptReturnSync(agentDir);
          if (saved && Date.now() - saved.at < PROMPT_RETURN_TTL_MS) state.lastPromptReturn = saved;
          else if (saved) { try { queue.clearPromptReturnSync(agentDir); } catch {} }
        }
        if (state.lastPromptReturn && Date.now() - state.lastPromptReturn.at < PROMPT_RETURN_TTL_MS) {
          res.write(formatFrame(state.lastPromptReturn.frame));
        }
        const client = state.sse.add(res, ['*']);
        req.on('close', () => state.sse.remove(client));
        return;
      }
      if (p === '/api/sessions' && req.method === 'GET') {
        const out = await listSavedSessions();
        return json(res, 200, out);
      }
      if (p === '/api/attachments' && req.method === 'POST') {
        let name;
        try { name = decodeURIComponent(req.headers['x-pieweb-filename'] || 'attachment'); }
        catch { return json(res, 400, { error: 'Invalid attachment filename' }); }
        name = name.split(/[/\\]/).pop().replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 120).replace(/[. ]+$/g, '') || 'attachment';
        const bytes = await readBytes(req, BODY_CAP);
        if (!bytes.length) return json(res, 400, { error: 'Attachment is empty' });
        const dir = path.join(path.dirname(settingsPathFor({})), 'attachments');
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        const destination = path.join(dir, crypto.randomUUID() + '-' + name);
        await fs.promises.writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
        return json(res, 201, { name, path: destination });
      }
      if (p === '/api/prompt' && req.method === 'POST') {
        const body = await readBody(req);
        // A new prompt supersedes any stored prompt_return for this worker.
        state.lastPromptReturn = null;
        try { queue.clearPromptReturnSync(agentDir); } catch {}
        const text = typeof body.text === 'string' ? body.text : '';
        const images = Array.isArray(body.images) ? body.images : [];
        const files = Array.isArray(body.files) ? body.files.filter((file) => typeof file?.path === 'string' && file.path).slice(0, 50) : [];
        const contextFiles = [...(Array.isArray(body.contextFiles) ? body.contextFiles : []), ...files.map((file) => file.path)];
        if (!text && images.length === 0 && files.length === 0) return json(res, 400, { error: 'empty prompt' });
        if (text.startsWith('!')) {
          // Session shell command: executeBash, streamed over
          // SSE as bash_start/bash_chunk/bash_end. No native PTY exists.
          if (!state.liveSession) return notImplemented(res, 'shell (!) commands need a live SDK session (session not ready yet)');
          const command = text.slice(1);
          if (!command.trim()) return json(res, 400, { error: 'empty shell command' });
          try {
            const { id, result } = await runBash(command, { excludeFromContext: text.startsWith('!!') });
            const output = result && typeof result.output === 'string' ? result.output : '';
            return json(res, 200, {
              shell: true, terminalId: id, delivered: true,
              exitCode: result ? result.exitCode ?? null : null,
              cancelled: !!(result && result.cancelled),
              output: output.slice(0, 4000), truncated: output.length > 4000 || !!(result && result.truncated),
            });
          } catch (e) {
            if (e.status === 409) return json(res, 409, { error: safeError(e) });
            return json(res, 500, { error: safeError(e) });
          }
        }
        // Effective mode is steer/followUp only while streaming;
        // otherwise plain prompt. Default while streaming is steer.
        const requestedMode = body.mode === 'followUp' ? 'followUp' : (body.mode === 'steer' ? 'steer' : null);
        const effectiveMode = state.liveSession && isSessionStreaming()
          ? (requestedMode || 'steer') : 'prompt';
        const entry = {
          text, images, files,
          contextFiles,
          quotes: Array.isArray(body.quotes) ? body.quotes : [],
          mode: effectiveMode, sessionId, workspaceId: opts.workspaceId || null,
          sentText: queue.buildSentText({ text, contextFiles, quotes: Array.isArray(body.quotes) ? body.quotes : [] }),
        };
        const ack = await queueOp('enqueue', { entry });
        if (!ack.ok) return json(res, 500, { error: `queue write failed: ${ack.error || 'unknown'}` });
        const saved = ack.entry;
        // Record the prompt sequence so a late return for this entry can
        // tell whether the user has since posted a newer prompt.
        state.promptSeq += 1;
        state.postedSeq.set(saved.id, state.promptSeq);
        broadcast({ type: 'queue_updated', queueLength: queue.loadQueueSync(agentDir).length });
        if (!state.liveSession) {
          return json(res, 202, { queued: true, id: saved.id, mode: effectiveMode, delivered: false, sessionId });
        }
        const outcomes = await enqueueDelivery();
        const outcome = outcomes.get(saved.id);
        if (outcome && outcome.delivered) {
          return json(res, 202, { queued: false, id: saved.id, mode: outcome.mode || effectiveMode, delivered: true, disposition: outcome.disposition || null, sessionId });
        }
        if (outcome && outcome.error) {
          // Refused/failed send: entry already removed + prompt_return
          // broadcast by the drain; surface the SDK message (redacted).
          return json(res, 202, { queued: false, id: saved.id, mode: effectiveMode, delivered: false, returned: true, error: outcome.error, sessionId });
        }
        return json(res, 202, { queued: true, id: saved.id, mode: effectiveMode, delivered: false, sessionId });
      }
      if (p === '/api/queue' && req.method === 'GET') {
        return json(res, 200, { entries: queue.loadQueueSync(agentDir) });
      }
      if (p === '/api/queue/clear' && req.method === 'POST') {
        state.lastPromptReturn = null;
        try { queue.clearPromptReturnSync(agentDir); } catch {}
        // A clear supersedes any in-flight turn's late return.
        state.promptSeq += 1;
        const ack = await queueOp('clear', {});
        if (!ack.ok) return json(res, 500, { error: `queue clear failed: ${ack.error || 'unknown'}` });
        broadcast({ type: 'queue_updated', queueLength: 0 });
        return json(res, 200, { cleared: ack.cleared || 0 });
      }
      if (p === '/api/abort' && req.method === 'POST') {
        if (state.bashTerminalId && state.liveSession && typeof state.liveSession.abortBash === 'function') {
          try { state.liveSession.abortBash(); } catch {}
          return json(res, 200, { aborted: true, streaming: false, bash: true });
        }
        if (!state.liveSession) return json(res, 200, { aborted: false, streaming: false });
        if (!isSessionStreaming()) return json(res, 200, { aborted: false, streaming: false });
        try {
          await state.liveSession.abort();
          state.streaming = false;
          notifyStatus();
          return json(res, 200, { aborted: true, streaming: false });
        } catch (e) {
          return json(res, 500, { error: safeError(e) });
        }
      }
      if (p === '/api/reload' && req.method === 'POST') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        try {
          await reloadLiveConfig();
          return json(res, 200, { reloaded: true });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      if (p === '/api/compact' && req.method === 'POST') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        const body = await readBody(req).catch(() => ({}));
        try {
          const result = await state.liveSession.compact(
            typeof body.instructions === 'string' ? body.instructions : undefined,
          );
          broadcastSessionChanged();
          return json(res, 200, { compacted: true, result: result ?? null });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      if (p === '/api/model' && req.method === 'GET') {
        const available = state.liveSession ? await listAvailableModels() : [];
        let availableThinkingLevels = [];
        try {
          if (state.liveSession && typeof state.liveSession.getAvailableThinkingLevels === 'function') {
            availableThinkingLevels = state.liveSession.getAvailableThinkingLevels();
          }
        } catch {}
        return json(res, 200, {
          model: state.model, thinkingLevel: state.thinkingLevel,
          availableThinkingLevels, available, modelFallbackMessage: state.modelFallbackMessage,
          liveSessionReady: state.liveSessionReady,
        });
      }
      if (p === '/api/model' && req.method === 'POST') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        const body = await readBody(req);
        try {
          if (body.action === 'cycle') {
            const result = await state.liveSession.cycleModel(body.direction === 'backward' ? 'backward' : 'forward', { persist: !!body.persist });
            if (result && result.model) state.model = modelInfo(result.model);
            if (result) state.thinkingLevel = result.thinkingLevel;
            broadcast({ type: 'session_updated', model: state.model, thinkingLevel: state.thinkingLevel });
            return json(res, 200, { model: state.model, thinkingLevel: state.thinkingLevel, cycled: true });
          }
          const provider = body.provider || (body.model && body.model.provider);
          const id = body.id || (body.model && body.model.id);
          if (!provider || !id) return json(res, 400, { error: 'provider and id are required' });
          const rt = await getModelRuntime();
          const model = rt && typeof rt.getModel === 'function' ? rt.getModel(provider, id) : null;
          if (!model) return json(res, 400, { error: `unknown model ${provider}/${id}` });
          await state.liveSession.setModel(model, { persist: !!body.persist });
          state.model = modelInfo(state.liveSession.model || model);
          state.modelFallbackMessage = null;
          try { if (typeof state.liveSession.thinkingLevel === 'string') state.thinkingLevel = state.liveSession.thinkingLevel; } catch {}
          broadcastSessionChanged();
          return json(res, 200, { model: state.model, thinkingLevel: state.thinkingLevel, persisted: !!body.persist });
        } catch (e) {
          return json(res, 400, { error: safeError(e) });
        }
      }
      if (p === '/api/thinking' && req.method === 'GET') {
        let available = [];
        try {
          if (state.liveSession && typeof state.liveSession.getAvailableThinkingLevels === 'function') {
            available = state.liveSession.getAvailableThinkingLevels();
          }
        } catch {}
        return json(res, 200, { thinkingLevel: state.thinkingLevel, available });
      }
      if (p === '/api/thinking' && req.method === 'POST') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        const body = await readBody(req);
        if (!THINKING_LEVELS.includes(body.level)) {
          return json(res, 400, { error: `unknown thinking level ${String(body.level)}` });
        }
        try {
          state.liveSession.setThinkingLevel(body.level, { persist: !!body.persist });
          state.thinkingLevel = state.liveSession.thinkingLevel;
          broadcast({ type: 'session_updated', thinkingLevel: state.thinkingLevel });
          return json(res, 200, { thinkingLevel: state.thinkingLevel, persisted: !!body.persist });
        } catch (e) {
          return json(res, 400, { error: safeError(e) });
        }
      }
      if (p === '/api/tools' && req.method === 'GET') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        try {
          const all = state.liveSession.getAllTools();
          return json(res, 200, {
            active: state.liveSession.getActiveToolNames(),
            callable: state.liveSession.getCallableToolNames(),
            tools: (all || []).map((t) => ({ name: t.name, description: t.description || null })),
          });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      if (p === '/api/tools' && req.method === 'POST') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        const body = await readBody(req);
        if (!Array.isArray(body.tools)) return json(res, 400, { error: 'tools array is required' });
        try {
          state.liveSession.setActiveToolsByName(body.tools);
          broadcast({ type: 'session_updated', tools: state.liveSession.getActiveToolNames() });
          return json(res, 200, { active: state.liveSession.getActiveToolNames() });
        } catch (e) { return json(res, 400, { error: safeError(e) }); }
      }
      if (p === '/api/context' && req.method === 'GET') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        try {
          return json(res, 200, {
            context: state.liveSession.getContextUsage() ?? null,
            stats: state.liveSession.getSessionStats(),
            messageCount: messageCount(),
            lastAssistantText: typeof state.liveSession.getLastAssistantText === 'function'
              ? (state.liveSession.getLastAssistantText() ?? null) : null,
          });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      if (p === '/api/providers' && req.method === 'GET') {
        try {
          const rt = await getModelRuntime();
          if (!rt || typeof rt.getProviders !== 'function') {
            return json(res, 200, { providers: [], error: 'ModelRuntime unavailable' });
          }
          const providers = rt.getProviders().map((prov) => ({
            id: prov.id,
            modelCount: typeof rt.getModels === 'function' ? rt.getModels(prov.id).length : 0,
            // Booleans only — never keys, tokens, or auth payloads.
            hasConfiguredAuth: rt.hasConfiguredAuth(prov.id),
          }));
          return json(res, 200, { providers, totalModels: providers.reduce((n, pr) => n + pr.modelCount, 0) });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      if (p === '/api/settings' && req.method === 'GET') return json(res, 200, { settings: state.settings });
      if (p === '/api/settings/schema' && req.method === 'GET') {
        const loaded = loadSettingsSchema();
        return json(res, 200, {
          schema: loaded.schema,
          layout: null,
          source: loaded.source,
          note: loaded.schema
            ? 'Shipped SDK settings schema. SettingsManager exposes no layout API, so the client falls back to its built-in SETTINGS_GROUPS layout.'
            : `Settings schema unavailable (${loaded.error || 'not found'}); use the client built-in layout.`,
        });
      }
      if (p === '/api/settings' && (req.method === 'POST' || req.method === 'PATCH')) {
        const body = await readBody(req);
        // Accept { key, value } or { settings: { key: value, … } }.
        let entries;
        if (body && typeof body.key === 'string') entries = [{ key: body.key, value: body.value }];
        else if (body && body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
          entries = Object.entries(body.settings).map(([key, value]) => ({ key, value }));
        } else {
          return json(res, 400, { error: 'body must be { key, value } or { settings: { key: value } }' });
        }
        if (!entries.length) return json(res, 400, { error: 'no settings to update' });
        if (body.scope !== undefined && body.scope !== 'global') {
          return json(res, 400, { error: 'only scope "global" is supported for Pi settings mutation' });
        }
        // Validate everything before applying anything.
        const schema = loadSchemaOrNull();
        const plan = []; // { kind: 'web'|'sdk', key, value, applications? }
        for (const { key, value } of entries) {
          if (typeof key !== 'string' || !key) return json(res, 400, { error: 'setting key is required' });
          if (key.startsWith('pieweb.')) {
            const err = validateWebKey(key, value);
            if (err) return json(res, 400, { error: err });
            plan.push({ kind: 'web', key, value });
            continue;
          }
          if (!schema) return json(res, 502, { error: 'settings schema unavailable; cannot validate Pi setting keys' });
          const planned = planSdkSetting(schema, key, value);
          if (planned.error) return json(res, planned.status || 400, { error: planned.error });
          plan.push({ kind: 'sdk', key, value, applications: planned.applications });
        }
        const needsManager = plan.some((item) => item.kind === 'sdk');
        let manager = null;
        if (needsManager) {
          manager = await getSettingsManager();
          if (!manager) return json(res, 501, { error: 'not implemented: SettingsManager is unavailable (no live session factory and no settings manager configured)' });
        }
        // Apply. Web keys update state.settings (persisted to file below);
        // SDK keys go through typed setters on the shared manager.
        const updated = [];
        try {
          for (const item of plan) {
            if (item.kind === 'web') {
              if (item.value === null) delete state.settings[item.key];
              else state.settings[item.key] = item.value;
              updated.push({ key: item.key, value: item.value === null ? null : state.settings[item.key], source: 'web', persisted: true });
              continue;
            }
            for (const app of item.applications) app.apply(manager);
            updated.push({ key: item.key, value: null, source: 'sdk', persisted: true, _applications: item.applications });
          }
          if (plan.some((item) => item.kind === 'web')) saveWebSettingsFile();
          if (manager) {
            await manager.flush();
            const errs = typeof manager.drainErrors === 'function' ? manager.drainErrors() : [];
            if (errs.length) {
              return json(res, 502, { error: `settings persist failed: ${errs.map((e) => safeError(e.error)).join('; ')}` });
            }
          }
        } catch (e) {
          return json(res, 400, { error: safeError(e) });
        }
        // Read back effective SDK values (the SDK may clamp, e.g.
        // editorPaddingX 4 -> 3): merged settings first, typed getter
        // as fallback.
        for (const item of updated) {
          if (item.source !== 'sdk') continue;
          let value;
          try {
            if (item.key === 'modelThinkingLevels' || item.key.startsWith('modelThinkingLevels.')) {
              value = typeof manager.getAllModelThinkingLevels === 'function' ? manager.getAllModelThinkingLevels() : undefined;
            } else {
              let cur = manager.getSettings();
              for (const part of item.key.split('.')) {
                if (!cur || typeof cur !== 'object') { cur = undefined; break; }
                cur = cur[part];
              }
              value = cur;
            }
          } catch { value = undefined; }
          if (value === undefined) {
            try { value = item._applications[0].read(manager); } catch { value = null; }
          }
          item.value = value === undefined ? null : value;
          delete item._applications;
        }
        for (const item of updated) broadcast({ type: 'settings_updated', key: item.key, value: item.value, source: item.source });
        return json(res, 200, { updated });
      }
      if (p.startsWith('/api/settings') && (req.method === 'POST' || req.method === 'PATCH')) {
        return notImplemented(res, `route ${p}`);
      }
      if (p === '/api/sessions' && req.method === 'POST') {
        try {
          const result = await replaceLiveSession({ cwd, agentDir, sessionId: null });
          return json(res, 200, {
            created: true, sessionId: state.liveSessionId, method: result.method || state.sessionMethod,
            model: state.model, thinkingLevel: state.thinkingLevel,
            modelFallbackMessage: state.modelFallbackMessage,
          });
        } catch (e) {
          return json(res, e.status || 502, { error: safeError(e) });
        }
      }
      if (p === '/api/sessions/clone' && req.method === 'POST') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        if (isSessionStreaming()) return json(res, 409, { error: 'session is streaming' });
        const sdk = await loadSdk();
        const source = state.liveSession.sessionManager;
        if (!source) return json(res, 503, { error: 'session manager unavailable' });
        const file = source.getSessionFile();
        let copy;
        if (file && fs.existsSync(file)) {
          copy = sdk.SessionManager.forkFrom(file, cwd);
        } else {
          copy = sdk.SessionManager.create(cwd, undefined, { parentSession: source.getSessionId() });
          const destination = copy.getSessionFile();
          await fs.promises.mkdir(path.dirname(destination), { recursive: true });
          await fs.promises.writeFile(destination, JSON.stringify(copy.getHeader()) + '\n', { flag: 'wx', mode: 0o600 });
          copy = sdk.SessionManager.open(destination, path.dirname(destination), cwd);
        }
        const name = source.getSessionName() || 'Session';
        copy.appendSessionInfo((name.slice(0, 192) + ' (clone)'));
        return json(res, 201, { sessionId: copy.getSessionId() });
      }
      if (p === '/api/sessions/import' && req.method === 'POST') {
        const body = await readBody(req);
        const filename = typeof body.path === 'string' ? body.path.trim() : '';
        if (!/\.jsonl$/i.test(filename)) return json(res, 400, { error: 'A .jsonl file path is required' });
        const file = path.resolve(cwd, filename);
        const stat = await fs.promises.stat(file).catch(() => null);
        if (!stat?.isFile()) return json(res, 404, { error: 'Session file not found' });
        const cap = 32 * 1024 * 1024;
        if (stat.size > cap) return json(res, 413, { error: 'Session file exceeds 32 MiB' });
        const chunks = [];
        for await (const chunk of fs.createReadStream(file, { end: cap })) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        if (bytes.length > cap) return json(res, 413, { error: 'Session file exceeds 32 MiB' });
        const sdk = await loadSdk();
        let entries;
        try {
          entries = bytes.toString('utf8').trim().split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
          const header = entries.shift();
          if (header?.type !== 'session' || header.version !== sdk.CURRENT_SESSION_VERSION || typeof header.id !== 'string' || !header.id) throw new Error();
          const seen = new Set();
          for (const entry of entries) {
            if (!entry || typeof entry.type !== 'string' || entry.type === 'session' || typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)
              || !(entry.parentId === null || seen.has(entry.parentId))
              || (entry.type === 'message' && typeof entry.message?.role !== 'string')) throw new Error();
            seen.add(entry.id);
          }
        } catch { return json(res, 400, { error: 'Invalid or unsupported Pi session JSONL file' }); }
        const copy = sdk.SessionManager.create(cwd);
        const destination = copy.getSessionFile();
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        await fs.promises.writeFile(destination, [copy.getHeader(), ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
        return json(res, 201, { sessionId: copy.getSessionId() });
      }
      const forkMatch = p.match(/^\/api\/sessions\/([^/]+)\/fork$/);
      if (forkMatch && req.method === 'POST') {
        const targetId = decodeURIComponent(forkMatch[1]);
        if (isSessionStreaming()) return json(res, 409, { error: 'session is streaming' });
        const body = await readBody(req).catch(() => ({}));
        const entryId = typeof body.entryId === 'string' && body.entryId ? body.entryId : null;
        let target;
        try {
          target = await resolveSessionTarget(targetId);
        } catch (e) {
          return json(res, e.status || 404, { error: e.status === 404 ? 'unknown session' : safeError(e) });
        }
        try {
          let forkedManager;
          let parentSessionPath = null;
          if (target.sourcePath && fs.existsSync(target.sourcePath)) {
            parentSessionPath = target.sourcePath;
            forkedManager = await buildForkManager(target.sourcePath, entryId);
          } else {
            // No persisted file yet (fresh session with no messages):
            // SessionManager.forkFrom throws on an empty/missing source
            // file, so create a new session with the parent recorded
            // (probed 2026-11-25: parentSession is stored verbatim in
            // the new header). Session dir defaults for the cwd.
            const sdk = await loadSdk();
            const parent = target.sourcePath || target.sourceId;
            forkedManager = sdk.SessionManager.create(cwd, undefined, { parentSession: parent });
            parentSessionPath = parent;
          }
          const forkedId = forkedManager.getSessionId();
          const header = typeof forkedManager.getHeader === 'function' ? forkedManager.getHeader() : null;
          const result = await replaceLiveSession({
            cwd, agentDir, sessionManager: forkedManager,
            method: 'createAgentSession+SessionManager.fork',
          });
          state.claims.add(forkedId);
          return json(res, 200, {
            forked: true, sessionId: state.liveSessionId || forkedId,
            parentSessionId: target.sourceId,
            parentSessionPath: (header && header.parentSession) || parentSessionPath,
            method: result.method || state.sessionMethod,
            model: state.model, thinkingLevel: state.thinkingLevel,
            modelFallbackMessage: state.modelFallbackMessage,
          });
        } catch (e) {
          if (e.status === 409) return json(res, 409, { error: safeError(e) });
          if (e.status === 400) return json(res, 400, { error: safeError(e) });
          if (e.status === 501) return json(res, 501, { error: safeError(e) });
          if (e.status === 404 || /unknown session/i.test(safeError(e))) return json(res, 404, { error: 'unknown session' });
          return json(res, 502, { error: safeError(e) });
        }
      }
      const forkMessagesMatch = p.match(/^\/api\/sessions\/([^/]+)\/fork-messages$/);
      if (forkMessagesMatch && req.method === 'GET') {
        const targetId = decodeURIComponent(forkMessagesMatch[1]);
        try {
          if (state.liveSession && state.liveSessionId === targetId) {
            if (typeof state.liveSession.getUserMessagesForForking === 'function') {
              return json(res, 200, { sessionId: targetId, messages: state.liveSession.getUserMessagesForForking() });
            }
            const sm = state.liveSession.sessionManager;
            const messages = sm ? sm.getEntries().filter((en) => en.type === 'message' && en.message && en.message.role === 'user')
              .map((en) => ({ entryId: en.id, text: userMessageText(en) })) : [];
            return json(res, 200, { sessionId: targetId, messages });
          }
          const target = await resolveSessionTarget(targetId);
          if (!target.sourcePath || !fs.existsSync(target.sourcePath)) return json(res, 404, { error: 'unknown session' });
          const sdk = await loadSdk();
          const sm = sdk.SessionManager.open(target.sourcePath, path.dirname(target.sourcePath));
          const messages = sm.getEntries().filter((en) => en.type === 'message' && en.message && en.message.role === 'user')
            .map((en) => ({ entryId: en.id, text: userMessageText(en) }));
          return json(res, 200, { sessionId: targetId, messages });
        } catch (e) {
          if (e.status === 404) return json(res, 404, { error: 'unknown session' });
          return json(res, 502, { error: safeError(e) });
        }
      }
      const transcriptMatch = p.match(/^\/api\/sessions\/([^/]+)\/transcript$/);
      if (transcriptMatch && req.method === 'GET') {
        const targetId = decodeURIComponent(transcriptMatch[1]);
        try {
          if (state.liveSession && state.liveSessionId === targetId) {
            // The live projection is this worker's in-memory
            // manager — reload from the file first when another worker
            // appended to it, so the transcript route cannot serve the
            // stale copy the pane worker holds.
            try { await reloadSessionIfStale(); } catch { /* fall through to the live projection */ }
            const projection = projectTranscript(state.liveSession.sessionManager, state.liveSession);
            return json(res, 200, { sessionId: targetId, live: true, ...projection });
          }
          const target = await resolveSessionTarget(targetId);
          if (!target.sourcePath || !fs.existsSync(target.sourcePath)) return json(res, 404, { error: 'unknown session' });
          const sdk = await loadSdk();
          const sm = sdk.SessionManager.open(target.sourcePath, path.dirname(target.sourcePath));
          const projection = projectTranscript(sm, null);
          return json(res, 200, { sessionId: targetId, live: false, ...projection });
        } catch (e) {
          if (e.status === 404) return json(res, 404, { error: 'unknown session' });
          return json(res, 502, { error: safeError(e) });
        }
      }
      const openMatch = p.match(/^\/api\/sessions\/([^/]+)\/open$/);
      if (openMatch && req.method === 'POST') {
        const targetId = decodeURIComponent(openMatch[1]);
        if (state.liveSessionId === targetId && state.liveSession) {
          return json(res, 200, { sessionId: targetId, alreadyOpen: true, model: state.model });
        }
        try {
          const result = await replaceLiveSession({ cwd, agentDir, sessionId: targetId, requireExisting: true });
          return json(res, 200, {
            opened: true, sessionId: state.liveSessionId, method: result.method || state.sessionMethod,
            model: state.model, thinkingLevel: state.thinkingLevel,
            modelFallbackMessage: state.modelFallbackMessage,
          });
        } catch (e) {
          if (e.status === 409) return json(res, 409, { error: safeError(e) });
          if (e.status === 404 || /unknown session/i.test(safeError(e))) return json(res, 404, { error: 'unknown session' });
          return json(res, 502, { error: safeError(e) });
        }
      }
      const renameMatch = p.match(/^\/api\/sessions\/([^/]+)$/);
      if (renameMatch && req.method === 'PATCH') {
        const targetId = decodeURIComponent(renameMatch[1]);
        if (isSessionStreaming()) return json(res, 409, { error: 'session is streaming' });
        const body = await readBody(req).catch(() => ({}));
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) return json(res, 400, { error: 'name is required' });
        if (name.length > 200) return json(res, 400, { error: 'name is too long (max 200 characters)' });
        let target;
        try {
          target = await resolveSessionTarget(targetId);
        } catch (e) {
          return json(res, e.status || 404, { error: e.status === 404 ? 'unknown session' : safeError(e) });
        }
        try {
          if (target.isLive && state.liveSession) {
            // AgentSession.setSessionName appends a session_info entry to
            // the live manager (d.ts); fall back to appendSessionInfo.
            if (typeof state.liveSession.setSessionName === 'function') state.liveSession.setSessionName(name);
            else if (state.liveSession.sessionManager) state.liveSession.sessionManager.appendSessionInfo(name);
            else throw new Error('live session exposes no rename API');
          } else {
            if (!target.sourcePath || !fs.existsSync(target.sourcePath)) return json(res, 404, { error: 'unknown session' });
            const sdk = await loadSdk();
            const sm = sdk.SessionManager.open(target.sourcePath, path.dirname(target.sourcePath));
            sm.appendSessionInfo(name);
          }
          broadcast({ type: 'session_updated', name });
          broadcastSessionChanged();
          return json(res, 200, { renamed: true, sessionId: targetId, name });
        } catch (e) {
          return json(res, 502, { error: safeError(e) });
        }
      }
      const deleteMatch = p.match(/^\/api\/sessions\/([^/]+)$/);
      if (deleteMatch && req.method === 'DELETE') {
        return notImplemented(res, 'session delete has no SDK API: SessionManager exposes no delete/remove in 1.10.0, and unlinking the session .jsonl file from this worker is unsafe — the supervisor sessionOwners map (which pane worker owns the session) cannot be checked here, so a delete could be silently undone by the owning worker re-persisting its in-memory entries');
      }
      const sessMatch = p.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessMatch && req.method === 'GET') {
        const out = await listSavedSessions();
        const found = out.sessions.find((s) => s.id === decodeURIComponent(sessMatch[1]));
        if (!found) return json(res, 404, { error: 'unknown session' });
        return json(res, 200, found);
      }
      // Terminal: executeBash-backed. There is NO native background-terminal
      // PTY in the SDK, so terminals here are single-shot bash runs, not
      // interactive shells; input is honestly 501.
      if (p === '/api/terminal/list' && req.method === 'GET') {
        return json(res, 200, {
          terminals: [...state.terminals.values()].map((t) => ({
            id: t.id, command: t.command, status: t.status, startedAt: t.startedAt,
            endedAt: t.endedAt || null, exitCode: t.exitCode,
          })),
          note: 'No native background-terminal PTY in the SDK; terminals are executeBash runs bound to the live session.',
        });
      }
      if (p === '/api/terminal/sessions' && req.method === 'GET') {
        return json(res, 200, { sessions: [...state.terminals.values()].map(({ output, ...terminal }) => ({ ...terminal, cwd, kind: terminal.kind || 'native', readOnly: terminal.kind !== 'shell' })) });
      }
      if (p === '/api/terminal/sessions' && req.method === 'POST') {
        return json(res, 201, await startInteractiveShell());
      }
      if (p === '/api/terminal/start' && req.method === 'POST') {
        if (!state.liveSession) return json(res, 503, { error: 'live session not ready' });
        const body = await readBody(req);
        if (typeof body.command !== 'string' || !body.command.trim()) return json(res, 400, { error: 'command is required' });
        if (state.liveSession.isBashRunning) return json(res, 409, { error: 'a bash command is already running' });
        try {
          const id = `term-${crypto.randomUUID()}`;
          // Start in the background; completion arrives over SSE (bash_end).
          runBash(body.command, { terminalId: id }).catch(() => {});
          return json(res, 202, { id, status: 'running', command: body.command });
        } catch (e) {
          if (e.status === 409) return json(res, 409, { error: safeError(e) });
          return json(res, 500, { error: safeError(e) });
        }
      }
      const termMatch = p.match(/^\/api\/terminal\/([^/]+)$/);
      if (termMatch && req.method === 'GET') {
        const t = state.terminals.get(decodeURIComponent(termMatch[1]));
        if (!t) return json(res, 404, { error: 'unknown terminal' });
        return json(res, 200, { ...t, cwd, kind: t.kind || 'native', readOnly: t.kind !== 'shell' });
      }
      const termStopMatch = p.match(/^\/api\/terminal\/([^/]+)\/(?:stop|kill)$/);
      if (termStopMatch && req.method === 'POST') {
        const id = decodeURIComponent(termStopMatch[1]);
        const t = state.terminals.get(id);
        if (!t) return json(res, 404, { error: 'unknown terminal' });
        if (t.status !== 'running') return json(res, 200, { stopped: false, status: t.status });
        if (t.kind === 'shell') stopInteractiveShell(id);
        else if (state.bashTerminalId === id) state.liveSession?.abortBash?.();
        return json(res, 200, { stopped: true, status: 'stopped' });
      }
      const termInputMatch = p.match(/^\/api\/terminal\/([^/]+)\/input$/);
      if (termInputMatch && req.method === 'POST') {
        const id = decodeURIComponent(termInputMatch[1]);
        const record = state.terminals.get(id);
        if (!record) return json(res, 404, { error: 'unknown terminal' });
        const stdin = interactiveShells.get(id)?.stdin;
        if (record.status !== 'running' || !stdin?.writable) return json(res, 409, { error: 'This terminal does not accept input' });
        const body = await readBody(req, 128 * 1024);
        if (typeof body.text !== 'string' || !body.text.length || body.text.length > 65536) return json(res, 400, { error: 'Terminal text is required (up to 65,536 characters)' });
        if (stdin.writableLength >= 65536) return json(res, 429, { error: 'Terminal input is busy; retry shortly' });
        if (!stdin.writable || record.status !== 'running') return json(res, 409, { error: 'This terminal does not accept input' });
        stdin.write(process.platform === 'win32' ? body.text.replace(/\r?\n/g, '\r\n') : body.text);
        return json(res, 200, { accepted: true });
      }
      if (p === '/api/skills' && req.method === 'GET') {
        const out = await listSkills();
        return json(res, 200, { ...out, total: out.skills.length });
      }
      if (p === '/api/prompt-templates' && req.method === 'GET') {
        const out = await listPromptTemplates();
        return json(res, 200, { ...out, total: out.templates.length });
      }
      if (p === '/api/mcp' && req.method === 'GET') {
        const out = await listMcpServers();
        return json(res, 200, { ...out, total: out.servers.length });
      }
      if (p === '/api/extensions' && req.method === 'GET') {
        return json(res, 200, await listExtensions());
      }
      const extMatch = p.match(/^\/api\/extensions\/([^/]+)$/);
      if (extMatch && req.method === 'PATCH') {
        const name = decodeURIComponent(extMatch[1]);
        const body = await readBody(req).catch(() => ({}));
        if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled is required (boolean)' });
        if (!KNOWN_BUILTINS.includes(name)) {
          const { manager, resources } = await resolveExtensionResources();
          const resource = resources.find((r) => r.path === name);
          if (!resource) {
            const loaded = (await listExtensions(resources)).extensions.find((e) => e.name === name || e.path === name);
            if (loaded) return notImplemented(res, 'no enable/disable API for this extension');
            return json(res, 404, { error: 'unknown extension ' + name });
          }
          if (resource.enabled !== body.enabled) await setConfiguredExtension({ manager, resource, enabled: body.enabled });
          return json(res, 200, { ...await listExtensions(), appliesOn: 'config reload or next session start' });
        }
        const disabled = readDisabledExtensions(agentDir);
        const next = body.enabled
          ? disabled.filter((n) => n !== name)
          : (disabled.includes(name) ? disabled : [...disabled, name]);
        try {
          writeDisabledExtensions(agentDir, next);
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
        // Persists immediately; the running session is untouched — the
        // change takes effect when the next session starts (see
        // listExtensions note). Return the fresh list so the page can
        // re-render from the server state, not an optimistic guess.
        return json(res, 200, { ...await listExtensions(), appliesOn: 'next session start' });
      }
      if (p === '/api/packages' && req.method === 'GET') {
        return json(res, 200, await listPackages());
      }
      if (p === '/api/packages/discover' && req.method === 'GET') {
        if (process.env.PI_OFFLINE !== undefined) return json(res, 503, { error: 'Package discovery is unavailable in Pi offline mode' });
        const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
        const sort = url.searchParams.get('sort');
        const ranking = sort === 'match' ? 'quality' : sort === 'recent' ? 'maintenance' : 'popularity';
        const page = Number(url.searchParams.get('page') ?? 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > 10000) return json(res, 400, { error: 'Invalid page number' });
        const size = 25;
        const from = (page - 1) * size;
        const search = new URL('https://registry.npmjs.org/-/v1/search');
        search.search = new URLSearchParams({ text: q ? q + ' keywords:pi-package' : 'keywords:pi-package', size, from, [ranking]: '1' });
        try {
          const response = await fetch(search, { redirect: 'error', signal: AbortSignal.timeout(8000) });
          if (!response.ok) return json(res, 502, { error: 'npm registry returned HTTP ' + response.status });
          const data = await response.json();
          if (!Array.isArray(data.objects)) return json(res, 502, { error: 'Unexpected npm registry response' });
          const results = data.objects.filter((item) => typeof item?.package?.name === 'string').map(({ package: pkg, downloads }) => ({
            name: pkg.name,
            version: pkg.version || '',
            description: pkg.description || '',
            publisher: pkg.publisher?.username || pkg.author?.name || '',
            downloads: Number.isFinite(downloads?.monthly) ? downloads.monthly : null,
            updated: pkg.date || null,
          }));
          const total = Number.isFinite(data.total) ? data.total : null;
          return json(res, 200, { results, total, hasMore: data.objects.length > 0 && (total === null ? data.objects.length === size : from + size < total) });
        } catch (e) {
          return json(res, 502, { error: e.name === 'TimeoutError' ? 'npm registry search timed out' : 'Could not reach the npm registry' });
        }
      }
      if (p === '/api/packages/install' && req.method === 'POST') {
        const body = await readBody(req);
        const source = typeof (body.source ?? body.name) === 'string' ? (body.source ?? body.name).trim() : '';
        if (!source) return json(res, 400, { error: 'Package source is required' });
        const local = body.scope === 'project';
        const pm = await getPackageManager();
        if (!pm) return json(res, 503, { error: 'package manager unavailable' });
        try {
          await pm.installAndPersist(source, { local });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
        let reloadWarning = '';
        if (state.liveSession) {
          try { await reloadLiveConfig(); }
          catch (e) { reloadWarning = safeError(e); }
        }
        return json(res, 200, {
          ...await listPackages({ resolveTimeoutMs: 3000 }), installed: true,
          source, name: source, scope: local ? 'project' : 'global', reloadWarning,
        });
      }
      if (p === '/api/packages/update-all' && req.method === 'POST') {
        const pm = await getPackageManager();
        if (!pm) return json(res, 503, { error: 'package manager unavailable' });
        try {
          const done = await withTimeoutMs(Promise.resolve(pm.update()), 120000);
          if (done === null) return json(res, 504, { error: 'package update timed out' });
          return json(res, 200, { updated: true });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      if (p === '/api/packages' && req.method === 'POST') {
        const body = await readBody(req);
        const source = typeof body.source === 'string' ? body.source.trim() : '';
        if (!source) return json(res, 400, { error: 'source is required' });
        const scope = body.scope === 'project' ? 'project' : 'global';
        const pm = await getPackageManager();
        if (!pm) return json(res, 503, { error: 'package manager unavailable' });
        try {
          await pm.installAndPersist(source, { local: scope === 'project' });
          return json(res, 200, { installed: true, source, scope });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      const pkgMatch = p.match(/^\/api\/packages\/([^/]+)$/);
      if (pkgMatch && req.method === 'GET') {
        const name = decodeURIComponent(pkgMatch[1]);
        const out = await listPackages();
        const found = (out.packages || []).find((x) => x.name === name || x.source === name);
        if (!found) return json(res, 404, { error: `unknown package ${name}` });
        return json(res, 200, found);
      }
      if (pkgMatch && req.method === 'DELETE') {
        const name = decodeURIComponent(pkgMatch[1]);
        const pm = await getPackageManager();
        if (!pm) return json(res, 503, { error: 'package manager unavailable' });
        const out = await listPackages();
        const found = (out.packages || []).find((x) => x.name === name || x.source === name);
        if (!found) return json(res, 404, { error: `unknown package ${name}` });
        try {
          const removed = await pm.removeAndPersist(found.source, { local: found.scope === 'project' });
          return json(res, 200, { removed: !!removed, name: found.name, source: found.source });
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
      }
      if (pkgMatch && req.method === 'PATCH') {
        const name = decodeURIComponent(pkgMatch[1]);
        const body = await readBody(req);
        if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled (boolean) is required' });
        const pm = await getPackageManager();
        if (!pm) return json(res, 503, { error: 'package manager unavailable' });
        const manager = await getSettingsManager();
        if (!manager) return json(res, 503, { error: 'settings manager unavailable' });
        if (body.scope === 'project' && !manager.isProjectTrusted()) return json(res, 403, { error: 'Trust this project in Pi before changing its packages' });
        const out = await listPackages();
        const found = (out.packages || []).find((x) => (!body.scope || x.scope === body.scope) && (x.name === name || x.source === name));
        if (!found) return json(res, 404, { error: `unknown package ${name}` });
        const project = found.scope === 'project';
        const entries = (project ? manager.getProjectSettings() : manager.getGlobalSettings()).packages || [];
        const idx = entries.findIndex((e) => (typeof e === 'string' ? e : e && e.source) === found.source);
        if (idx === -1) return json(res, 500, { error: `package ${found.source} is configured but not in the packages setting` });
        const current = entries[idx];
        const patternsPreserved = typeof current === 'object' && current !== null && Object.keys(current).some((k) => k !== 'source' && k !== 'autoload');
        const next = body.enabled
          ? patternsPreserved ? { ...current, autoload: true } : found.source
          : (typeof current === 'string' ? { source: found.source, autoload: false } : { ...current, autoload: false });
        const updated = entries.slice();
        updated[idx] = next;
        try {
          if (project) manager.setProjectPackages(updated); else manager.setPackages(updated);
          await manager.flush();
          const errors = manager.drainErrors();
          if (errors.length) throw errors[0].error;
        } catch (e) { return json(res, 500, { error: safeError(e) }); }
        const verify = await listPackages();
        const row = (verify.packages || []).find((x) => x.source === found.source && x.scope === found.scope) || found;
        return json(res, 200, { name: row.name, source: row.source, scope: row.scope, enabled: row.enabled, filtered: !!row.filtered, ...(patternsPreserved ? { patternsPreserved: true, note: 'entry carries per-resource filters, preserved as-is; with filters, autoload:false is a delta filter, not a full disable' } : {}) });
      }
      if (p === '/api/autocomplete' && req.method === 'GET') {
        const query = (url.searchParams.get('query') || '').slice(0, 256).replace(/\\/g, '/').toLowerCase();
        if (url.searchParams.get('trigger') !== '@') return json(res, 200, { items: [] });
        const directories = [''];
        const ignored = new Set(['.git', 'node_modules', '.runtime']);
        const items = [];
        const deadline = Date.now() + 800;
        let visited = 0;
        for (let i = 0; i < directories.length && i < 250 && visited < 12000 && items.length < 10 && Date.now() < deadline; i++) {
          const relative = directories[i];
          const dir = await fs.promises.opendir(path.join(cwd, relative)).catch(() => null);
          if (!dir) continue;
          for await (const entry of dir) {
            if (++visited > 12000 || Date.now() >= deadline || items.length === 10) break;
            const label = relative ? relative + '/' + entry.name : entry.name;
            if (entry.isDirectory() && !ignored.has(entry.name)) {
              const lower = label.toLowerCase();
              if (!query.includes('/') || query.startsWith(lower + '/') || lower.startsWith(query)) directories.push(label);
            } else if (entry.isFile() && label.toLowerCase().includes(query)) {
              items.push({ label, value: '@' + (/\s/.test(label) ? JSON.stringify(label) : label) });
            }
          }
        }
        return json(res, 200, { items });
      }
      if (p === '/api/autocomplete/apply' && req.method === 'POST') {
        return notImplemented(res, 'autocomplete is not exposed by the SDK (only an extension hook addAutocompleteProvider for a TUI editor)');
      }
      if (p === '/api/editor-state' && (req.method === 'GET' || req.method === 'POST')) {
        return notImplemented(res, 'editor state has no SDK API (TUI-only CustomEditor)');
      }
      if (p.startsWith('/api/')) return notImplemented(res, `route ${p}`);
      return json(res, 404, { error: 'unknown route' });
    } catch (e) {
      if (!res.headersSent) return json(res, e.status || 500, { error: safeError(e) });
    }
  });

  server.on('close', stopInteractiveShells);

  // Auto-start the live session in the background (never blocks 'ready'):
  // when an injected factory is present (tests) or runChild asked for it.
  // Plain createWorkerApp() callers (existing unit tests) get no session
  // and keep the old queue-only behaviour.
  if (opts.autoStartLiveSession === true || typeof opts.createSession === 'function') {
    setImmediate(() => { startLiveSession().catch(() => {}); });
  }

  return {
    server, state, broadcast, handleQueueAck, handleSupervisorMessage, reloadSessionIfStale,
    listSavedSessions, queueOp,
    startLiveSession, replaceLiveSession, enqueueDelivery, deliverEntry, getModelRuntime, stopInteractiveShells,
    getSettingsManager,
  };
}

async function runChild() {
  // An IPC send to a dead supervisor surfaces as an async 'error' event
  // on the process (EPIPE) — without a handler it crashes the worker
  // (see queueOp). Swallow it: queue ops fall back to direct file writes
  // and the supervisor respawns this worker if it still needs one.
  process.on('error', (e) => {
    try { console.error('[worker] ipc error (ignored):', e && e.code ? e.code : e); } catch {}
  });
  const cwd = process.env.WEPI_CWD || process.cwd();
  const key = process.env.WEPI_WORKER_KEY || 'unknown';
  const workspaceId = process.env.WEPI_WORKSPACE_ID || key.split('~')[0];
  const sessionId = process.env.WEPI_SESSION_ID || (key.includes('~') ? key.split('~').slice(1).join('~') : null);
  let runtime;
  try {
    runtime = await initRuntime({ cwd });
  } catch (e) {
    if (process.send) process.send({ type: 'runtime-error', error: sanitizeErrorMessage(e.message || e) });
    process.exit(1);
    return;
  }
  const sdkInfo = await probeSdk();
  const app = createWorkerApp({
    cwd, key, sessionId, workspaceId, sdkInfo, agentDir: runtime.agentDir,
    send: process.send ? process.send.bind(process) : null,
    autoStartLiveSession: true,
  });
  app.server.listen(0, '127.0.0.1', () => {
    // 'ready' is sent after initRuntime only — the live session is created
    // asynchronously afterwards (see startLiveSession) so the ~60s SDK
    // startup cannot breach the 30s worker startup deadline.
    if (process.send) process.send({ type: 'ready', port: app.server.address().port });
  });
  process.on('disconnect', app.stopInteractiveShells);
  process.on('message', (msg) => {
    if (!msg) return;
    if (msg.type === 'shutdown') {
      // Flag first: a live session that finishes starting in the shutdown
      // window must not drain the durable queue (see enqueueDelivery) —
      // entries queued before the restart have to survive it.
      app.state.shuttingDown = true;
      app.stopInteractiveShells();
      // Graceful shutdown: dispose the live session through
      // disposeLiveSession so its MCP stdio children are killed (a bare
      // session.dispose() orphans them — see live-session.cjs). The 3s
      // forced exit below stays as the backstop, and the supervisor
      // tree-kills after 3s anyway; a stubborn MCP server takes at most
      // ~2.5s to SIGKILL (stdin grace 500ms + 2000ms close timeout), so
      // the graceful path normally wins.
      (async () => {
        try { await disposeLiveSession(app.state.liveSession); } catch {}
        app.server.close(() => process.exit(0));
      })();
      setTimeout(() => process.exit(0), 3000);
    }
    if (msg.type === 'queue-ack') app.handleQueueAck(msg);
    // Claim/release/transfer-out from the supervisor: the
    // handler lives on the app so tests can drive it without IPC.
    void app.handleSupervisorMessage(msg);
  });
}

module.exports = { runChild, createWorkerApp };
