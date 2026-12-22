'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Point the SDK's default agent dir at a temp dir for this whole test-file
// process BEFORE loading the SDK, so SessionManager.list/create default
// dirs never touch the real ~/.pi/agent (PI_CODING_AGENT_DIR is the
// documented override; verified by probe 2026-11-25).
const TEST_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-test-agent-'));
process.env.PI_CODING_AGENT_DIR = TEST_AGENT_DIR;
process.on('exit', () => { try { fs.rmSync(TEST_AGENT_DIR, { recursive: true, force: true }); } catch {} });
const { probeSdk, loadSdk } = require('./pi-loader.cjs');
const { createWorkerApp } = require('./worker.cjs');
const { createDefaultLiveSession } = require('./live-session.cjs');
const { parseFrames } = require('./sse.cjs');

// Fake live session: stands in for a real AgentSession so tests never create
// a real SDK session or touch real ~/.pi/agent state. Behaviour is driven
// by the hooks passed in; the sessionManager is a REAL in-memory
// SessionManager (SessionManager.inMemory) where noted.
class FakeSession {
  constructor(opts = {}) {
    this.model = opts.model || { provider: 'testprov', id: 'test-model' };
    this.thinkingLevel = opts.thinkingLevel || 'medium';
    this._streaming = false;
    this._listeners = new Set();
    this._bashRunning = false;
    this.sessionManager = opts.sessionManager || { getSessionId: () => 'fake-session-1' };
    this.sessionFile = opts.sessionFile || undefined;
    this.promptCalls = [];
    this.steerCalls = [];
    this.followUpCalls = [];
    this.abortCalls = 0;
    this.setModelCalls = [];
    this.executeBashCalls = [];
    this.promptImpl = opts.promptImpl;
    this.steerImpl = opts.steerImpl;
    this.messages = [];
    // What the live session exposes for skills/templates/MCP.
    this.resourceLoader = opts.resourceLoader || null;
    this.promptTemplates = opts.promptTemplates || [];
    this.extensionRunner = opts.extensionRunner || null;
    this._tools = opts.tools || null;
  }
  get isStreaming() { return this._streaming; }
  get isBashRunning() { return this._bashRunning; }
  setStreaming(v) { this._streaming = v; }
  subscribe(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  emit(event) { for (const fn of [...this._listeners]) fn(event); }
  async prompt(text, options) {
    this.promptCalls.push({ text, options });
    if (this.promptImpl) return this.promptImpl(text, options, this);
    if (options && typeof options.preflightResult === 'function') options.preflightResult('started');
  }
  async steer(text, images, options) {
    this.steerCalls.push({ text, images, options });
    if (this.steerImpl) return this.steerImpl(text, images, options, this);
    return 'queued';
  }
  async followUp(text, images, options) {
    this.followUpCalls.push({ text, images, options });
    return 'queued';
  }
  async abort() { this.abortCalls++; this._streaming = false; }
  setSessionName(name) {
    this.sessionName = name;
    if (this.sessionManager && typeof this.sessionManager.appendSessionInfo === 'function') {
      this.sessionManager.appendSessionInfo(name);
    }
  }
  getUserMessagesForForking() { return this.forkMessages || []; }
  async setModel(model, options) { this.setModelCalls.push({ model, options }); this.model = model; }
  async cycleModel() { return { model: this.model, thinkingLevel: this.thinkingLevel }; }
  setThinkingLevel(level) { this.thinkingLevel = level; }
  getAvailableThinkingLevels() { return ['off', 'low', 'medium', 'high']; }
  getActiveToolNames() { return ['read', 'bash']; }
  getCallableToolNames() { return ['read', 'bash', 'edit']; }
  getAllTools() { return this._tools || [{ name: 'read', description: 'Read a file' }, { name: 'bash', description: 'Run shell' }]; }
  getContextUsage() { return { tokens: 10, contextWindow: 1000, percent: 1 }; }
  getSessionStats() { return { totalTokens: 5, totalCost: 0 }; }
  getLastAssistantText() { return 'last text'; }
  async reload() { this.reloaded = true; }
  async compact() { return { tokensBefore: 10, tokensAfter: 2 }; }
  async executeBash(command, onChunk) {
    this.executeBashCalls.push(command);
    this._bashRunning = true;
    try {
      if (onChunk) onChunk('hi\n');
      return { output: 'hi\n', exitCode: 0, cancelled: false, truncated: false };
    } finally { this._bashRunning = false; }
  }
  abortBash() { this._bashRunning = false; }
  dispose() {}
}

const fakeRuntime = {
  getProviders: () => [{ id: 'prov-a' }, { id: 'prov-b' }],
  getModels: (id) => (id === 'prov-a' ? [{ provider: 'prov-a', id: 'm1' }, { provider: 'prov-a', id: 'm2' }] : []),
  hasConfiguredAuth: (id) => id === 'prov-a',
  getAvailable: async () => [{ provider: 'prov-a', id: 'm1' }],
  getModel: (provider, id) => (provider === 'prov-a' && id === 'm1' ? { provider: 'prov-a', id: 'm1' } : undefined),
};

function makeFactory(session, extra = {}) {
  const calls = [];
  const factory = async (args) => {
    calls.push(args);
    if (args.requireExisting && args.sessionId && args.sessionId !== 'fake-session-1') {
      throw Object.assign(new Error(`unknown session ${args.sessionId}`), { status: 404 });
    }
    return {
      session,
      modelFallbackMessage: 'No models available. Use /login to log into a provider via OAuth or API key.',
      method: extra.method || 'createAgentSession+SessionManager.create',
    };
  };
  factory.calls = calls;
  return factory;
}

async function startApp(t, opts = {}) {
  const cwd = opts.cwd || fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wcwd-'));
  const agentDir = opts.agentDir || fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wagent-'));
  // Isolate the web-settings file per test so no test writes the repo's
  // .runtime/ directory.
  process.env.WEPI_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wruntime-'));
  const sdkInfo = await probeSdk();
  const app = createWorkerApp({ cwd, key: 'ws-test', sdkInfo, agentDir, send: null, ...opts });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  if (opts.createSession) {
    // Auto-start is scheduled via setImmediate in createWorkerApp; yield
    // one tick so liveSessionReadyPromise exists before awaiting it.
    await new Promise((r) => setImmediate(r));
    await app.state.liveSessionReadyPromise;
  }
  return { app, port, cwd, agentDir };
}
const base = (port) => `http://127.0.0.1:${port}`;
async function post(port, p, body) {
  const r = await fetch(`${base(port)}${p}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  return { status: r.status, body: await r.json() };
}
async function get(port, p) {
  const r = await fetch(`${base(port)}${p}`);
  return { status: r.status, body: await r.json() };
}

test('worker: /api/info reports SDK 1.10.0, /api/state returns placeholder model before session ready', async (t) => {
  const { port, cwd } = await startApp(t);
  const info = await (await fetch(`${base(port)}/api/info`)).json();
  assert.equal(info.piSdk, '1.10.0');
  assert.equal(info.piSdkAvailable, true);
  assert.equal(info.cwd, cwd);
  assert.deepEqual(info.model, { provider: 'unknown', id: 'unknown' });
  assert.equal(info.thinkingLevel, 'off');
  assert.equal(info.liveSessionReady, false);
  // /api/info carries the live Pi-panel data — counts are
  // numbers (0 when the runtime is unavailable), never missing keys.
  assert.equal(typeof info.providers, 'number');
  assert.equal(typeof info.models, 'number');
  assert.ok(Array.isArray(info.activeTools));
  assert.ok(Array.isArray(info.contextFiles));
  assert.ok(info.autoCompaction === null || typeof info.autoCompaction === 'boolean');
  assert.ok(info.autoRetry === null || typeof info.autoRetry === 'boolean');
  const state = await (await fetch(`${base(port)}/api/state`)).json();
  assert.equal(state.cwd, cwd);
  assert.equal(state.sessionId, null);
  assert.equal(state.streaming, false);
  assert.deepEqual(state.model, { provider: 'unknown', id: 'unknown' });
  assert.equal(state.modelFallbackMessage, null);
});

test('worker: prompt is durably queued (202, delivered:false) with no live session, survives reload, clear works', async (t) => {
  const { port, agentDir } = await startApp(t);
  const r = await fetch(`${base(port)}/api/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello worker', contextFiles: ['a.js'] }),
  });
  assert.equal(r.status, 202);
  const body = await r.json();
  assert.equal(body.queued, true);
  assert.equal(body.delivered, false, 'no live turn is faked');
  assert.equal(body.mode, 'prompt');
  const qfile = path.join(agentDir, 'wepi-prompt-queue.json');
  const onDisk = JSON.parse(fs.readFileSync(qfile, 'utf8'));
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0].text, 'hello worker');
  assert.equal(onDisk[0].sentText.includes('[Attached file: a.js]'), true);
  const listed = await (await fetch(`${base(port)}/api/queue`)).json();
  assert.equal(listed.entries.length, 1);
  const cleared = await (await fetch(`${base(port)}/api/queue/clear`, { method: 'POST' })).json();
  assert.equal(cleared.cleared, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(qfile, 'utf8')), []);
});

test('worker: empty prompt -> 400; no-session SDK routes -> 503; unsupported editor routes stay 501', async (t) => {
  const { port } = await startApp(t);
  const empty = await fetch(`${base(port)}/api/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '' }),
  });
  assert.equal(empty.status, 400);
  const shell = await fetch(`${base(port)}/api/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '!ls' }),
  });
  assert.equal(shell.status, 501);
  for (const [method, p] of [
    ['POST', '/api/model'], ['POST', '/api/thinking'], ['POST', '/api/reload'],
    ['POST', '/api/compact'], ['GET', '/api/tools'], ['GET', '/api/context'],
  ]) {
    const r = await fetch(`${base(port)}${p}`, { method });
    assert.equal(r.status, 503, `${method} ${p} should be 503 without a live session`);
  }
  for (const [method, p, needle] of [
    ['POST', '/api/autocomplete/apply', 'not exposed by the SDK'],
    ['GET', '/api/editor-state', 'no SDK API'],
    ['GET', '/api/nope', 'not implemented'],
  ]) {
    const r = await fetch(`${base(port)}${p}`, { method });
    assert.equal(r.status, 501, `${method} ${p} should stay 501`);
    const err = (await r.json()).error;
    assert.equal(err.startsWith('not implemented'), true);
    assert.ok(err.includes(needle), `${method} ${p} error should mention: ${needle}`);
  }
  const schema = await get(port, '/api/settings/schema');
  assert.equal(schema.status, 200);
  assert.ok(schema.body.schema && typeof schema.body.schema === 'object', 'bundled SDK schema served');
  assert.equal(schema.body.layout, null, 'no layout API in SettingsManager; client built-in fallback');
});

test('worker: /api/events first frame is connected, no heartbeat', async (t) => {
  const { port } = await startApp(t);
  const res = await fetch(`${base(port)}/api/events`);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const reader = res.body.getReader();
  const { value } = await reader.read();
  const text = new TextDecoder().decode(value);
  assert.match(text, /"type":"connected"/);
  await reader.cancel();
});

