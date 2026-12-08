'use strict';
// Real-SDK tests for the builtin-extension wiring: the live
// session loads the CLI builtin factories (codemode, tool-search, mcp) via
// a DefaultResourceLoader and calls bindExtensions({}). No model prompt is
// ever sent and no credential file is read. The MCP server under test is a
// tiny stdio echo server written to a temp dir; the agent dir is a temp dir
// pointed at by PI_CODING_AGENT_DIR BEFORE the SDK loads, so the MCP
// extension's default config loader (which reads getAgentDir(), not the
// agentDir option — see live-session.cjs) reads the seeded mcp.json.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcp-agent-'));
const TEST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcp-cwd-'));
process.env.PI_CODING_AGENT_DIR = TEST_AGENT_DIR;
process.env.WEPI_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcp-runtime-'));

// Minimal MCP server: initialize + tools/list (echo) + tools/call. Exits
// when stdin closes so a disposed session cannot orphan it.
const SERVER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcp-srv-'));
const SERVER_PATH = path.join(SERVER_DIR, 'mcp-echo-server.cjs');
fs.writeFileSync(SERVER_PATH, `'use strict';
const readline = require('node:readline');
const fs = require('node:fs');
const marker = require('node:path').join(__dirname, 'pid-' + process.pid);
fs.writeFileSync(marker, '');
process.on('exit', () => { try { fs.unlinkSync(marker); } catch {} });
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '0.1.0' } });
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') return reply({ tools: [{ name: 'echo', description: 'Echo tool', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] });
  if (msg.method === 'tools/call') return reply({ content: [{ type: 'text', text: 'echo:' + JSON.stringify(msg.params.arguments || {}) }] });
  if (msg.id !== undefined) reply({});
});
`);