test('worker: /api/sessions lists via SessionManager without creating a session', async (t) => {
  const { port } = await startApp(t);
  const r = await fetch(`${base(port)}/api/sessions`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(Array.isArray(body.sessions));
  assert.equal(body.source, 'sdk');
});

test('worker: live session created from defaults (fake SDK session, real in-memory SessionManager)', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wcwd-'));
  const session = new FakeSession({ sessionManager: sdk.SessionManager.inMemory(cwd) });
  const factory = makeFactory(session);
  const { port, app } = await startApp(t, { createSession: factory, modelRuntimeFactory: async () => fakeRuntime, cwd });
  // Factory got cwd/agentDir/sessionId + the persisted disabled-builtin
  // list only — no model/provider/thinking overrides.
  assert.equal(factory.calls.length, 1);
  assert.deepEqual(Object.keys(factory.calls[0]).sort(), ['agentDir', 'cwd', 'disabledBuiltinExtensions', 'sessionId']);
  assert.deepEqual(factory.calls[0].disabledBuiltinExtensions, [], 'nothing disabled in a fresh agent dir');
  assert.equal(factory.calls[0].sessionId, null);
  assert.equal(app.state.liveSessionReady, true);
  assert.equal(app.state.sessionMethod, 'createAgentSession+SessionManager.create');
  const state = await (await fetch(`${base(port)}/api/state`)).json();
  assert.deepEqual(state.model, { provider: 'testprov', id: 'test-model' });
  assert.equal(state.thinkingLevel, 'medium');
  assert.match(state.modelFallbackMessage, /No models available/);
  assert.equal(state.liveSessionReady, true);
  assert.ok(state.liveSessionId, 'session id comes from the SessionManager');
  const info = await (await fetch(`${base(port)}/api/info`)).json();
  assert.deepEqual(info.model, { provider: 'testprov', id: 'test-model' });
  assert.match(info.modelFallbackMessage, /No models available/);
});

test('worker: session snapshot carries models/tools/context for the Composer popovers', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wcwd-'));
  const session = new FakeSession({ sessionManager: sdk.SessionManager.inMemory(cwd) });
  const factory = makeFactory(session);
  const { port } = await startApp(t, { createSession: factory, modelRuntimeFactory: async () => fakeRuntime, cwd });
  // refreshAvailableModels() is async fire-and-forget in attachLiveSession;
  // poll until the cached list lands in the snapshot.
  let state;
  const deadline = Date.now() + 5000;
  do {
    state = await (await fetch(`${base(port)}/api/state`)).json();
    if (state.session && state.session.models && state.session.models.length) break;
    await new Promise((r) => setTimeout(r, 50));
  } while (Date.now() < deadline);
  assert.ok(state.session, 'session snapshot present');
  // The current model is always listed first even though the runtime only
  // lists prov-a/m1; then the runtime's available models.
  assert.deepEqual(state.session.models, [
    { name: 'test-model', provider: 'testprov' },
    { name: 'm1', provider: 'prov-a' },
  ]);
  assert.deepEqual(state.session.tools, [
    { name: 'read', description: 'Read a file' },
    { name: 'bash', description: 'Run shell' },
  ]);
  // FakeSession.getContextUsage() is {tokens:10, contextWindow:1000, percent:1}.
  assert.equal(state.session.context.used, 10);
  assert.equal(state.session.context.total, 1000);
  assert.equal(state.session.context.toolCount, 2);
  assert.equal(typeof state.session.context.messageCount, 'number');
});

test('worker: session snapshot without a live session has empty models/tools and null context', async (t) => {
  const { port } = await startApp(t);
  const state = await (await fetch(`${base(port)}/api/state`)).json();
  assert.deepEqual(state.session.models, []);
  assert.deepEqual(state.session.tools, []);
  assert.equal(state.session.context, null);
});

test('worker: queued entry delivered once and removed after delivery', async (t) => {
  const session = new FakeSession();
  const { port, agentDir } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const { status, body } = await post(port, '/api/prompt', { text: 'deliver me', contextFiles: ['b.js'] });
  assert.equal(status, 202);
  assert.equal(body.delivered, true);
  assert.equal(body.mode, 'prompt');
  assert.equal(body.disposition, 'started');
  assert.equal(session.promptCalls.length, 1, 'prompt() called exactly once');
  assert.equal(session.promptCalls[0].text, 'deliver me\n[Attached file: b.js]');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, 'wepi-prompt-queue.json'), 'utf8')), []);
  const listed = await (await fetch(`${base(port)}/api/queue`)).json();
  assert.equal(listed.entries.length, 0);
});

test('worker: failed send returns the entry to the composer via prompt_return (no fake delivery)', async (t) => {
  const session = new FakeSession({
    promptImpl: async () => {
      throw new Error('No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key. See: https://example.invalid/docs/providers.md');
    },
  });
  const { port, agentDir } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  // Open SSE first and wait for `connected` on THIS stream, so the
  // prompt_return broadcast cannot be missed.
  const res = await fetch(`${base(port)}/api/events`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let seen = 0;
  const waitFor = async (pred, label) => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const parsed = parseFrames(buf);
      for (let i = seen; i < parsed.length; i++) if (pred(parsed[i])) return parsed[i];
      seen = parsed.length;
      if (Date.now() > deadline) throw new Error(`SSE timeout waiting for ${label}`);
      const { done, value } = await reader.read();
      if (done) throw new Error(`SSE closed waiting for ${label}`);
      buf += decoder.decode(value, { stream: true });
    }
  };
  try {
    await waitFor((f) => f.type === 'connected', 'connected');
    const { status, body } = await post(port, '/api/prompt', { text: 'needs auth', files: [{ path: 'x.js', name: 'x.js' }] });
    assert.equal(status, 202);
    assert.equal(body.delivered, false);
    assert.equal(body.returned, true);
    assert.match(body.error, /No API key found for the selected model/);
    const found = await waitFor((f) => f.type === 'prompt_return', 'prompt_return');
    assert.equal(found.entry.text, 'needs auth');
    assert.deepEqual(found.entry.files, [{ path: 'x.js', name: 'x.js' }]);
    assert.match(found.error, /No API key found/);
  } finally {
    try { await reader.cancel(); } catch {}
  }
  // Entry removed from the durable queue (returned, not retried).
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, 'wepi-prompt-queue.json'), 'utf8')), []);
  assert.equal(session.promptCalls.length, 1, 'no retry loop');
});

test('worker: failed prompt returns a SANITISED error — no host path in the JSON body or prompt_return', async (t) => {
  // The verbatim SDK error shape: absolute docs paths under
  // node_modules in the user's home directory.
  const sdkDocs = path.join(os.homedir(), 'projects', 'pieweb', 'node_modules',
    '@earendil-works', 'pi-coding-agent', 'docs');
  const rawSdkError = 'No API key found for the selected model.\n\n'
    + 'Use /login to log into a provider via OAuth or API key. See:\n'
    + `  ${path.join(sdkDocs, 'providers.md')}\n`
    + `  ${path.join(sdkDocs, 'models.md')}`;
  const session = new FakeSession({
    promptImpl: async () => { throw new Error(rawSdkError); },
  });
  const { port } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const res = await fetch(`${base(port)}/api/events`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let seen = 0;
  const waitFor = async (pred, label) => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const parsed = parseFrames(buf);
      for (let i = seen; i < parsed.length; i++) if (pred(parsed[i])) return parsed[i];
      seen = parsed.length;
      if (Date.now() > deadline) throw new Error(`SSE timeout waiting for ${label}`);
      const { done, value } = await reader.read();
      if (done) throw new Error(`SSE closed waiting for ${label}`);
      buf += decoder.decode(value, { stream: true });
    }
  };
  try {
    await waitFor((f) => f.type === 'connected', 'connected');
    const { status, body } = await post(port, '/api/prompt', { text: 'needs auth' });
    assert.equal(status, 202);
    assert.equal(body.delivered, false);
    assert.equal(body.returned, true);
    // First line + /login guidance survive; no host path does.
    assert.match(body.error, /^No API key found for the selected model\./);
    assert.match(body.error, /Use \/login to log into a provider via OAuth or API key/);
    assert.match(body.error, /providers\.md/);
    assert.doesNotMatch(body.error, /\/home\/|node_modules/);
    assert.doesNotMatch(body.error, new RegExp(os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const found = await waitFor((f) => f.type === 'prompt_return', 'prompt_return');
    assert.match(found.error, /No API key found for the selected model/);
    assert.doesNotMatch(found.error, /\/home\/|node_modules/);
  } finally {
    try { await reader.cancel(); } catch {}
  }
});

test('worker: modelFallbackMessage is sanitised at the source — /api/state carries no host path', async (t) => {
  const sdkDocs = path.join(os.homedir(), 'projects', 'pieweb', 'node_modules',
    '@earendil-works', 'pi-coding-agent', 'docs');
  const dirtyFactory = async () => ({
    session: new FakeSession(),
    modelFallbackMessage: `No models available. Use /login to log into a provider via OAuth or API key. See: ${path.join(sdkDocs, 'providers.md')}`,
    method: 'createAgentSession+SessionManager.create',
  });
  const { port } = await startApp(t, { createSession: dirtyFactory, modelRuntimeFactory: async () => fakeRuntime });
  const state = await (await fetch(`${base(port)}/api/state`)).json();
  assert.match(state.modelFallbackMessage, /^No models available\./);
  assert.match(state.modelFallbackMessage, /Use \/login/);
  assert.match(state.modelFallbackMessage, /providers\.md/);
  assert.doesNotMatch(state.modelFallbackMessage, /\/home\/|node_modules/);
  const info = await (await fetch(`${base(port)}/api/info`)).json();
  assert.doesNotMatch(info.modelFallbackMessage, /\/home\/|node_modules/);
});

test('worker: steer while streaming, abort while streaming', async (t) => {
  const session = new FakeSession();
  const { port } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  session.setStreaming(true);
  const steered = await post(port, '/api/prompt', { text: 'steer this', mode: 'steer' });
  assert.equal(steered.status, 202);
  assert.equal(steered.body.delivered, true);
  assert.equal(steered.body.mode, 'steer');
  assert.equal(session.steerCalls.length, 1);
  assert.equal(session.promptCalls.length, 0, 'no plain prompt() while streaming');
  const aborted = await post(port, '/api/abort', {});
  assert.deepEqual(aborted.body, { aborted: true, streaming: false });
  assert.equal(session.abortCalls, 1);
  const idle = await post(port, '/api/abort', {});
  assert.deepEqual(idle.body, { aborted: false, streaming: false });
});

test('worker: live routes — model/thinking/tools/context/providers/reload/compact/terminal', async (t) => {
  const session = new FakeSession();
  const { port } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const model = await get(port, '/api/model');
  assert.equal(model.status, 200);
  assert.deepEqual(model.body.model, { provider: 'testprov', id: 'test-model' });
  assert.deepEqual(model.body.available, [{ provider: 'prov-a', id: 'm1' }]);
  assert.deepEqual(model.body.availableThinkingLevels, ['off', 'low', 'medium', 'high']);
  const setModel = await post(port, '/api/model', { provider: 'prov-a', id: 'm1', persist: true });
  assert.equal(setModel.status, 200);
  assert.deepEqual(setModel.body.model, { provider: 'prov-a', id: 'm1' });
  assert.equal(session.setModelCalls.length, 1);
  assert.equal(session.setModelCalls[0].options.persist, true);
  const badModel = await post(port, '/api/model', { provider: 'prov-a', id: 'nope' });
  assert.equal(badModel.status, 400);
  const thinking = await get(port, '/api/thinking');
  assert.equal(thinking.body.thinkingLevel, 'medium');
  const setThinking = await post(port, '/api/thinking', { level: 'low' });
  assert.equal(setThinking.status, 200);
  assert.equal(setThinking.body.thinkingLevel, 'low');
  const badThinking = await post(port, '/api/thinking', { level: 'ultra' });
  assert.equal(badThinking.status, 400);
  const tools = await get(port, '/api/tools');
  assert.equal(tools.status, 200);
  assert.deepEqual(tools.body.active, ['read', 'bash']);
  assert.equal(tools.body.tools[0].name, 'read');
  const ctx = await get(port, '/api/context');
  assert.equal(ctx.status, 200);
  assert.equal(ctx.body.context.contextWindow, 1000);
  assert.equal(ctx.body.stats.totalTokens, 5);
  assert.equal(ctx.body.lastAssistantText, 'last text');
  const providers = await get(port, '/api/providers');
  assert.equal(providers.status, 200);
  assert.deepEqual(providers.body.providers, [
    { id: 'prov-a', modelCount: 2, hasConfiguredAuth: true },
    { id: 'prov-b', modelCount: 0, hasConfiguredAuth: false },
  ]);
  assert.ok(!JSON.stringify(providers.body).includes('apiKey'), 'no credential material in providers');
  const reload = await post(port, '/api/reload', {});
  assert.deepEqual(reload.body, { reloaded: true });
  const compact = await post(port, '/api/compact', {});
  assert.equal(compact.body.compacted, true);
  // Terminal via executeBash (no PTY).
  const started = await post(port, '/api/terminal/start', { command: 'echo hi' });
  assert.equal(started.status, 202);
  assert.equal(started.body.status, 'running');
  let term = null;
  for (let i = 0; i < 20 && (!term || term.status === 'running'); i++) {
    await new Promise((r) => setTimeout(r, 50));
    term = (await get(port, `/api/terminal/${started.body.id}`)).body;
  }
  assert.equal(term.status, 'ended');
  assert.equal(term.exitCode, 0);
  assert.match(term.output, /hi/);
  const shell = await post(port, '/api/prompt', { text: '!echo hi' });
  assert.equal(shell.status, 200);
  assert.equal(shell.body.shell, true);
  assert.equal(shell.body.exitCode, 0);
  assert.match(shell.body.output, /hi/);
  const list = await get(port, '/api/terminal/list');
  assert.ok(list.body.terminals.length >= 1);
  assert.match(list.body.note, /No native background-terminal PTY/);
});

test('worker: sessions new/open — method recorded, unknown open 404, open while streaming 409', async (t) => {
  const session = new FakeSession();
  const { port, app } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const created = await post(port, '/api/sessions', {});
  assert.equal(created.status, 200);
  assert.equal(created.body.created, true);
  assert.equal(created.body.method, 'createAgentSession+SessionManager.create');
  assert.equal(app.state.sessionMethod, 'createAgentSession+SessionManager.create');
  const unknown = await post(port, '/api/sessions/no-such-session/open', {});
  assert.equal(unknown.status, 404);
  const opened = await post(port, '/api/sessions/fake-session-1/open', {});
  assert.equal(opened.status, 200);
  assert.equal(opened.body.alreadyOpen, true, 'opening the already-live session is idempotent');
  session.setStreaming(true);
  const busy = await post(port, '/api/sessions', {});
  assert.equal(busy.status, 409);
  session.setStreaming(false);
});

// ---- Fork / rename / settings mutation -----------------------------------
// Fork tests use a REAL SessionManager (temp session dir) wrapped in a fake
// AgentSession, so forked ids, parentSession headers and entry counts are
// the SDK's own, not a mock. The real createAgentSession path is covered
// by the createDefaultLiveSession test below (33ms in probe, no model).

function makeForkFactory(session) {
  const calls = [];
  const factory = async (args) => {
    calls.push(args);
    if (args.sessionManager) {
      const forked = new FakeSession({ sessionManager: args.sessionManager });
      forked.model = session.model;
      forked.thinkingLevel = session.thinkingLevel;
      return {
        session: forked,
        modelFallbackMessage: 'No models available. Use /login to log into a provider via OAuth or API key.',
        method: args.method || 'createAgentSession+SessionManager.fork',
      };
    }
    return {
      session,
      modelFallbackMessage: 'No models available. Use /login to log into a provider via OAuth or API key.',
      method: 'createAgentSession+SessionManager.create',
    };
  };
  factory.calls = calls;
  return factory;
}

async function realSessionManager(t, cwd) {
  const sdk = await loadSdk();
  // Default session dir (under PI_CODING_AGENT_DIR, temp for this file), so
  // SessionManager.list(cwd) — the worker's listing path — sees the
  // source and its forks, exactly like production.
  const sm = sdk.SessionManager.create(cwd);
  const id1 = sm.appendMessage({ role: 'user', content: 'first prompt', timestamp: Date.now() });
  sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'reply' }], api: 'test', provider: 'test', model: 'test-model', timestamp: Date.now() });
  const id2 = sm.appendMessage({ role: 'user', content: 'second prompt', timestamp: Date.now() });
  const sessionDir = path.dirname(sm.getSessionFile());
  return { sdk, sm, sessionDir, entryIds: [id1, id2] };
}

test('worker: fork live session — new id, parent recorded, full history, worker switches', async (t) => {
  const session = new FakeSession();
  const factory = makeForkFactory(session);
  const claimed = [];
  const send = (msg) => { claimed.push(msg); };
  const { port, app, cwd } = await startApp(t, { createSession: factory, send, modelRuntimeFactory: async () => fakeRuntime });
  const { sm, entryIds } = await realSessionManager(t, cwd);
  // Point the live session at the real manager so the fork has a real source.
  session.sessionManager = sm;
  session.sessionFile = sm.getSessionFile();
  app.state.liveSessionId = sm.getSessionId();
  const sourceId = sm.getSessionId();
  const sourceFile = sm.getSessionFile();
  const r = await post(port, `/api/sessions/${sourceId}/fork`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.forked, true);
  assert.notEqual(r.body.sessionId, sourceId, 'fork gets its own session id');
  assert.equal(r.body.parentSessionId, sourceId);
  assert.equal(r.body.parentSessionPath, sourceFile);
  assert.equal(r.body.method, 'createAgentSession+SessionManager.fork');
  assert.equal(app.state.liveSessionId, r.body.sessionId, 'worker switched to the fork');
  assert.ok(app.state.claims.has(r.body.sessionId));
  // The fork claim reaches the supervisor over IPC (adding it only to
  // the worker's local claims set would leave the supervisor unaware
  // that the fork adopted the session).
  assert.ok(claimed.some((m) => m.type === 'claim' && m.sessionId === r.body.sessionId),
    'fork sends a claim IPC to the supervisor');
  // The factory received the real forked manager: new id, parent header, 3 entries.
  const forkArgs = factory.calls.find((c) => c.sessionManager);
  assert.ok(forkArgs, 'factory called with a forked SessionManager');
  assert.equal(forkArgs.sessionManager.getSessionId(), r.body.sessionId);
  assert.equal(forkArgs.sessionManager.getHeader().parentSession, sourceFile);
  assert.equal(forkArgs.sessionManager.getEntryCount(), 3);
  // Source manager untouched by the fork (createBranchedSession
  // mutates its manager; forkFrom must not).
  assert.equal(sm.getSessionFile(), sourceFile);
  assert.equal(sm.getSessionId(), sourceId);
  assert.equal(sm.getEntryCount(), 3);
  // Fork is listed with its parent.
  const listed = await get(port, '/api/sessions');
  const forkRow = listed.body.sessions.find((s) => s.id === r.body.sessionId);
  assert.ok(forkRow, 'forked session appears in the session list');
  assert.equal(forkRow.parentSessionPath, sourceFile);
  // The snapshot projects the fork parent (for the banner): the live
  // session's manager header carries parentSession, so /api/state must
  // surface forkedFrom — otherwise the Transcript banner can never render.
  const st = await get(port, '/api/state');
  assert.equal(st.body.session.id, r.body.sessionId);
  assert.deepEqual(st.body.session.forkedFrom, { id: sourceId });
});