function cleanup() {
  for (const pid of echoServerPids()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  try { fs.rmSync(TEST_AGENT_DIR, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(TEST_CWD, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(SERVER_DIR, { recursive: true, force: true }); } catch {}
}
const { after } = require('node:test');
after(cleanup);

const { probeSdk } = require('./pi-loader.cjs');
const { createDefaultLiveSession, disposeLiveSession } = require('./live-session.cjs');
const { createWorkerApp } = require('./worker.cjs');

function builtinPaths(loader) {
  const out = loader.getExtensions();
  return (out.extensions || []).map((e) => e.path);
}

async function startRealWorkerApp(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcp-wcwd-'));
  const sdkInfo = await probeSdk();
  const app = createWorkerApp({
    cwd, key: 'ws-mcp-test', sdkInfo, agentDir: TEST_AGENT_DIR, send: null,
    autoStartLiveSession: true,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  // Production teardown: disposeLiveSession kills the MCP stdio child;
  // a bare session.dispose() would orphan it (see the dispose test).
  t.after(async () => { try { await disposeLiveSession(app.state.liveSession); } catch {} });
  // Auto-start is scheduled via setImmediate; yield a tick so the promise exists.
  await new Promise((r) => setImmediate(r));
  await app.state.liveSessionReadyPromise;
  return { app, port, cwd };
}
async function get(port, p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`);
  return { status: r.status, body: await r.json() };
}
async function waitFor(fn, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

test('live-session: createDefaultLiveSession with disabledBuiltinExtensions omits that builtin (SDK loader option)', async () => {
  const { session, resourceLoader } = await createDefaultLiveSession({
    cwd: TEST_CWD, agentDir: TEST_AGENT_DIR, disabledBuiltinExtensions: ['mcp'],
  });
  try {
    const paths = builtinPaths(resourceLoader);
    assert.ok(paths.includes('builtin:codemode'), `codemode still loaded, got ${paths}`);
    assert.ok(paths.includes('builtin:tool-search'), `tool-search still loaded, got ${paths}`);
    assert.ok(!paths.includes('builtin:mcp'), `mcp must be absent, got ${paths}`);
    assert.deepEqual(builtinPaths(session.resourceLoader).sort(), paths.sort());
  } finally {
    await disposeLiveSession(session);
  }
});

test('live-session: createDefaultLiveSession loads the three CLI builtin extensions (no mcp.json = no-op)', async () => {
  // No mcp.json seeded yet: the session must still create fine.
  assert.equal(fs.existsSync(path.join(TEST_AGENT_DIR, 'mcp.json')), false);
  const { session, resourceLoader, modelFallbackMessage } = await createDefaultLiveSession({
    cwd: TEST_CWD, agentDir: TEST_AGENT_DIR,
  });
  try {
    assert.ok(resourceLoader, 'factory returns the resourceLoader');
    assert.equal(session.resourceLoader, resourceLoader, 'session uses the factory-built loader');
    const paths = builtinPaths(resourceLoader);
    assert.ok(paths.includes('builtin:codemode'), `codemode builtin loaded, got ${paths}`);
    assert.ok(paths.includes('builtin:tool-search'), `tool-search builtin loaded, got ${paths}`);
    assert.ok(paths.includes('builtin:mcp'), `mcp builtin loaded, got ${paths}`);
    // Same view through the session itself.
    assert.deepEqual(builtinPaths(session.resourceLoader).sort(), paths.sort());
    // No MCP server configured: no mcp__ tools, and codemode is NOT
    // auto-activated either — autoEnableCodemode only fires when a
    // codemode-exposure server actually connects (see the e2e test below,
    // where it IS active). The builtins are loaded; nothing is connected.
    const all = session.getAllTools().map((t) => t.name);
    assert.ok(all.includes('codemode'), 'codemode tool present');
    assert.ok(all.includes('tool_search'), 'tool_search tool present');
    assert.equal(all.filter((n) => n.startsWith('mcp__')).length, 0, 'no mcp__ tools without mcp.json');
    assert.ok(!session.getActiveToolNames().includes('codemode'), 'codemode activates only when an MCP server connects');
    assert.equal(session.model.provider, 'unknown', 'no provider is logged in; placeholder model');
    assert.ok(modelFallbackMessage);
  } finally {
    session.dispose();
  }
});

test('worker: /api/mcp with no mcp.json is an honest empty list and the live session is ready', async (t) => {
  assert.equal(fs.existsSync(path.join(TEST_AGENT_DIR, 'mcp.json')), false);
  const { port, app } = await startRealWorkerApp(t);
  assert.equal(app.state.liveSessionReady, true);
  const r = await get(port, '/api/mcp');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.servers, []);
  assert.equal(r.body.total, 0);
  const tools = await get(port, '/api/tools');
  assert.equal(tools.status, 200, JSON.stringify(tools.body));
  // No server connected, so codemode is not auto-activated (it activates
  // only when a codemode-exposure server connects — see the e2e test).
  assert.ok(!tools.body.active.includes('codemode'), 'codemode inactive with no MCP servers');
  assert.equal(tools.body.tools.filter((x) => x.name.startsWith('mcp__')).length, 0);
});

test('worker: /api/mcp reports a real stdio MCP server connected (codemode exposure: tool listed, model does not see it)', async (t) => {
  // Seed a real stdio MCP server in the temp agent dir. The config also
  // carries a bogus secret to keep the non-leak rule under test end to end.
  fs.writeFileSync(path.join(TEST_AGENT_DIR, 'mcp.json'), JSON.stringify({
    mcpServers: {
      echo: {
        command: process.execPath, args: [SERVER_PATH],
        description: 'Echo probe server',
        env: { ECHO_TOKEN: 'Bearer DO-NOT-LEAK' },
      },
    },
  }));
  t.after(() => { try { fs.rmSync(path.join(TEST_AGENT_DIR, 'mcp.json'), { force: true }); } catch {} });
  const { port, app } = await startRealWorkerApp(t);
  assert.equal(app.state.liveSessionReady, true);
  // The MCP server connects ~250ms after bindExtensions; poll until the
  // worker's connected derivation (live mcp__ tools) sees it.
  const connected = await waitFor(async () => {
    const r = await get(port, '/api/mcp');
    if (r.status !== 200) return null;
    const srv = (r.body.servers || []).find((s) => s.name === 'echo');
    return srv && srv.status === 'connected' ? srv : null;
  }, 'echo MCP server connected');
  assert.equal(connected.scope, 'global');
  assert.equal(connected.transport, 'stdio');
  assert.equal(connected.description, 'Echo probe server');
  assert.equal(connected.toolCount, 1, 'the echo server exposes exactly one tool');
  // Codemode default exposure: the SDK reports it as "deferred" — that is
  // the configured behaviour (config "codemode" maps to ToolExposure
  // "deferred"), not a misconfiguration. Do not "fix" this mapping.
  assert.equal(connected.exposure, 'deferred');
  const mcp = await get(port, '/api/mcp');
  assert.equal(JSON.stringify(mcp.body).includes('DO-NOT-LEAK'), false, 'no env secret leaks through /api/mcp');
  assert.equal(mcp.body.total, 1);
  // getAllTools() contains the MCP tool; the model tool list does NOT.
  const tools = await get(port, '/api/tools');
  assert.equal(tools.status, 200, JSON.stringify(tools.body));
  assert.ok(tools.body.tools.some((x) => x.name === 'mcp__echo__echo'), 'mcp__echo__echo is in getAllTools()');
  assert.ok(!tools.body.active.includes('mcp__echo__echo'), 'mcp tool is NOT in the model active tool list (codemode default)');
  assert.ok(tools.body.active.includes('codemode'), 'codemode is auto-activated instead');
  assert.ok(tools.body.callable.includes('mcp__echo__echo'), 'mcp tool is callable via codemode / tool search');
  // /api/info carries the same connected server (Pi panel source).
  const info = await get(port, '/api/info');
  assert.equal(info.status, 200, JSON.stringify(info.body));
  const infoSrv = (info.body.mcpServers || []).find((s) => s.name === 'echo');
  assert.ok(infoSrv, '/api/info carries the MCP server');
  assert.equal(infoSrv.status, 'connected');
  assert.equal(infoSrv.toolCount, 1);
});

// ---- MCP dispose + connecting state --------------------------------------
// The fixture records its own PID so this works without pgrep on Windows.
function echoServerPids() {
  try {
    return fs.readdirSync(SERVER_DIR).filter((name) => /^pid-\d+$/.test(name))
      .map((name) => Number(name.slice(4))).filter(pidAlive);
  } catch { return []; }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; }
}
async function waitForPidGone(pid, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(pid)) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label} (pid ${pid}) to die`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
function seedEchoServer(t) {
  fs.writeFileSync(path.join(TEST_AGENT_DIR, 'mcp.json'), JSON.stringify({
    mcpServers: {
      echo: {
        command: process.execPath, args: [SERVER_PATH],
        description: 'Echo probe server',
        env: { ECHO_TOKEN: 'Bearer DO-NOT-LEAK' },
      },
    },
  }));
  t.after(() => { try { fs.rmSync(path.join(TEST_AGENT_DIR, 'mcp.json'), { force: true }); } catch {} });
}

test('live-session: disposeLiveSession kills the MCP stdio child — no orphan', async (t) => {
  // Regression test for the MCP-wiring loose end: a bare
  // session.dispose() never emits session_shutdown, so the MCP
  // extension never closed its stdio child and the first test run hung
  // at exit with the echo server alive. disposeLiveSession emits
  // session_shutdown first; assert the child process itself is gone,
  // not just that the session object is disposed.
  seedEchoServer(t);
  // Snapshot pre-existing echo servers first: leaked children from an
  // earlier run must not inflate this test's count — assert on the DELTA.
  const before = echoServerPids();
  const { session } = await createDefaultLiveSession({
    cwd: TEST_CWD, agentDir: TEST_AGENT_DIR,
  });
  try {
    await waitFor(async () => {
      const all = session.getAllTools().map((x) => x.name);
      return all.includes('mcp__echo__echo') ? true : null;
    }, 'mcp__echo__echo to appear');
    const pids = echoServerPids().filter((p) => !before.includes(p));
    assert.equal(pids.length, 1, `exactly one NEW echo server child while connected, got ${pids} (pre-existing: ${before})`);
    const pid = pids[0];
    assert.ok(pidAlive(pid), 'echo server child is alive before dispose');
    await disposeLiveSession(session);
    await waitForPidGone(pid, 'echo server child after dispose');
    assert.deepEqual(echoServerPids().filter((p) => !before.includes(p)), [], 'no NEW echo server child survives dispose');
  } finally {
    try { await disposeLiveSession(session); } catch {}
  }
});

test('worker: replaceLiveSession kills the old session MCP child (new session reconnects)', async (t) => {
  // Production detach path: replaceLiveSession detaches the old session
  // via disposeLiveSession. The new session reconnects to the same
  // server, so assert on the SPECIFIC old PID (a new child spawns for
  // the new session) and that /api/mcp still reports connected.
  seedEchoServer(t);
  const before = echoServerPids();
  const { port, app, cwd } = await startRealWorkerApp(t);
  await waitFor(async () => {
    const r = await get(port, '/api/mcp');
    const srv = (r.body.servers || []).find((s) => s.name === 'echo');
    return srv && srv.status === 'connected' ? srv : null;
  }, 'echo MCP server connected');
  const pids = echoServerPids().filter((p) => !before.includes(p));
  assert.equal(pids.length, 1, `exactly one NEW echo server child while connected, got ${pids} (pre-existing: ${before})`);
  const oldPid = pids[0];
  await app.replaceLiveSession({ cwd, agentDir: TEST_AGENT_DIR, sessionId: null });
  assert.equal(app.state.liveSessionReady, true, 'new session is ready after replace');
  await waitForPidGone(oldPid, 'old echo server child after replace');
  // The new session's MCP server connects ~250ms after its
  // bindExtensions, so poll — an immediate read still shows unknown.
  const srv = await waitFor(async () => {
    const r = await get(port, '/api/mcp');
    const s = (r.body.servers || []).find((x) => x.name === 'echo');
    return s && s.status === 'connected' ? s : null;
  }, 'new session reconnected to the echo server');
  assert.equal(srv.status, 'connected', 'new session reconnected to the echo server');
});

test('worker: /api/mcp reports connecting while the live session is being created', async (t) => {
  // The ~2s after worker start (SDK import + session bind) used to show
  // "unknown" for a configured server. While session creation is in
  // flight the route now reports "connecting"; once the session settles
  // the same server reports "connected". Poll from the first tick after
  // listen — do NOT await session readiness first, or the window is
  // missed — and record every status seen.
  seedEchoServer(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-mcp-wcwd-'));
  const sdkInfo = await probeSdk();
  const app = createWorkerApp({
    cwd, key: 'ws-mcp-connecting', sdkInfo, agentDir: TEST_AGENT_DIR, send: null,
    autoStartLiveSession: true,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  t.after(async () => { try { await disposeLiveSession(app.state.liveSession); } catch {} });
  const seen = new Set();
  const connected = await waitFor(async () => {
    const r = await get(port, '/api/mcp');
    if (r.status !== 200) return null;
    const srv = (r.body.servers || []).find((s) => s.name === 'echo');
    if (srv) seen.add(srv.status);
    return srv && srv.status === 'connected' ? srv : null;
  }, 'echo MCP server connected', 20000);
  assert.ok(connected, 'echo server ends up connected');
  assert.ok(seen.has('connecting'), `expected a connecting status during session creation, saw: ${[...seen].join(', ')}`);
  // Note: an "unknown" on the very first poll is possible if it lands
  // before the auto-start setImmediate fires (sub-ms gap); the
  // connecting window itself is the ~2s SDK import + session bind.
});