test('worker: fork at an entry id — branched session holds only the path to that message', async (t) => {
  const session = new FakeSession();
  const factory = makeForkFactory(session);
  const { port, app, cwd } = await startApp(t, { createSession: factory, modelRuntimeFactory: async () => fakeRuntime });
  const { sm, entryIds } = await realSessionManager(t, cwd);
  session.sessionManager = sm;
  session.sessionFile = sm.getSessionFile();
  app.state.liveSessionId = sm.getSessionId();
  const sourceFile = sm.getSessionFile();
  const r = await post(port, `/api/sessions/${sm.getSessionId()}/fork`, { entryId: entryIds[0] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.sessionId, sm.getSessionId());
  const forkArgs = factory.calls.find((c) => c.sessionManager);
  assert.equal(forkArgs.sessionManager.getEntryCount(), 1, 'branched session holds root -> first user message only');
  assert.equal(forkArgs.sessionManager.getHeader().parentSession, sourceFile);
  // Source manager still points at its own file with all 3 entries.
  assert.equal(sm.getSessionFile(), sourceFile);
  assert.equal(sm.getEntryCount(), 3);
  // Fork-messages lists the user messages available for forking.
  const msgs = await get(port, `/api/sessions/${r.body.sessionId}/fork-messages`);
  assert.equal(msgs.status, 200);
  assert.ok(Array.isArray(msgs.body.messages));
});

test('worker: fork errors — unknown 404, streaming 409, bad entry 400, assistant entry 400', async (t) => {
  const session = new FakeSession();
  const factory = makeForkFactory(session);
  const { port, app, cwd } = await startApp(t, { createSession: factory, modelRuntimeFactory: async () => fakeRuntime });
  const unknown = await post(port, '/api/sessions/no-such-session/fork', {});
  assert.equal(unknown.status, 404);
  const { sm, entryIds } = await realSessionManager(t, cwd);
  session.sessionManager = sm;
  session.sessionFile = sm.getSessionFile();
  app.state.liveSessionId = sm.getSessionId();
  session.setStreaming(true);
  const busy = await post(port, `/api/sessions/${sm.getSessionId()}/fork`, {});
  assert.equal(busy.status, 409);
  session.setStreaming(false);
  const badEntry = await post(port, `/api/sessions/${sm.getSessionId()}/fork`, { entryId: 'no-such-entry' });
  assert.equal(badEntry.status, 400);
  const assistantEntry = sm.getEntries().find((e) => e.type === 'message' && e.message && e.message.role === 'assistant');
  assert.ok(assistantEntry, 'fixture has an assistant entry');
  const notUser = await post(port, `/api/sessions/${sm.getSessionId()}/fork`, { entryId: assistantEntry.id });
  assert.equal(notUser.status, 400);
  assert.match(notUser.body.error, /user message/);
});

test('worker: fork a fresh session with no persisted file records the parent id', async (t) => {
  const session = new FakeSession();
  session.sessionManager = { getSessionId: () => 'empty-live-id' };
  const factory = makeForkFactory(session);
  const { port, app } = await startApp(t, { createSession: factory, modelRuntimeFactory: async () => fakeRuntime });
  app.state.liveSessionId = 'empty-live-id';
  const r = await post(port, '/api/sessions/empty-live-id/fork', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.sessionId, 'empty-live-id');
  assert.equal(r.body.parentSessionId, 'empty-live-id');
  const forkArgs = factory.calls.find((c) => c.sessionManager);
  assert.equal(forkArgs.sessionManager.getHeader().parentSession, 'empty-live-id');
});

test('worker: fork a saved (non-live) session via the real SDK session path', async (t) => {
  // No injected factory: the fork switches through the REAL
  // createDefaultLiveSession (temp dirs, no model on this machine).
  const { port, cwd, app } = await startApp(t, { modelRuntimeFactory: async () => fakeRuntime });
  const sdk = await loadSdk();
  const sm = sdk.SessionManager.create(cwd); // default dir under PI_CODING_AGENT_DIR (temp)
  sm.appendMessage({ role: 'user', content: 'saved one', timestamp: Date.now() });
  sm.appendMessage({ role: 'user', content: 'saved two', timestamp: Date.now() });
  const sourceId = sm.getSessionId();
  const r = await post(port, `/api/sessions/${sourceId}/fork`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.sessionId, sourceId);
  assert.equal(r.body.parentSessionId, sourceId);
  assert.equal(app.state.liveSessionId, r.body.sessionId);
  assert.equal(app.state.model.provider, 'unknown', 'no provider is logged in; placeholder model');
  assert.ok(r.body.modelFallbackMessage);
  const listed = await get(port, '/api/sessions');
  const forkRow = listed.body.sessions.find((s) => s.id === r.body.sessionId);
  assert.ok(forkRow && forkRow.parentSessionPath, 'fork listed with parent path');
  if (app.state.liveSession) app.state.liveSession.dispose();
});

test('worker: real createAgentSession from a forked manager keeps the fork id + parent', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wcwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wagent-'));
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wsess-'));
  const sm = sdk.SessionManager.create(cwd, sessionDir);
  sm.appendMessage({ role: 'user', content: 'hello', timestamp: Date.now() });
  const forked = sdk.SessionManager.forkFrom(sm.getSessionFile(), cwd, sessionDir);
  const { session, modelFallbackMessage } = await createDefaultLiveSession({
    cwd, agentDir, sessionManager: forked, method: 'createAgentSession+SessionManager.fork',
  });
  try {
    assert.equal(session.sessionId, forked.getSessionId());
    assert.notEqual(session.sessionId, sm.getSessionId());
    assert.equal(session.sessionManager.getHeader().parentSession, sm.getSessionFile());
    assert.equal(session.model.provider, 'unknown');
    assert.ok(modelFallbackMessage);
  } finally {
    session.dispose();
  }
});

test('worker: rename live session via setSessionName, rename saved session via SessionManager', async (t) => {
  const sdk = await loadSdk();
  const session = new FakeSession();
  const { port, app, cwd } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const sm = sdk.SessionManager.inMemory();
  session.sessionManager = sm;
  app.state.liveSessionId = 'live-rename-id';
  // FakeSession's manager reports 'fake-session-1'; rename uses the live
  // path when the id matches, so drive it through the live session id.
  app.state.liveSessionId = 'fake-session-1';
  const live = await fetch(`${base(port)}/api/sessions/fake-session-1`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '  My Live Name  ' }),
  });
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { renamed: true, sessionId: 'fake-session-1', name: 'My Live Name' });
  assert.equal(session.sessionName, 'My Live Name');
  assert.equal(sm.getSessionName(), 'My Live Name', 'setSessionName appended a session_info entry');
  const empty = await fetch(`${base(port)}/api/sessions/fake-session-1`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '   ' }),
  });
  assert.equal(empty.status, 400);
  const unknown = await fetch(`${base(port)}/api/sessions/no-such-session`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x' }),
  });
  assert.equal(unknown.status, 404);
  // Saved session rename (no live session in this worker).
  const { port: port2, cwd: cwd2 } = await startApp(t, { modelRuntimeFactory: async () => fakeRuntime });
  const saved = sdk.SessionManager.create(cwd2);
  saved.appendMessage({ role: 'user', content: 'to rename', timestamp: Date.now() });
  const savedId = saved.getSessionId();
  const renamed = await fetch(`${base(port2)}/api/sessions/${savedId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Saved Name' }),
  });
  assert.equal(renamed.status, 200, JSON.stringify(await renamed.clone().json().catch(() => ({}))));
  const reopened = sdk.SessionManager.open(saved.getSessionFile(), path.dirname(saved.getSessionFile()));
  assert.equal(reopened.getSessionName(), 'Saved Name', 'rename persisted and reads back via open');
});

test('worker: session DELETE stays 501 — no SDK delete API', async (t) => {
  const { port } = await startApp(t);
  const r = await fetch(`${base(port)}/api/sessions/some-id`, { method: 'DELETE' });
  assert.equal(r.status, 501);
  const body = await r.json();
  assert.match(body.error, /no SDK API/);
  assert.match(body.error, /sessionOwners/);
});

// ---- Settings mutation ----------------------------------------------------
test('worker: settings mutation — web keys persist to the web-settings file', async (t) => {
  const { port, app } = await startApp(t);
  const r = await post(port, '/api/settings', { key: 'pieweb.theme', value: 'light' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.updated[0].key, 'pieweb.theme');
  assert.equal(r.body.updated[0].value, 'light');
  assert.equal(r.body.updated[0].source, 'web');
  const state = await get(port, '/api/settings');
  assert.equal(state.body.settings['pieweb.theme'], 'light');
  const onDisk = JSON.parse(fs.readFileSync(app.state.settingsFile, 'utf8'));
  assert.equal(onDisk['pieweb.theme'], 'light', 'web setting persisted to disk');
  // Null clears the override.
  const cleared = await post(port, '/api/settings', { key: 'pieweb.theme', value: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.updated[0].value, null);
  assert.equal(JSON.parse(fs.readFileSync(app.state.settingsFile, 'utf8'))['pieweb.theme'], undefined);
  // Batch form.
  const batch = await post(port, '/api/settings', { settings: { 'pieweb.fontSize': 14, 'pieweb.chatWidth': 'full' } });
  assert.equal(batch.status, 200);
  assert.equal(batch.body.updated.length, 2);
  // Unknown + credential-like web keys rejected.
  assert.equal((await post(port, '/api/settings', { key: 'nope.key', value: 1 })).status, 400);
  assert.equal((await post(port, '/api/settings', { key: 'pieweb.apiKey', value: 'x' })).status, 400);
  assert.equal((await post(port, '/api/settings', {})).status, 400);
});

test('worker: settings mutation — SDK keys persist through a fresh SettingsManager read-back', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wcwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wagent-'));
  const manager = sdk.SettingsManager.create(cwd, agentDir);
  const { port } = await startApp(t, { cwd, agentDir, settingsManager: manager });
  const r = await post(port, '/api/settings', { key: 'compaction.enabled', value: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.updated[0].value, false);
  const fresh = sdk.SettingsManager.create(cwd, agentDir);
  assert.equal(fresh.getCompactionEnabled(), false, 'typed setter + flush persisted to settings.json');
  assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8')).compaction.enabled, false);
  // Enum + typed setter + dotted key + object form.
  const r2 = await post(port, '/api/settings', { settings: { steeringMode: 'all', 'terminal.showImages': false, theme: 'pi-dark' } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  const fresh2 = sdk.SettingsManager.create(cwd, agentDir);
  assert.equal(fresh2.getSteeringMode(), 'all');
  assert.equal(fresh2.getShowImages(), false);
  assert.equal(fresh2.getTheme(), 'pi-dark');
  // modelThinkingLevels object form.
  const r3 = await post(port, '/api/settings', { key: 'modelThinkingLevels', value: { 'prov-a/m1': 'low' } });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  const fresh3 = sdk.SettingsManager.create(cwd, agentDir);
  assert.equal(fresh3.getModelThinkingLevel('prov-a', 'm1'), 'low');
  // PATCH works too.
  const patched = await fetch(`${base(port)}/api/settings`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'retry.enabled', value: false }),
  });
  assert.equal(patched.status, 200);
  assert.equal(sdk.SettingsManager.create(cwd, agentDir).getRetryEnabled(), false);
});

test('worker: settings mutation errors — unknown 400, bad value 400, unsupported SDK key 501', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wcwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-wagent-'));
  const manager = sdk.SettingsManager.create(cwd, agentDir);
  const { port } = await startApp(t, { cwd, agentDir, settingsManager: manager });
  const unknown = await post(port, '/api/settings', { key: 'noSuchSetting', value: 1 });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /unknown setting key/);
  const badValue = await post(port, '/api/settings', { key: 'steeringMode', value: 'bogus' });
  assert.equal(badValue.status, 400);
  assert.match(badValue.body.error, /steeringMode/);
  const unsupported = await post(port, '/api/settings', { key: 'compaction.reserveTokens', value: 100 });
  assert.equal(unsupported.status, 501);
  assert.match(unsupported.body.error, /no SettingsManager setter/);
  const unsupported2 = await post(port, '/api/settings', { key: 'defaultTools', value: ['read'] });
  assert.equal(unsupported2.status, 501);
  // Batch validation is all-or-nothing: the valid key must not be applied.
  const mixed = await post(port, '/api/settings', { settings: { 'pieweb.theme': 'light', steeringMode: 'bogus' } });
  assert.equal(mixed.status, 400);
  const state = await get(port, '/api/settings');
  assert.notEqual(state.body.settings['pieweb.theme'], 'light', 'failed batch applied nothing');
  // Project scope is not supported.
  const scoped = await post(port, '/api/settings', { key: 'theme', value: 'x', scope: 'project' });
  assert.equal(scoped.status, 400);
});

// ---- Transcript restore (read-only) ---------------------------------------
// GET /api/sessions/:id/transcript returns the transcript in the UI
// shape only — { sessionId, live, uiMessages, thinkingLevel, model }.
// The SDK projection's `entries`/`messages` were dropped (fix-payload):
// they sent the same transcript two more times in different shapes
// (~1 MB for 150 turns vs ~238 KB uiMessages-only) and no consumer
// reads them — PaneDocument reads only uiMessages (+ model/thinkingLevel).
test('worker: transcript — unknown session 404', async (t) => {
  const { port } = await startApp(t);
  const r = await get(port, '/api/sessions/no-such-session/transcript');
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'unknown session');
});

test('worker: transcript — saved session returns its entries in order', async (t) => {
  const { port, cwd } = await startApp(t, { modelRuntimeFactory: async () => fakeRuntime });
  const { sm } = await realSessionManager(t, cwd); // user, assistant, user
  const r = await get(port, `/api/sessions/${sm.getSessionId()}/transcript`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sessionId, sm.getSessionId());
  assert.equal(r.body.live, false, 'saved session: projection is the on-disk snapshot');
  // Transcript-route shape (fix-payload): uiMessages only — no duplicated
  // SDK `entries`/`messages` fields carrying the same transcript again.
  assert.ok(!('entries' in r.body), 'no duplicated entries field');
  assert.ok(!('messages' in r.body), 'no duplicated messages field');
  assert.deepEqual(
    r.body.uiMessages.map((m) => m.text),
    ['first prompt', 'reply', 'second prompt'],
    'uiMessages in leaf-path order',
  );
  assert.equal(r.body.uiMessages.length, 3);
  assert.equal(r.body.uiMessages[0].role, 'user');
  assert.equal(r.body.uiMessages[0].text, 'first prompt');
  assert.equal(r.body.uiMessages[1].role, 'assistant');
  assert.equal(r.body.uiMessages[1].text, 'reply');
  assert.equal(r.body.thinkingLevel, 'off');
  // Read-only: the file is untouched and the worker did not claim/switch.
  assert.equal(sm.getEntryCount(), 3);
});

test('worker: transcript — response carries each message text exactly once (no second copy)', async (t) => {
  const { port, cwd } = await startApp(t, { modelRuntimeFactory: async () => fakeRuntime });
  const { sm } = await realSessionManager(t, cwd); // user, assistant, user
  const raw = await (await fetch(`${base(port)}/api/sessions/${sm.getSessionId()}/transcript`)).text();
  const body = JSON.parse(raw);
  assert.deepEqual(Object.keys(body).sort(), ['live', 'model', 'sessionId', 'thinkingLevel', 'uiMessages'],
    'transcript route returns exactly the uiMessages-only shape');
  // Size/regression guard: each message text occurs exactly once in the
  // raw body — a second copy (entries/messages) would make it 2-4x.
  for (const text of ['first prompt', 'reply', 'second prompt']) {
    assert.equal(raw.split(text).length - 1, 1, `message text ${JSON.stringify(text)} appears exactly once`);
  }
  assert.ok(raw.length < 2 * JSON.stringify(body.uiMessages).length,
    `total body (${raw.length} B) is < 2x the uiMessages payload (${JSON.stringify(body.uiMessages).length} B)`);
});

test('worker: transcript — live session returns the live manager projection, empty session is an empty list', async (t) => {
  const sdk = await loadSdk();
  const session = new FakeSession();
  const { port, app, cwd } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  // Empty live session: real in-memory manager, no entries.
  const emptySm = sdk.SessionManager.inMemory(cwd);
  session.sessionManager = emptySm;
  app.state.liveSessionId = 'empty-live-id';
  const empty = await get(port, '/api/sessions/empty-live-id/transcript');
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.equal(empty.body.sessionId, 'empty-live-id');
  assert.equal(empty.body.live, true);
  assert.deepEqual(empty.body.uiMessages, []);
  assert.ok(!('entries' in empty.body), 'no duplicated entries field');
  assert.ok(!('messages' in empty.body), 'no duplicated messages field');
  assert.equal(empty.body.thinkingLevel, 'off');
  assert.equal(empty.body.model, null);
  // Live session with entries: same 3-entry fixture as the saved test.
  const { sm } = await realSessionManager(t, cwd);
  session.sessionManager = sm;
  app.state.liveSessionId = sm.getSessionId();
  const live = await get(port, `/api/sessions/${sm.getSessionId()}/transcript`);
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.live, true);
  assert.ok(!('entries' in live.body), 'no duplicated entries field');
  assert.ok(!('messages' in live.body), 'no duplicated messages field');
  assert.equal(live.body.uiMessages.length, 3);
  assert.equal(live.body.uiMessages[2].text, 'second prompt');
  assert.equal(live.body.model.modelId, 'test-model');
  // Still read-only: no session switch, no claim beyond the live id.
  assert.equal(app.state.liveSessionId, sm.getSessionId());
});

test('worker: /api/state carries the live session snapshot with messages', async (t) => {
  const session = new FakeSession();
  const { port, app } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  // The snapshot projects the live session's AgentMessage[] into UI shape.
  session.messages = [
    { role: 'user', content: 'hello state', timestamp: Date.now() },
    { role: 'assistant', content: [{ type: 'text', text: 'hi back' }] },
  ];
  const state = await get(port, '/api/state');
  assert.equal(state.status, 200, JSON.stringify(state.body));
  assert.ok(state.body.session, '/api/state must carry a session object');
  assert.equal(state.body.session.id, app.state.liveSessionId);
  assert.equal(state.body.session.messages.length, 2);
  assert.equal(state.body.session.messages[0].text, 'hello state');
  assert.equal(state.body.session.messages[1].text, 'hi back');
});

// ---- Skills / prompt templates / MCP servers / packages -------------------
function seedSkill(dir, name, description) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
}

test('worker: /api/skills — live session resourceLoader wins; no session falls back to real loadSkills', async (t) => {
  const session = new FakeSession({
    resourceLoader: {
      getSkills: () => ({ skills: [
        { name: 'live-one', description: 'Live skill one', baseDir: '/nowhere/pkg' },
        { name: 'live-two', description: '', baseDir: '/nowhere/pkg' },
      ], diagnostics: [] }),
    },
  });
  const { port } = await startApp(t, { createSession: makeFactory(session) });
  const live = await get(port, '/api/skills');
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.source, 'live-session');
  assert.equal(live.body.total, 2);
  assert.deepEqual(live.body.skills.map((s) => s.name), ['live-one', 'live-two']);
  assert.equal(live.body.skills[0].description, 'Live skill one');
  assert.equal(live.body.skills[0].scope, 'package');
  assert.ok(!('baseDir' in live.body.skills[0]), 'no paths leak into skill rows');
  // No live session: real loadSkills over temp dirs seeded with real SKILL.md files.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-skcwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-skagent-'));
  seedSkill(path.join(agentDir, 'skills', 'seed-skill'), 'seed-skill', 'Seeded global skill');
  seedSkill(path.join(cwd, '.pi', 'skills', 'proj-skill'), 'proj-skill', 'Seeded project skill');
  const plain = await startApp(t, { cwd, agentDir });
  const listed = await get(plain.port, '/api/skills');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.source, 'loadSkills');
  assert.equal(listed.body.total, 2);
  const byName = new Map(listed.body.skills.map((s) => [s.name, s]));
  assert.equal(byName.get('seed-skill').scope, 'user');
  assert.equal(byName.get('seed-skill').description, 'Seeded global skill');
  assert.equal(byName.get('proj-skill').scope, 'project');
});

test('worker: /api/prompt-templates — live session lists them; no session is an honest 200 + SDK reason', async (t) => {
  const session = new FakeSession({
    promptTemplates: [
      { name: 'demo', description: 'Demo template', filePath: '/nowhere/agent/prompts/demo.md' },
    ],
  });
  const { port } = await startApp(t, { createSession: makeFactory(session) });
  const live = await get(port, '/api/prompt-templates');
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.source, 'live-session');
  assert.equal(live.body.total, 1);
  assert.equal(live.body.templates[0].name, 'demo');
  assert.equal(live.body.templates[0].description, 'Demo template');
  assert.ok(!('filePath' in live.body.templates[0]), 'no paths leak into template rows');
  const plain = await startApp(t);
  const empty = await get(plain.port, '/api/prompt-templates');
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual(empty.body.templates, []);
  assert.match(empty.body.error, /loadPromptTemplates is not exported/);
});

test('worker: /api/mcp — config files only, no credentials leak; project merges when trusted; tools mark connected', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcpcwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcpagent-'));
  fs.writeFileSync(path.join(agentDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      'g-srv': { command: 'node', args: ['x.js'], description: 'Global server', headers: { Authorization: 'Bearer DO-NOT-LEAK' }, env: { TOKEN: 'DO-NOT-LEAK' } },
      shared: { command: '/bin/true', description: 'Shared server' },
    },
  }));
  fs.mkdirSync(path.join(cwd, '.pi'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.pi', 'mcp.json'), JSON.stringify({
    mcpServers: {
      'p-srv': { url: 'https://example.invalid/mcp', description: 'Project server' },
      shared: { enabled: false },
    },
  }));
  // No live session: trust unknown, project file excluded.
  const plain = await startApp(t, { cwd, agentDir });
  const untrusted = await get(plain.port, '/api/mcp');
  assert.equal(untrusted.status, 200, JSON.stringify(untrusted.body));
  assert.equal(untrusted.body.projectTrusted, false);
  assert.equal(untrusted.body.total, 2);
  assert.deepEqual(untrusted.body.servers.map((s) => s.name).sort(), ['g-srv', 'shared']);
  const gSrv = untrusted.body.servers.find((s) => s.name === 'g-srv');
  assert.equal(gSrv.scope, 'global');
  assert.equal(gSrv.transport, 'stdio');
  assert.equal(gSrv.status, 'unknown');
  assert.equal(JSON.stringify(untrusted.body).includes('DO-NOT-LEAK'), false, 'no header/env secret leaks');
  assert.ok(!('command' in gSrv) && !('headers' in gSrv) && !('env' in gSrv) && !('args' in gSrv));
  // Live session, trusted project, one connected server via an mcp__ tool.
  // The tool carries exposure "deferred": that is what the SDK reports
  // for the default codemode exposure (config "codemode" maps to
  // ToolExposure "deferred"), and it still counts as connected — a
  // codemode-exposure tool is a live, connected server, not a failed one.
  const session = new FakeSession({
    tools: [
      { name: 'read', description: 'Read' },
      { name: 'mcp__g-srv__some_tool', description: 'MCP tool', exposure: 'deferred' },
      { name: 'mcp__g-srv__other_tool', description: 'Second MCP tool', exposure: 'deferred' },
    ],
    extensionRunner: { createContext: () => ({ isProjectTrusted: () => true }) },
  });
  const live = await startApp(t, { cwd, agentDir, createSession: makeFactory(session) });
  const merged = await get(live.port, '/api/mcp');
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.body.projectTrusted, true);
  assert.equal(merged.body.total, 3);
  const byName = new Map(merged.body.servers.map((s) => [s.name, s]));
  assert.equal(byName.get('g-srv').status, 'connected');
  assert.equal(byName.get('g-srv').toolCount, 2, 'both codemode-exposure tools count');
  assert.equal(byName.get('g-srv').exposure, 'deferred', 'default codemode exposure reads as deferred');
  assert.equal(byName.get('p-srv').scope, 'project');
  assert.equal(byName.get('p-srv').transport, 'http');
  assert.equal(byName.get('p-srv').status, 'unknown');
  // Override-only project entry: keeps the global transport, flips enabled, scope project.
  assert.equal(byName.get('shared').scope, 'project');
  assert.equal(byName.get('shared').enabled, false);
  assert.equal(byName.get('shared').transport, 'stdio');
  assert.match(merged.body.note, /no live MCP server list/);
});

test('worker: /api/extensions lists the live session real extensions; PATCH toggles a builtin persistently, inline is 501, unknown is 404', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-extcwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-extagent-'));
  const ext = (p, tools) => ({
    path: p, hidden: true, replaceable: true,
    sourceInfo: { source: 'builtin', scope: 'temporary', origin: 'top-level' },
    tools: new Map((tools || []).map((n) => [n, {}])),
  });
  const session = new FakeSession({
    resourceLoader: {
      getExtensions: () => ({
        extensions: [
          ext('builtin:codemode', ['codemode']),
          ext('builtin:tool-search', ['tool_search']),
          ext('builtin:mcp', []),
          // An inline extension the session really has: listed, but the
          // SDK exposes no way to disable it — canToggle must be false
          // and the toggle must be 501, never a faked success.
          { path: '<inline:pendant-native-goals>', hidden: false, replaceable: false,
            sourceInfo: { source: 'inline', scope: 'temporary', origin: 'top-level' },
            tools: new Map() },
        ],
        errors: [],
      }),
    },
  });
  const factory = makeFactory(session);
  const { port } = await startApp(t, { cwd, agentDir, createSession: factory });
  // The worker passes the persisted disabled list into the factory on start.
  assert.deepEqual(factory.calls[0].disabledBuiltinExtensions, [], 'nothing disabled yet');

  const listed = await get(port, '/api/extensions');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.total, 4);
  assert.equal(listed.body.enabledCount, 4);
  assert.equal(listed.body.live, true);
  const byPath = new Map(listed.body.extensions.map((e) => [e.path, e]));
  assert.equal(byPath.get('builtin:codemode').badge, 'BUILT-IN');
  assert.equal(byPath.get('builtin:codemode').canToggle, true);
  assert.equal(byPath.get('builtin:codemode').loaded, true);
  assert.deepEqual(byPath.get('builtin:codemode').tools, ['codemode']);
  assert.equal(byPath.get('<inline:pendant-native-goals>').badge, 'INLINE');
  assert.equal(byPath.get('<inline:pendant-native-goals>').enabled, true);
  assert.equal(byPath.get('<inline:pendant-native-goals>').canToggle, false, 'no SDK API disables an inline extension');
  assert.ok(!('resolvedPath' in byPath.get('builtin:mcp')), 'no loader internals leak');

  // Disable mcp: persists to the agent-dir file and re-lists as disabled.
  const patch = (name, enabled) => fetch(`${base(port)}/api/extensions/${encodeURIComponent(name)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }),
  });
  const off = await patch('mcp', false);
  assert.equal(off.status, 200, JSON.stringify(await off.clone().json().catch(() => null)));
  const offBody = await off.json();
  assert.equal(offBody.appliesOn, 'next session start');
  const mcpRow = offBody.extensions.find((e) => e.name === 'mcp');
  assert.equal(mcpRow.enabled, false);
  assert.equal(mcpRow.loaded, true, 'the running session still has mcp loaded — the toggle applies on the next session start, it never disposes a live turn');
  assert.equal(offBody.enabledCount, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, 'wepi-disabled-extensions.json'), 'utf8')), ['mcp']);
  // The running session is untouched (no mid-turn dispose to apply a
  // toggle); the NEXT session start carries the disabled list.
  const created = await post(port, '/api/sessions', {});
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(factory.calls[factory.calls.length - 1].disabledBuiltinExtensions, ['mcp']);
  // Re-enable: file empties again.
  const on = await patch('mcp', true);
  assert.equal(on.status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, 'wepi-disabled-extensions.json'), 'utf8')), []);
  assert.equal((await on.json()).enabledCount, 4);

  const inline = await patch('pendant-native-goals', false);
  assert.equal(inline.status, 501, 'inline toggle must fail honestly, not fake success');
  assert.match((await inline.json()).error, /no enable\/disable API/);
  const unknown = await patch('no-such-extension', false);
  assert.equal(unknown.status, 404);
  const bad = await patch('mcp', 'yes');
  assert.equal(bad.status, 400);
});

test('worker: /api/extensions with no live session still lists the three known builtins (live:false)', async (t) => {
  const { port, agentDir } = await startApp(t);
  fs.writeFileSync(path.join(agentDir, 'wepi-disabled-extensions.json'), JSON.stringify(['tool-search']));
  const listed = await get(port, '/api/extensions');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.live, false);
  assert.equal(listed.body.total, 3);
  assert.equal(listed.body.enabledCount, 2);
  const byName = new Map(listed.body.extensions.map((e) => [e.name, e]));
  assert.equal(byName.get('tool-search').enabled, false);
  assert.equal(byName.get('tool-search').loaded, false);
  assert.equal(byName.get('codemode').enabled, true);
  assert.ok(listed.body.extensions.every((e) => e.kind === 'builtin' && e.canToggle), 'no faked inline rows without a live session');
});

test('worker: /api/extensions keeps a builtin row when the live session never loaded it (disabled, then re-enabled)', async (t) => {
  // A session started while mcp was disabled never loads it — the row
  // must still be listed (enabled:false / loaded:false) so it can be
  // re-enabled, not vanish until the next session start.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-extcwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-extagent-'));
  fs.writeFileSync(path.join(agentDir, 'wepi-disabled-extensions.json'), JSON.stringify(['mcp']));
  const ext = (p) => ({ path: p, hidden: true, replaceable: true, sourceInfo: { source: 'builtin', scope: 'temporary', origin: 'top-level' }, tools: new Map() });
  const session = new FakeSession({
    resourceLoader: { getExtensions: () => ({ extensions: [ext('builtin:codemode'), ext('builtin:tool-search')], errors: [] }) },
  });
  const { port } = await startApp(t, { cwd, agentDir, createSession: makeFactory(session) });
  const listed = await get(port, '/api/extensions');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.total, 3);
  assert.equal(listed.body.enabledCount, 2);
  const mcp = listed.body.extensions.find((e) => e.name === 'mcp');
  assert.equal(mcp.enabled, false);
  assert.equal(mcp.loaded, false);
  const on = await fetch(`${base(port)}/api/extensions/mcp`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
  assert.equal(on.status, 200);
  const onBody = await on.json();
  assert.equal(onBody.total, 3, 're-enabled mcp stays listed even though this session never loaded it');
  assert.equal(onBody.enabledCount, 3);
  assert.equal(onBody.extensions.find((e) => e.name === 'mcp').enabled, true);
  assert.equal(onBody.extensions.find((e) => e.name === 'mcp').loaded, false);
});

test('worker: clone and import create distinct saved sessions without replacing the active session', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-copy-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const manager = sdk.SessionManager.create(cwd);
  manager.appendMessage({ role: 'user', content: 'audit clone prompt', timestamp: Date.now() });
  manager.appendMessage({ role: 'assistant', content: 'audit clone answer', timestamp: Date.now() });
  manager.appendSessionInfo('Original');
  const original = manager.getSessionFile();
  const originalData = fs.readFileSync(original, 'utf8');
  const session = new FakeSession({ sessionManager: manager, sessionFile: original });
  const { port } = await startApp(t, { cwd, createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const clone = await post(port, '/api/sessions/clone', {});
  assert.equal(clone.status, 201, JSON.stringify(clone.body));
  const imported = await post(port, '/api/sessions/import', { path: original });
  assert.equal(imported.status, 201, JSON.stringify(imported.body));
  assert.equal(new Set([manager.getSessionId(), clone.body.sessionId, imported.body.sessionId]).size, 3);
  for (const id of [clone.body.sessionId, imported.body.sessionId]) {
    const transcript = await get(port, '/api/sessions/' + id + '/transcript');
    assert.equal(transcript.status, 200, JSON.stringify(transcript.body));
    assert.match(JSON.stringify(transcript.body.uiMessages), /audit clone prompt/);
  }
  const malformed = path.join(cwd, 'bad.jsonl');
  fs.writeFileSync(malformed, originalData + '{broken');
  assert.equal((await post(port, '/api/sessions/import', { path: malformed })).status, 400);
  assert.equal((await get(port, '/api/state')).body.session.id, manager.getSessionId());
  assert.equal(fs.readFileSync(original, 'utf8'), originalData);
});

test('worker: workspace file suggestions return relative names and skip dependency trees', async (t) => {
  const { port, cwd } = await startApp(t);
  fs.mkdirSync(path.join(cwd, 'nested'));
  fs.mkdirSync(path.join(cwd, 'node_modules'));
  fs.writeFileSync(path.join(cwd, 'nested', 'audit sample.txt'), 'fixture');
  fs.writeFileSync(path.join(cwd, 'node_modules', 'audit-hidden.txt'), 'fixture');
  const out = await get(port, '/api/autocomplete?trigger=%40&query=audit');
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.items, [{ label: 'nested/audit sample.txt', value: '@"nested/audit sample.txt"' }]);
  assert.deepEqual((await get(port, '/api/autocomplete?trigger=%40&query=nested%2Faud')).body.items, out.body.items);
});

test('worker: line-input terminal reads a reply in a running command and stops', async (t) => {
  const { port } = await startApp(t);
  const started = await post(port, '/api/terminal/sessions', {});
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const route = '/api/terminal/' + started.body.id;
  const cmd = process.platform === 'win32' ? 'set /p WEPI_AUDIT=READY' : 'printf READY; IFS= read -r WEPI_AUDIT; printf "READ:%s\\n" "$WEPI_AUDIT"';
  const sendLine = (text) => post(port, route + '/input', { text: text + '\n' });
  async function outputContains(text) {
    for (let i = 0; i < 80; i++) {
      const r = await get(port, route);
      if (r.body.output.includes(text)) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail('Terminal did not produce ' + text);
  }
  assert.equal((await sendLine(cmd)).status, 200);
  await outputContains('READY');
  assert.equal((await sendLine('audit-reply')).status, 200);
  if (process.platform === 'win32') assert.equal((await sendLine('echo READ:%WEPI_AUDIT%')).status, 200);
  await outputContains('READ:audit-reply');
  assert.equal((await post(port, route + '/stop', {})).status, 200);
  assert.equal((await sendLine('exit')).status, 409);
});

test('worker: project package toggles require trust and preserve global settings and package filters', async (t) => {
  const { cwd, agentDir } = { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-pkgproj-')), agentDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-pkgagent-')) };
  t.after(() => { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(agentDir, { recursive: true, force: true }); });
  const pkg = path.join(cwd, 'pkg');
  fs.mkdirSync(pkg);
  fs.mkdirSync(path.join(cwd, '.pi'));
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'audit-project', version: '1.0.0' }));
  const projectFile = path.join(cwd, '.pi', 'settings.json');
  const globalFile = path.join(agentDir, 'settings.json');
  const config = { source: pkg, extensions: ['!optional.ts'] };
  fs.writeFileSync(projectFile, JSON.stringify({ packages: [config] }));
  fs.writeFileSync(globalFile, JSON.stringify({ packages: [] }));
  const settingsManager = (await loadSdk()).SettingsManager.create(cwd, agentDir);
  settingsManager.setProjectTrusted(false);
  const { port } = await startApp(t, { cwd, agentDir, settingsManagerFactory: async () => settingsManager });
  const patch = async (enabled) => {
    const r = await fetch(base(port) + '/api/packages/audit-project', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled, scope: 'project' }) });
    return { status: r.status, body: await r.json() };
  };
  assert.equal((await patch(false)).status, 403);
  settingsManager.setProjectTrusted(true);
  const disabled = await patch(false);
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(disabled.body.enabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(projectFile, 'utf8')).packages, [{ ...config, autoload: false }]);
  const restored = await patch(true);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.enabled, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(projectFile, 'utf8')).packages, [{ ...config, autoload: true }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(globalFile, 'utf8')).packages, []);
});

test('worker: /api/packages/discover searches npm for Pi packages with pagination', async (t) => {
  const offline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  t.after(() => { if (offline !== undefined) process.env.PI_OFFLINE = offline; });
  const fetch = globalThis.fetch;
  const requests = [];
  t.mock.method(globalThis, 'fetch', (target, options) => {
    const url = new URL(target);
    if (url.hostname !== 'registry.npmjs.org') return fetch(target, options);
    requests.push(url);
    return Promise.resolve(Response.json({
      total: 60,
      objects: [{ package: { name: 'fixture-pi', version: '1.0.0', publisher: { username: 'fixture' } }, downloads: { monthly: 320 } }],
    }));
  });
  const { port } = await startApp(t);
  const first = await get(port, '/api/packages/discover');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, {
    total: 60, hasMore: true,
    results: [{ name: 'fixture-pi', version: '1.0.0', description: '', publisher: 'fixture', downloads: 320, updated: null }],
  });
  assert.equal(requests[0].pathname, '/-/v1/search');
  assert.equal(requests[0].searchParams.get('text'), 'keywords:pi-package');
  assert.equal(requests[0].searchParams.get('popularity'), '1');
  assert.equal((await get(port, '/api/packages/discover?q=fixture&sort=match&page=2')).status, 200);
  assert.equal(requests[1].searchParams.get('text'), 'fixture keywords:pi-package');
  assert.equal(requests[1].searchParams.get('quality'), '1');
  assert.equal(requests[1].searchParams.get('from'), '25');
  assert.equal((await get(port, '/api/packages/discover?page=0')).status, 400);
  assert.equal(requests.length, 2);
});

test('worker: /api/packages — real DefaultPackageManager: local install/list/detail/update-all/remove; PATCH enable/disable via autoload:false', async (t) => {
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-pkg-'));
  fs.mkdirSync(path.join(pkgDir, 'skills', 'pkg-skill'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@probe/local-pkg', version: '1.2.3', description: 'A local probe package',
    pi: { skills: ['skills/pkg-skill'], prompts: ['prompts/hello.md'] },
  }));
  fs.writeFileSync(path.join(pkgDir, 'skills', 'pkg-skill', 'SKILL.md'), '---\nname: pkg-skill\ndescription: Skill shipped by the probe package.\n---\n\n# Pkg skill\n');
  fs.writeFileSync(path.join(pkgDir, 'prompts', 'hello.md'), '---\ndescription: Prompt shipped by the probe package.\n---\n\nSay hello: $1\n');
  const { port } = await startApp(t);
  const empty = await get(port, '/api/packages');
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual(empty.body.packages, []);
  const installed = await post(port, '/api/packages', { source: pkgDir, scope: 'global' });
  assert.equal(installed.status, 200, JSON.stringify(installed.body));
  assert.equal(installed.body.installed, true);
  const listed = await get(port, '/api/packages');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.total, 1);
  const pkg = listed.body.packages[0];
  assert.equal(pkg.name, '@probe/local-pkg');
  assert.equal(pkg.version, '1.2.3');
  assert.equal(pkg.description, 'A local probe package');
  assert.equal(pkg.scope, 'user');
  assert.equal(pkg.installed, true);
  assert.deepEqual(pkg.capabilities, { extensions: 0, skills: 1, prompts: 1 });
  assert.equal(pkg.category, 'skill · prompt');
  assert.ok(!('installedPath' in pkg) && !('packageRoot' in pkg), 'no paths leak into package rows');
  assert.equal(listed.body.capabilitiesAvailable, true);
  const detail = await get(port, `/api/packages/${encodeURIComponent('@probe/local-pkg')}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.name, '@probe/local-pkg');
  const unknown = await get(port, '/api/packages/no-such-package');
  assert.equal(unknown.status, 404);
  const bad = await post(port, '/api/packages', { source: '   ', scope: 'global' });
  assert.equal(bad.status, 400);
  // PATCH enable/disable: no PackageManager.enable() in the SDK,
  // but {source, autoload:false} via setPackages()+flush() disables the
  // package's resources; a plain string re-enables.
  const listedBefore = await get(port, '/api/packages');
  assert.equal(listedBefore.body.packages[0].enabled, true);
  const disabled = await fetch(`${base(port)}/api/packages/${encodeURIComponent('@probe/local-pkg')}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
  assert.equal(disabled.status, 200, JSON.stringify(await disabled.clone().json().catch(() => null)));
  const disabledBody = await disabled.json();
  assert.equal(disabledBody.enabled, false);
  assert.equal(disabledBody.filtered, true);
  const listedDisabled = await get(port, '/api/packages');
  assert.equal(listedDisabled.body.packages[0].enabled, false);
  assert.equal(listedDisabled.body.packages[0].capabilities, null, 'disabled package contributes no resources');
  const enabled = await fetch(`${base(port)}/api/packages/${encodeURIComponent('@probe/local-pkg')}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
  assert.equal(enabled.status, 200, JSON.stringify(await enabled.clone().json().catch(() => null)));
  assert.equal((await enabled.json()).enabled, true);
  const listedEnabled = await get(port, '/api/packages');
  assert.equal(listedEnabled.body.packages[0].enabled, true);
  assert.deepEqual(listedEnabled.body.packages[0].capabilities, { extensions: 0, skills: 1, prompts: 1 });
  const badPatch = await fetch(`${base(port)}/api/packages/${encodeURIComponent('@probe/local-pkg')}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
  assert.equal(badPatch.status, 400);
  const unknownPatch = await fetch(`${base(port)}/api/packages/no-such-package`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
  assert.equal(unknownPatch.status, 404);
  const updated = await post(port, '/api/packages/update-all', {});
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.updated, true);
  const removed = await fetch(`${base(port)}/api/packages/${encodeURIComponent('@probe/local-pkg')}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).removed, true);
  const after = await get(port, '/api/packages');
  assert.deepEqual(after.body.packages, []);
});

test('worker: /api/info carries skills, prompt templates, MCP servers and packages', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-infocwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-infoagent-'));
  seedSkill(path.join(agentDir, 'skills', 'info-skill'), 'info-skill', 'Info skill');
  fs.writeFileSync(path.join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers: { 'info-mcp': { command: '/bin/true', description: 'Info MCP' } } }));
  const session = new FakeSession({
    promptTemplates: [{ name: 'info-tpl', description: 'Info template', filePath: path.join(agentDir, 'prompts', 'info.md') }],
  });
  const { port } = await startApp(t, {
    cwd, agentDir, createSession: makeFactory(session),
    settingsManagerFactory: async () => sdk.SettingsManager.create(cwd, agentDir),
  });
  const r = await get(port, '/api/info');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.skills.length, 1);
  assert.equal(r.body.skills[0].name, 'info-skill');
  assert.equal(r.body.promptTemplates.length, 1);
  assert.equal(r.body.promptTemplates[0].name, 'info-tpl');
  assert.equal(r.body.mcpServers.length, 1);
  assert.equal(r.body.mcpServers[0].name, 'info-mcp');
  assert.deepEqual(r.body.packages, []);
});

// ---- Stale session-pane worker --------------------------------------------
// A session-pane worker loaded its session file once at startup and never
// re-read it, so appends from the workspace worker (which had adopted the
// same session via fork) never reached the pane — snapshot and transcript
// both stayed at the fork-time messages even after a full page reload.

test('worker: session-pane worker reloads its session file on /api/state when another worker appended', async (t) => {
  const sdk = await loadSdk();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-stalecwd-'));
  // A persisted session with 2 messages, as the fork would leave it.
  const sm = sdk.SessionManager.create(cwd);
  sm.appendMessage({ role: 'user', content: 'seed user one', timestamp: Date.now() });
  sm.appendMessage({ role: 'assistant', content: 'seed assistant one', timestamp: Date.now() });
  const sourceId = sm.getSessionId();
  const sourceFile = sm.getSessionFile();
  // Session-pane worker for that session (real SDK factory, no model):
  // pass the seed cwd AND the session id, so the worker is scoped to
  // the session exactly like a production pane worker (WEPI_SESSION_ID).
  const { port, app } = await startApp(t, { cwd, sessionId: sourceId, modelRuntimeFactory: async () => fakeRuntime });
  const opened = await post(port, `/api/sessions/${sourceId}/open`, {});
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.equal(app.state.liveSessionId, sourceId);
  let st = await get(port, '/api/state');
  assert.equal(st.body.session.messages.length, 2, 'pane starts with the fork-time 2 messages');
  // Another worker appends to the same file (the workspace worker's
  // bash turns in the repro): a throwaway manager on the same file.
  const other = sdk.SessionManager.open(sourceFile, path.dirname(sourceFile));
  other.appendMessage({ role: 'user', content: 'late user from the other worker', timestamp: Date.now() });
  // 4, not 3: opening the session above appended a thinking_level_change
  // setup entry to the file (SDK createAgentSession behaviour, also seen
  // in the fork tests) — a setup entry, not a message.
  assert.equal(other.getEntryCount(), 4);
  // The pane worker's next /api/state must see it — reload from disk.
  st = await get(port, '/api/state');
  assert.equal(st.body.session.messages.length, 3, 'pane reloads the file on state: 3 messages now');
  assert.ok(JSON.stringify(st.body.session.messages).includes('late user from the other worker'));
  const tr = await get(port, `/api/sessions/${sourceId}/transcript`);
  assert.equal(tr.body.uiMessages.length, 3, 'transcript route reloads too');
  // A second /api/state with no further appends does not reload again
  // (same count, no factory churn): the live session object is stable.
  const liveBefore = app.state.liveSession;
  st = await get(port, '/api/state');
  assert.equal(st.body.session.messages.length, 3);
  assert.equal(app.state.liveSession, liveBefore, 'no reload when the file did not change');
  if (app.state.liveSession) app.state.liveSession.dispose();
});

test('worker: transfer-out switches back to the previous session and acks; deferred past a running turn', async (t) => {
  const sent = [];
  const send = (msg) => { sent.push(msg); };
  const sPrev = new FakeSession({ sessionManager: { getSessionId: () => 'sess-prev' } });
  const sFork = new FakeSession({ sessionManager: { getSessionId: () => 'sess-fork' } });
  const sessions = [sPrev, sFork, sPrev];
  let n = 0;
  const factory = async (args) => {
    const session = sessions[n++] || sPrev;
    return { session, modelFallbackMessage: '', method: 'test' };
  };
  factory.calls = [];
  const { app } = await startApp(t, { createSession: factory, send, modelRuntimeFactory: async () => fakeRuntime });
  assert.equal(app.state.liveSessionId, 'sess-prev', 'auto-start attaches the first session');
  // Replace (e.g. a fork) with the second session: previous is recorded.
  await app.replaceLiveSession({ cwd: app.state.cwd, agentDir: app.state.agentDir, sessionId: 'sess-fork' });
  assert.equal(app.state.liveSessionId, 'sess-fork');
  assert.equal(app.state.previousLiveSessionId, 'sess-prev');
  assert.ok(sent.some((m) => m.type === 'claim' && m.sessionId === 'sess-fork'), 'adopting a session claims it with the supervisor');
  // Transfer-out while streaming defers; the turn end honours it.
  sFork.setStreaming(true);
  await app.handleSupervisorMessage({ type: 'transfer-out', sessionId: 'sess-fork' });
  assert.equal(app.state.pendingTransferOut, 'sess-fork', 'deferred past the running turn');
  assert.ok(sent.some((m) => m.type === 'transfer-deferred' && m.sessionId === 'sess-fork'));
  assert.equal(app.state.liveSessionId, 'sess-fork', 'still the fork while streaming');
  sFork.setStreaming(false);
  sFork.emit({ type: 'agent_end' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(app.state.liveSessionId, 'sess-prev', 'switched back to the previous session at turn end');
  assert.ok(sent.some((m) => m.type === 'transferred' && m.sessionId === 'sess-fork'), 'transfer acked');
  assert.ok(sent.some((m) => m.type === 'release' && m.sessionId === 'sess-fork'), 'old claim released on detach');
});

test('worker: auto-start factory losing the race to an open does not overwrite the opened session', async (t) => {
  // The auto-start factory is slow (SDK import in production); an open
  // that lands while it is still starting used to be overwritten when
  // the stale factory result attached afterwards.
  const slow = new FakeSession({ sessionManager: { getSessionId: () => 'sess-slow' } });
  const opened = new FakeSession({ sessionManager: { getSessionId: () => 'sess-opened' } });
  let slowDisposed = false;
  slow.dispose = () => { slowDisposed = true; };
  let calls = 0;
  const factory = async () => {
    calls++;
    if (calls === 1) {
      await new Promise((r) => setTimeout(r, 150));
      return { session: slow, modelFallbackMessage: '', method: 'test-slow' };
    }
    return { session: opened, modelFallbackMessage: '', method: 'test-open' };
  };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-racecwd-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-raceagent-'));
  process.env.WEPI_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-raceruntime-'));
  const sdkInfo = await probeSdk();
  const app = createWorkerApp({ cwd, key: 'ws-race', sdkInfo, agentDir, send: null, createSession: factory, autoStartLiveSession: true, modelRuntimeFactory: async () => fakeRuntime });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  // Open while the auto-start factory is still in flight.
  await new Promise((r) => setTimeout(r, 10));
  await app.replaceLiveSession({ cwd, agentDir, sessionId: null });
  assert.equal(app.state.liveSession, opened, 'opened session attached');
  // The auto-start promise was overwritten by the replace (its field now
  // holds the replace result), so wait out the slow factory directly.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(app.state.liveSession, opened, 'stale auto-start result did not overwrite it');
  assert.ok(slowDisposed, 'stale auto-start session was disposed, not leaked');
});

test('worker: turn start/end reports streaming status to the supervisor', async (t) => {
  // The supervisor's idle-release check must not stop a worker mid-turn:
  // it reads entry.streaming, which only moves when the worker sends a
  // {type:'status'} IPC message. The supervisor already handled that
  // message, but nothing ever sent it — the guard was hollow.
  const session = new FakeSession();
  const factory = makeFactory(session);
  const sent = [];
  let app;
  const send = (msg) => {
    sent.push(msg);
    // Answer queue IPC immediately so the turn-end drain does not wait out
    // its 5s ack timeout.
    if (msg.type && msg.type.startsWith('queue-') && msg.requestId && app) {
      app.handleQueueAck({ type: 'queue-ack', requestId: msg.requestId, ok: true, entries: [] });
    }
  };
  ({ app } = await startApp(t, { createSession: factory, send, modelRuntimeFactory: async () => fakeRuntime }));
  const status = () => sent.filter((m) => m.type === 'status').map((m) => m.streaming);
  session.emit({ type: 'agent_start' });
  assert.deepEqual(status(), [true], 'turn start reports streaming');
  session.emit({ type: 'agent_end' });
  assert.deepEqual(status(), [true, false], 'turn end reports idle');
  session.emit({ type: 'agent_start' });
  session.emit({ type: 'agent_settled', aborted: true });
  assert.deepEqual(status(), [true, false, true, false], 'settled (e.g. abort) reports idle');
});

test('perf: bash_execution_update does not duplicate bash_chunk frames (one chunk per shell chunk)', async (t) => {
  // Measured 2026-11-28: every shell chunk arrived twice over SSE — once
  // from runBash's executeBash callback ({ terminalId, delta }) and once
  // from this session event (bare { delta }). Nothing consumes bash_chunk
  // client-side (the turn's output reaches the UI via the snapshot), so
  // the event forward was pure 2x stream traffic and is now dropped.
  const session = new FakeSession();
  const { app, port } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const frames = [];
  const fakeRes = { write: (d) => frames.push(String(d)) };
  app.state.sse.add(fakeRes, ['*']);
  session.emit({ type: 'bash_execution_update', delta: 'dup-delta\n' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(
    frames.filter((f) => f.includes('bash_chunk')).length, 0,
    'the session event alone must broadcast no bash_chunk',
  );
  // The runBash path still streams exactly one chunk per callback chunk.
  const started = await post(port, '/api/terminal/start', { command: 'echo hi' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await new Promise((r) => setTimeout(r, 200));
  const chunks = frames.filter((f) => f.includes('bash_chunk'));
  assert.equal(chunks.length, 1, `expected exactly one bash_chunk frame, got ${chunks.length}`);
  assert.ok(chunks[0].includes('hi\\n'), 'the one chunk carries the shell output');
});

test('perf: one session_changed broadcast per model turn (agent_start/end/settled used to send 3)', async (t) => {
  // Measured live 2026-11-29 (Ollama 0.5b, "ORANGE" turn): the turn window
  // carried 3 session_changed frames — agent_start (msgs=0, streaming=true),
  // agent_end (msgs=2, streaming=false) and agent_settled (byte-identical
  // to agent_end, same ms). The fix: agent_start sends no snapshot (its
  // only news is streaming=true, which the client already sets from the
  // agent_start frame), and agent_end/agent_settled share one deduped
  // broadcast point that drops a snapshot identical to the last one sent.
  const session = new FakeSession();
  const { app } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const frames = [];
  const fakeRes = { write: (d) => frames.push(String(d)) };
  app.state.sse.add(fakeRes, ['*']);
  // Let the attach + models-refresh broadcasts settle, then count only
  // what the turn itself emits.
  for (let i = 0; i < 20 && frames.filter((f) => f.includes('session_changed')).length < 2; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  frames.length = 0;
  const sc = () => frames.filter((f) => f.includes('session_changed'));
  session.emit({ type: 'agent_start' });
  assert.equal(sc().length, 0, 'agent_start sends no snapshot');
  assert.equal(frames.filter((f) => f.includes('"agent_start"')).length, 1, 'agent_start frame itself still sent');
  // The turn's output lands before agent_end, as in the live turn.
  session.messages = [
    { role: 'user', content: 'Reply with exactly the word ORANGE and nothing else.', timestamp: Date.now() },
    { role: 'assistant', content: [{ type: 'text', text: 'ORANGE' }] },
  ];
  session.emit({ type: 'agent_end' });
  assert.equal(sc().length, 1, 'agent_end sends the turn\'s one snapshot');
  assert.ok(sc()[0].includes('ORANGE'), 'that snapshot carries the turn output');
  assert.ok(sc()[0].includes('"streaming":false'), 'that snapshot marks the turn over');
  session.emit({ type: 'agent_settled', aborted: false });
  assert.equal(sc().length, 1, 'agent_settled must not re-send the identical snapshot');
  assert.equal(frames.filter((f) => f.includes('"agent_end"')).length, 1, 'agent_end frame itself still sent');
  assert.equal(frames.filter((f) => f.includes('"agent_settled"')).length, 1, 'agent_settled frame itself still sent');
});

test('perf: aborted turn still sends exactly one session_changed (agent_settled without agent_end)', async (t) => {
  // Abort path: agent_start then agent_settled, no agent_end. The settled
  // snapshot differs from the last broadcast (new messages, streaming
  // false), so it must go out — exactly once.
  const session = new FakeSession();
  const { app } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const frames = [];
  const fakeRes = { write: (d) => frames.push(String(d)) };
  app.state.sse.add(fakeRes, ['*']);
  for (let i = 0; i < 20 && frames.filter((f) => f.includes('session_changed')).length < 2; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  frames.length = 0;
  const sc = () => frames.filter((f) => f.includes('session_changed'));
  session.emit({ type: 'agent_start' });
  session.messages = [
    { role: 'user', content: 'say hi', timestamp: Date.now() },
    { role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
  ];
  session.emit({ type: 'agent_settled', aborted: true });
  assert.equal(sc().length, 1, 'aborted turn sends exactly one snapshot');
  assert.ok(sc()[0].includes('partial'), 'it carries the partial output');
});

test('perf: a turn with no new output sends no session_changed (nothing real changed)', async (t) => {
  // Failed-fast turn: agent_start then agent_end with no new messages.
  // The snapshot is identical to the last broadcast, so there is nothing
  // to send — but the lightweight agent_end frame must still arrive so
  // the client clears its streaming flag.
  const session = new FakeSession();
  const { app } = await startApp(t, { createSession: makeFactory(session), modelRuntimeFactory: async () => fakeRuntime });
  const frames = [];
  const fakeRes = { write: (d) => frames.push(String(d)) };
  app.state.sse.add(fakeRes, ['*']);
  for (let i = 0; i < 20 && frames.filter((f) => f.includes('session_changed')).length < 2; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  frames.length = 0;
  const sc = () => frames.filter((f) => f.includes('session_changed'));
  session.emit({ type: 'agent_start' });
  session.emit({ type: 'agent_end' });
  session.emit({ type: 'agent_settled', aborted: false });
  assert.equal(sc().length, 0, 'no new output means no snapshot re-send');
  assert.equal(frames.filter((f) => f.includes('"agent_end"')).length, 1, 'agent_end frame still sent');
  assert.equal(frames.filter((f) => f.includes('"agent_settled"')).length, 1, 'agent_settled frame still sent');
});
