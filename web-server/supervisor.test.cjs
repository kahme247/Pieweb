'use strict';
// Supervisor integration tests: registry HTTP routes, worker fork + ready,
// session ownership 409, proxying, multiplexed SSE, error contract.
// Runs against a temp WEPI_WORKSPACES_FILE so no real registry is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-sup-'));
process.env.WEPI_WORKSPACES_FILE = path.join(tmpRoot, 'workspaces.json');
const sup = require('./index.cjs');

async function startServer(t) {
  const server = sup.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    for (const key of [...sup.children.keys()]) sup.stopWorker(key);
    await new Promise((r) => setTimeout(r, 200));
    for (const entry of [...sup.children.values()]) { try { entry.child.kill('SIGKILL'); } catch {} }
    await new Promise((resolve) => server.close(resolve));
  });
  return { server, port, base: `http://127.0.0.1:${port}` };
}
function wsDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-supws-')); }
async function addWs(base, dir) {
  const r = await fetch(`${base}/api/workspaces`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: dir }),
  });
  const text = await r.text();
  assert.equal(r.status, 201, text);
  return JSON.parse(text);
}
async function readSseFirstFrame(res) {
  const reader = res.body.getReader();
  const { value } = await reader.read();
  const text = new TextDecoder().decode(value);
  await reader.cancel();
  const line = text.split('\n').find((l) => l.startsWith('data:'));
  return JSON.parse(line.slice(5).trim());
}

test('supervisor: ownership unit — same session, different pane/worker -> 409; same pane is idempotent', () => {
  sup.claimSession('sess-1', 'wsA~sess-1', 'pane-1');
  assert.throws(() => sup.claimSession('sess-1', 'wsB~sess-1', 'pane-2'), (e) => e.status === 409);
  assert.throws(() => sup.claimSession('sess-1', 'wsA~sess-1', 'pane-other'), (e) => e.status === 409);
  assert.doesNotThrow(() => sup.claimSession('sess-1', 'wsA~sess-1', 'pane-1'));
  sup.releaseSession('sess-1', 'wsA~sess-1');
  sup.releaseSession('sess-1', 'wsA~sess-1');
  assert.equal(sup.sessionOwners.has('sess-1'), false);
});

test('supervisor: /api/info reports piSdk 1.10.0; unknown route -> 404; CSRF Origin mismatch -> 403', async (t) => {
  const { base } = await startServer(t);
  const info = await (await fetch(`${base}/api/info`)).json();
  assert.equal(info.piSdk, '1.10.0');
  assert.equal((await fetch(`${base}/api/unknown-thing`)).status, 404);
  const csrf = await fetch(`${base}/api/workspaces`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ path: wsDir() }),
  });
  assert.equal(csrf.status, 403);
});

test('supervisor: static / survives dist/index.html vanishing mid-build — 503, server stays up', async (t) => {
  // Regression: a request for / while vite build rewrites dist/ crashed the
  // supervisor with an unhandled ReadStream ENOENT (createReadStream with no
  // error handler). Deleting index.html puts dist in exactly the state a
  // mid-rewrite build leaves it in; the same open-time ENOENT path fires.
  // Pre-fix this test kills the whole test process; post-fix it is a 503.
  const { base } = await startServer(t);
  const indexPath = path.join(__dirname, '..', 'web-client', 'dist', 'index.html');
  const backup = fs.readFileSync(indexPath);
  assert.equal((await fetch(`${base}/`)).status, 200);
  try {
    fs.unlinkSync(indexPath);
    const r = await fetch(`${base}/`);
    const text = await r.text();
    assert.equal(r.status, 503, text);
    assert.match(JSON.parse(text).error || '', /rebuild|retry/i);
  } finally {
    fs.writeFileSync(indexPath, backup);
  }
  // Server still alive and serving once the file is back.
  assert.equal((await fetch(`${base}/`)).status, 200);
  const info = await (await fetch(`${base}/api/info`)).json();
  assert.equal(info.piSdk, '1.10.0');
});

test('supervisor: workspace lifecycle — add/list/rename/order/browse, last removal -> 409', async (t) => {
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const b = await addWs(base, wsDir());
  const list = await (await fetch(`${base}/api/workspaces`)).json();
  assert.equal(list.length, 2);
  assert.equal(list[0].status, 'stopped');
  const renamed = await (await fetch(`${base}/api/workspaces/${a.id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Alpha', pinned: true }),
  })).json();
  assert.equal(renamed.name, 'Alpha');
  assert.equal(renamed.pinned, true);
  const ordered = await (await fetch(`${base}/api/workspaces/order`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: [b.id, a.id] }),
  })).json();
  assert.deepEqual(ordered.map((w) => w.id), [b.id, a.id]);
  const browse = await (await fetch(`${base}/api/workspaces/browse?path=${encodeURIComponent(os.tmpdir())}`)).json();
  assert.ok(Array.isArray(browse.entries));
  // Registry survives a reload from disk.
  const onDisk = JSON.parse(fs.readFileSync(process.env.WEPI_WORKSPACES_FILE, 'utf8'));
  assert.equal(onDisk.workspaces.length, 2);
  assert.equal(onDisk.workspaces[0].id, b.id);
  // Remove one, then the last one must be refused.
  assert.equal((await fetch(`${base}/api/workspaces/${a.id}`, { method: 'DELETE' })).status, 200);
  const last = await fetch(`${base}/api/workspaces/${b.id}`, { method: 'DELETE' });
  assert.equal(last.status, 409);
});

test('supervisor: saved-sessions lists without starting a worker', async (t) => {
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const r = await fetch(`${base}/api/workspaces/${a.id}/saved-sessions`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(Array.isArray(body.sessions));
  assert.equal(sup.children.size, 0, 'no worker should have been forked');
});

test('perf: saved-sessions answers from the already-running worker (no new worker, same shape)', async (t) => {
  // Perf 2026-11-28: with a worker running, the supervisor must proxy the
  // list to it (GET /api/sessions) instead of importing the whole SDK
  // itself — the first supervisor-side import cost ~950ms and ~80MB RSS.
  // A worker is never started for this (see the test above).
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const st = await fetch(`${base}/api/workspaces/${a.id}/state`);
  assert.equal(st.status, 200, 'state starts the one workspace worker');
  assert.equal(sup.children.size, 1, 'exactly the workspace worker runs');
  const r = await fetch(`${base}/api/workspaces/${a.id}/saved-sessions`);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.source, 'sdk', 'proxied list keeps the SDK shape');
  assert.ok(Array.isArray(body.sessions));
  assert.equal(sup.children.size, 1, 'listing sessions must not fork another worker');
});

test('supervisor: saved-sessions carries parentSessionPath for a fork (same key set as the worker route)', async (t) => {
  // Seed with the real SDK under a temp agent dir so the real ~/.pi/agent
  // is untouched; restore the env afterwards.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-supagent-'));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir; });
  const { base } = await startServer(t);
  const dir = wsDir();
  const a = await addWs(base, dir);
  const { loadSdk } = require('./pi-loader.cjs');
  const sdk = await loadSdk();
  const sm = sdk.SessionManager.create(dir);
  sm.appendMessage({ role: 'user', content: 'seed one', timestamp: Date.now() });
  const sourceFile = sm.getSessionFile();
  const forked = sdk.SessionManager.forkFrom(sourceFile, dir);
  const forkId = forked.getSessionId();
  const r = await fetch(`${base}/api/workspaces/${a.id}/saved-sessions`);
  assert.equal(r.status, 200);
  const body = await r.json();
  const row = body.sessions.find((s) => s.id === forkId);
  assert.ok(row, 'forked session is listed');
  assert.equal(row.parentSessionPath, sourceFile, 'supervisor listing must not drop the fork parent');
  assert.equal(sup.children.size, 0, 'no worker should have been forked');
});

test('supervisor: worker fork reaches running, prompt proxies and queues, pane ready + 409', async (t) => {
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const b = await addWs(base, wsDir());
  const state = await (await fetch(`${base}/api/workspaces/${a.id}/state`)).json();
  assert.equal(state.workerStatus, 'running');
  assert.equal(state.cwd, a.path);
  // Prompt via the workspace proxy: 202, durably queued in the worker.
  const pr = await fetch(`${base}/api/workspaces/${a.id}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'via supervisor' }),
  });
  assert.equal(pr.status, 202);
  assert.equal((await pr.json()).queued, true);
  // Session-pane ready claims the session.
  const ready = await fetch(`${base}/api/workspaces/${a.id}/session-panes/sess-9/ready?pane=pane-A`);
  const readyBody = await ready.json();
  assert.equal(ready.status, 200, JSON.stringify(readyBody));
  assert.equal(readyBody.ready, true);
  // Same session, different pane -> 409.
  const again = await fetch(`${base}/api/workspaces/${a.id}/session-panes/sess-9/ready?pane=pane-B`);
  assert.equal(again.status, 409);
  // Same session in a different workspace -> 409 as well.
  const other = await fetch(`${base}/api/workspaces/${b.id}/session-panes/sess-9/ready?pane=pane-A`);
  assert.equal(other.status, 409);
  // Release the pane worker (202, releaseWhenIdle).
  const rel = await fetch(`${base}/api/workspaces/${a.id}/session-panes/sess-9`, { method: 'DELETE' });
  assert.equal(rel.status, 202);
  // DELETE frees the claim immediately, so the same pane can
  // re-claim the session at once (200) while another pane still 409s.
  const readyAgain = await fetch(`${base}/api/workspaces/${a.id}/session-panes/sess-9/ready?pane=pane-A`);
  assert.equal(readyAgain.status, 200, JSON.stringify(await readyAgain.json()));
  const again2 = await fetch(`${base}/api/workspaces/${a.id}/session-panes/sess-9/ready?pane=pane-B`);
  assert.equal(again2.status, 409);
});

test('supervisor: claimPaneSession transfers a session from the workspace worker, 409s against another pane', async () => {
  // Unit test with a fake workspace-worker entry: the transfer handshake
  // (transfer-out IPC -> transferred ack -> owner moves to the pane) is
  // driven without forking a real worker.
  const sent = [];
  const fakeEntry = {
    key: 'wsT', workspaceId: 'wsT', status: 'running',
    child: { send: (msg) => { sent.push(msg); } },
    sessionId: 'sess-T',
  };
  sup.children.set('wsT', fakeEntry);
  sup.claimSession('sess-T', 'wsT', 'wsT');
  try {
    const pending = sup.claimPaneSession('wsT', 'sess-T', 'wsT~sess-T');
    // The transfer waiter is registered synchronously by the claim call;
    // simulate the worker's ack.
    const waiter = sup.transferWaiters.get('wsT:sess-T');
    assert.ok(waiter, 'transfer waiter registered');
    waiter({ type: 'transferred', sessionId: 'sess-T' });
    const res = await pending;
    assert.deepEqual(res, { claimed: true, transferred: true });
    assert.deepEqual(sent, [{ type: 'transfer-out', sessionId: 'sess-T' }]);
    assert.equal(sup.sessionOwners.get('sess-T').workerKey, 'wsT~sess-T');
    assert.equal(sup.sessionOwners.get('sess-T').pane, 'wsT~sess-T');
    // Idempotent re-claim by the same pane.
    assert.deepEqual(await sup.claimPaneSession('wsT', 'sess-T', 'wsT~sess-T'), { claimed: true, transferred: false });
    // Same session, different pane -> 409.
    await assert.rejects(sup.claimPaneSession('wsT', 'sess-T', 'other-pane'), (e) => e.status === 409);
    // Same session, different workspace -> 409.
    await assert.rejects(sup.claimPaneSession('wsU', 'sess-T', 'wsU~sess-T'), (e) => e.status === 409);
  } finally {
    sup.sessionOwners.delete('sess-T');
    sup.children.delete('wsT');
  }
});

test('supervisor: prompt_return is replayed to a late SSE subscriber', async (t) => {
  // A drain that fires while no deck client is subscribed must not lose
  // the composer's text: the supervisor replays the last prompt_return to
  // each new /api/events client. Temp agent dir so the real queue is
  // untouched; restore the env afterwards.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-supagent-'));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir; });
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const pr = await fetch(`${base}/api/workspaces/${a.id}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'replay me' }),
  });
  assert.equal(pr.status, 202);
  const prBody = await pr.json();
  assert.equal(prBody.queued, true);
  const entryId = prBody.id;
  assert.ok(entryId, 'prompt ack carries the queue entry id');
  // Wait for the drain to consume the entry (live session ready, then the
  // no-API-key send fails and returns it). Poll the queue; the slow path
  // (session settling) can take up to the 20s delivery timeout.
  let drained = false;
  for (let i = 0; i < 40; i++) {
    const q = await (await fetch(`${base}/api/workspaces/${a.id}/queue`)).json();
    if (Array.isArray(q.entries) && q.entries.length === 0) { drained = true; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.ok(drained, 'queue entry was consumed by the drain');
  // A FRESH subscriber that never saw the live broadcast must still get
  // the return — exactly once — right after `connected`. The return can
  // land up to ~80s after the drain in the deferred case (20s accept
  // timeout + 60s start watchdog), so allow a long deadline; the fast
  // path exits on the first prompt_return.
  const res = await fetch(`${base}/api/events?panes=${a.id}`);
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const seen = [];
  const deadline = Date.now() + 100000;
  try {
    while (Date.now() < deadline) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r({ done: false, value: null }), 1000)),
      ]);
      if (value) buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        try { seen.push(JSON.parse(line.slice(5).trim())); } catch {}
      }
      const returns = seen.filter((f) => f.type === 'prompt_return' && f.entry && f.entry.id === entryId);
      if (returns.length > 0) break;
      if (done) break;
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
  const returns = seen.filter((f) => f.type === 'prompt_return' && f.entry && f.entry.id === entryId);
  assert.equal(seen[0] && seen[0].type, 'connected', 'connected still comes first');
  assert.equal(returns.length, 1, 'late subscriber must receive the replayed prompt_return exactly once');
  assert.equal(returns[0].entry.text, 'replay me');
});

test('supervisor: prompt_return survives a worker restart (durable)', async (t) => {
  // The return is persisted to disk next to the queue file: a drain that
  // fires just before the worker dies (crash / supervisor restart) must
  // not lose the composer's text — the queue entry is already removed and
  // the one-shot broadcast went nowhere. Kill the child with SIGKILL and
  // expect the fresh worker to replay the return from disk.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-supagent-'));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir; });
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const pr = await fetch(`${base}/api/workspaces/${a.id}/prompt`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'durable return me' }),
  });
  assert.equal(pr.status, 202);
  const entryId = (await pr.json()).id;
  assert.ok(entryId);
  let drained = false;
  for (let i = 0; i < 40; i++) {
    const q = await (await fetch(`${base}/api/workspaces/${a.id}/queue`)).json();
    if (Array.isArray(q.entries) && q.entries.length === 0) { drained = true; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.ok(drained, 'queue entry was consumed by the drain');
  // The return must be on disk before the worker dies. It lands with the
  // drain on the fast path, or up to ~80s later in the deferred case
  // (20s accept timeout + 60s start watchdog) — poll for it.
  let saved = null;
  for (let i = 0; i < 100; i++) {
    try { saved = JSON.parse(fs.readFileSync(path.join(agentDir, 'wepi-prompt-return.json'), 'utf8')); break; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.ok(saved, 'prompt_return was persisted to disk');
  assert.equal(saved.frame.type, 'prompt_return');
  assert.equal(saved.frame.entry.id, entryId);
  assert.equal(saved.frame.entry.text, 'durable return me');
  // SIGKILL the child; the supervisor's exit handler drops the entry, so
  // the next request respawns a fresh worker.
  const childEntry = sup.children.get(a.id);
  assert.ok(childEntry && childEntry.child, 'worker child exists');
  childEntry.child.kill('SIGKILL');
  for (let i = 0; i < 20; i++) {
    if (!sup.children.has(a.id)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(!sup.children.has(a.id), 'dead worker entry was dropped');
  // A fresh subscriber must get the return replayed from disk, once.
  // Long deadline: the deferred case returns via the 60s start watchdog.
  const res = await fetch(`${base}/api/events?panes=${a.id}`);
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const seen = [];
  const deadline = Date.now() + 100000;
  try {
    while (Date.now() < deadline) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r({ done: false, value: null }), 1000)),
      ]);
      if (value) buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        try { seen.push(JSON.parse(line.slice(5).trim())); } catch {}
      }
      if (seen.some((f) => f.type === 'prompt_return' && f.entry && f.entry.id === entryId)) break;
      if (done) break;
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
  const returns = seen.filter((f) => f.type === 'prompt_return' && f.entry && f.entry.id === entryId);
  assert.equal(returns.length, 1, 'respawned worker must replay the durable prompt_return exactly once');
  assert.equal(returns[0].entry.text, 'durable return me');
});

test('supervisor: a worker drains only its own queue entries', async (t) => {
  // The queue file is shared (one per agent dir), but each worker must
  // drain only the entries it accepted: without the filter, whichever
  // worker's session becomes ready first consumes the head entry — and
  // its prompt_return lands in the wrong pane's composer. Write a
  // wsB entry directly
  // to the file, start only wsA's worker, and assert it leaves the entry
  // alone; then start wsB's worker and assert it consumes the entry.
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-supagent-'));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir; });
  const queue = require('./queue.cjs');
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const b = await addWs(base, wsDir());
  const saved = await queue.enqueue(agentDir, {
    text: 'for B only', mode: 'prompt', workspaceId: b.id, sessionId: null,
  });
  assert.ok(saved.id);
  // Start wsA's worker and let its live session attach (its drain runs
  // on session-ready). Read the FILE directly here: GET /queue would
  // proxy and start wsB's worker, defeating the test. The wsB entry must
  // still be queued after wsA's drain has had time to run.
  const sa = await (await fetch(`${base}/api/workspaces/${a.id}/state`)).json();
  assert.equal(sa.workerStatus, 'running');
  await new Promise((r) => setTimeout(r, 8000));
  const afterA = queue.loadQueueSync(agentDir);
  assert.ok(afterA.some((e) => e.id === saved.id), 'wsA worker must not consume wsB queue entry');
  // Now start wsB's worker: its drain must consume the entry and return it.
  const sb = await (await fetch(`${base}/api/workspaces/${b.id}/state`)).json();
  assert.equal(sb.workerStatus, 'running');
  let drained = false;
  for (let i = 0; i < 40; i++) {
    if (!queue.loadQueueSync(agentDir).some((e) => e.id === saved.id)) { drained = true; break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.ok(drained, 'wsB worker must consume its own queue entry');
});

test('supervisor: /api/workspaces/:id/state proxies the child state', async (t) => {
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const r = await fetch(`${base}/api/workspaces/${a.id}/state`);
  assert.equal(r.status, 200);
  const state = await r.json();
  // Supervisor fields alongside the child's.
  assert.equal(state.workspaceId, a.id);
  assert.equal(state.workerStatus, 'running');
  // Child /api/state fields.
  assert.equal(state.cwd, a.path);
  assert.equal(typeof state.agentDir, 'string');
  assert.ok(state.agentDir.length > 0);
  assert.ok(state.model && typeof state.model === 'object', 'child model present');
  assert.equal(typeof state.thinkingLevel, 'string');
  assert.ok('modelFallbackMessage' in state, 'modelFallbackMessage key present');
  assert.equal(typeof state.liveSessionReady, 'boolean');
  assert.ok(state.settings && typeof state.settings === 'object');
});

test('supervisor: multiplexed /api/events first frame is connected with snapshots; summary omits them', async (t) => {
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const res = await fetch(`${base}/api/events?panes=${a.id}`);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const frame = await readSseFirstFrame(res);
  assert.equal(frame.type, 'connected');
  assert.equal(frame.panes.length, 1);
  assert.equal(frame.panes[0].pane, a.id);
  assert.ok(frame.panes[0].state, 'snapshot should be present');
  const summaryRes = await fetch(`${base}/api/events?panes=${a.id}&summary=1`);
  const summary = await readSseFirstFrame(summaryRes);
  assert.deepEqual(summary, { type: 'connected' });
});

test('perf: multiplexed /api/events delivers exactly one connected frame (no child echo)', async (t) => {
  // Perf 2026-11-28: the deck used to get N+1 connected frames per
  // subscribe — the supervisor's snapshot frame plus one bare
  // { type:'connected' } forwarded from each child's own stream. The
  // child frame is now dropped in subscribeChildSse.
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const res = await fetch(`${base}/api/events?panes=${a.id}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let buf = '';
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && frames.filter((f) => f.type === 'connected').length < 2) {
    const { done, value } = await Promise.race([
      reader.read(),
      new Promise((r) => setTimeout(() => r({ timeout: true }), 3000)),
    ]);
    if (value) {
      buf += decoder.decode(value);
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        try { frames.push(JSON.parse(line.slice(5).trim())); } catch {}
      }
    } else break;
  }
  await reader.cancel();
  const connected = frames.filter((f) => f.type === 'connected');
  assert.equal(connected.length, 1, `expected exactly 1 connected frame, got ${connected.length} in ${JSON.stringify(frames.map((f) => f.type))}`);
  assert.ok(Array.isArray(connected[0].panes), 'the one connected frame is the supervisor snapshot frame');
});

test('supervisor: oversized supervisor body -> 413, unknown workspace -> 404', async (t) => {
  const { base } = await startServer(t);
  const big = await fetch(`${base}/api/workspaces`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'x'.repeat(2 * 1024 * 1024) }),
  });
  assert.equal(big.status, 413);
  assert.equal((await fetch(`${base}/api/workspaces/nope/state`)).status, 404);
});

// --- Disconnect-release backstop ------------------------------------------
// A tab-closed session pane used to leak its worker + claim forever:
// unsubscribeChildSse tore down the child SSE subscription but never armed
// the idle release (release was explicit-DELETE-only, and the keepalive
// DELETE in PaneDocument's unmount cleanup never reaches the supervisor on
// page teardown). These tests drive the subscribe/unsubscribe helpers with
// fake entries, plus one live integration test through /api/events.
function fakeChildEntry(key, opts = {}) {
  const sent = [];
  const entry = {
    key, workspaceId: key.split('~')[0],
    sessionId: key.includes('~') ? key.split('~').slice(1).join('~') : null,
    status: 'running', port: null, error: null,
    child: { send: (msg) => { sent.push(msg); }, kill: () => {}, once: () => {} },
    inFlight: 0, sseCount: 0, streaming: false, releaseWhenIdle: false,
    readyWaiters: [],
  };
  Object.assign(entry, opts);
  entry._sent = sent;
  return entry;
}
function fakeSub(entry, destroyed) {
  return { req: { destroy: () => { destroyed.called = true; } }, entry };
}
async function waitFor(cond, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return cond();
}

test('supervisor: last-subscriber disconnect releases an idle session-pane worker, never a workspace worker', async () => {
  const paneKey = 'wsD~sess-D';
  const paneEntry = fakeChildEntry(paneKey, { sseCount: 1 });
  const wsEntry = fakeChildEntry('wsD', { sseCount: 1 });
  const paneDestroyed = { called: false };
  const wsDestroyed = { called: false };
  sup.children.set(paneKey, paneEntry);
  sup.children.set('wsD', wsEntry);
  sup.childSseSubs.set(paneKey, fakeSub(paneEntry, paneDestroyed));
  sup.childSseSubs.set('wsD', fakeSub(wsEntry, wsDestroyed));
  sup.claimSession('sess-D', paneKey, paneKey);
  try {
    sup.unsubscribeChildSse(paneKey);
    sup.unsubscribeChildSse('wsD');
    assert.equal(paneDestroyed.called, true, 'child SSE request destroyed');
    assert.equal(paneEntry.sseCount, 0);
    assert.equal(paneEntry.releaseWhenIdle, true, 'idle release armed on last disconnect');
    assert.equal(sup.childSseSubs.has(paneKey), false);
    assert.equal(wsDestroyed.called, true, 'workspace subscription is still torn down');
    assert.equal(wsEntry.sseCount, 0);
    assert.equal(wsEntry.releaseWhenIdle, false, 'workspace worker is reused, never released on disconnect');
    // The 5s release check stops the idle pane worker and frees the claim.
    assert.ok(await waitFor(() => paneEntry._sent.some((m) => m.type === 'shutdown')),
      'worker got the shutdown IPC');
    assert.equal(sup.sessionOwners.has('sess-D'), false, 'claim freed');
    assert.equal(paneEntry.status, 'stopping');
  } finally {
    sup.children.delete(paneKey);
    sup.children.delete('wsD');
    sup.childSseSubs.delete(paneKey);
    sup.childSseSubs.delete('wsD');
    sup.sessionOwners.delete('sess-D');
  }
});

test('supervisor: disconnect with another deck subscriber does not release the pane worker', () => {
  const paneKey = 'wsD~sess-D2';
  const entry = fakeChildEntry(paneKey, { sseCount: 1 });
  const destroyed = { called: false };
  sup.children.set(paneKey, entry);
  sup.childSseSubs.set(paneKey, fakeSub(entry, destroyed));
  const client = sup.deckHub.add({ write: () => {} }, [paneKey]);
  try {
    sup.unsubscribeChildSse(paneKey);
    assert.equal(destroyed.called, false, 'child SSE subscription kept while a deck client remains');
    assert.equal(entry.sseCount, 1);
    assert.equal(entry.releaseWhenIdle, false);
    assert.equal(sup.childSseSubs.has(paneKey), true);
  } finally {
    sup.deckHub.remove(client);
    sup.children.delete(paneKey);
    sup.childSseSubs.delete(paneKey);
  }
});

test('supervisor: disconnect during a running turn defers release until idle', async () => {
  const paneKey = 'wsD~sess-D3';
  const entry = fakeChildEntry(paneKey, { sseCount: 1, streaming: true });
  const destroyed = { called: false };
  sup.children.set(paneKey, entry);
  sup.childSseSubs.set(paneKey, fakeSub(entry, destroyed));
  sup.claimSession('sess-D3', paneKey, paneKey);
  try {
    sup.unsubscribeChildSse(paneKey);
    assert.equal(entry.releaseWhenIdle, true, 'release armed on disconnect');
    // One full release-check cycle (5s) while the turn runs: still alive.
    await new Promise((r) => setTimeout(r, 6500));
    assert.equal(entry._sent.some((m) => m.type === 'shutdown'), false, 'no shutdown while the turn runs');
    assert.equal(entry.status, 'running');
    assert.equal(sup.sessionOwners.has('sess-D3'), true, 'claim held while the turn runs');
    // The turn ends: the next recheck (≤5s) releases the worker.
    entry.streaming = false;
    assert.ok(await waitFor(() => entry._sent.some((m) => m.type === 'shutdown')),
      'worker stopped once idle');
    assert.equal(sup.sessionOwners.has('sess-D3'), false, 'claim freed once idle');
  } finally {
    sup.children.delete(paneKey);
    sup.childSseSubs.delete(paneKey);
    sup.sessionOwners.delete('sess-D3');
  }
});

test('supervisor: a re-subscription cancels a pending idle release (reload)', () => {
  // Arm a release via unsubscribe, then re-subscribe before the 5s check:
  // the flag must clear so the check becomes a no-op and the worker lives.
  // The fake entry has no port, so the subscription's HTTP round trip
  // fails at once (its error handler drops the map entry) — the flag clear
  // and the sseCount increment happen synchronously first, which is what
  // this test pins.
  const paneKey = 'wsD~sess-D4';
  const entry = fakeChildEntry(paneKey, { sseCount: 1 });
  sup.children.set(paneKey, entry);
  sup.childSseSubs.set(paneKey, fakeSub(entry, { called: false }));
  try {
    sup.unsubscribeChildSse(paneKey);
    assert.equal(entry.releaseWhenIdle, true);
    assert.equal(entry.sseCount, 0);
    sup.subscribeChildSse(paneKey, entry);
    assert.equal(entry.releaseWhenIdle, false, 'reconnect cancels the pending release');
    assert.equal(entry.sseCount, 1, 're-subscription counts as a subscriber again');
  } finally {
    sup.children.delete(paneKey);
    sup.childSseSubs.delete(paneKey);
  }
});

// --- Spontaneous child-SSE death -------------------------------------------
// The child error/end handlers used to delete the map entry without
// decrementing sseCount, stranding it at 1: a later unsubscribe found no
// subscription and never armed the idle release, so the worker + claim
// lingered. These tests drive the real subscribeChildSse against a stub
// child whose /api/events stream ends (or errors) spontaneously.
function stubChildSseServer(mode) {
  // The FIRST stream ends ('end') or has its socket destroyed ('error')
  // after 150 ms; later streams stay open, so a re-subscribe gets a live one.
  let first = true;
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/events') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    res.write('data: {"type":"connected"}\n\n');
    if (first) {
      first = false;
      setTimeout(() => { if (mode === 'error') { try { res.destroy(); } catch {} } else res.end(); }, 150);
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

test('supervisor: spontaneous child-SSE end/error decrements sseCount exactly once and a later disconnect still releases the worker', async () => {
  for (const mode of ['end', 'error']) {
    const { server, port } = await stubChildSseServer(mode);
    const paneKey = `wsD~sess-SPON-${mode}`;
    const sess = `sess-SPON-${mode}`;
    const entry = fakeChildEntry(paneKey, { port });
    sup.children.set(paneKey, entry);
    sup.claimSession(sess, paneKey, paneKey);
    try {
      sup.subscribeChildSse(paneKey, entry);
      assert.equal(entry.sseCount, 1);
      assert.equal(sup.childSseSubs.has(paneKey), true);
      assert.ok(await waitFor(() => entry.sseCount === 0, 5000),
        `sseCount returns to 0 after spontaneous ${mode}`);
      // Tombstone, not a vanished subscription: the map entry stays so
      // the later disconnect can still arm the release, and no release
      // is armed while the pane is still (conceptually) open.
      assert.equal(sup.childSseSubs.has(paneKey), true, 'dead stream leaves a tombstone');
      assert.equal(entry.releaseWhenIdle, false, 'no release armed while the pane is still open');
      // Deck tab closes: the unsubscribe must not double-decrement and
      // must arm the idle release even though the stream already died.
      sup.unsubscribeChildSse(paneKey);
      assert.equal(entry.sseCount, 0, 'unsubscribe after a dead stream does not double-decrement');
      assert.equal(entry.releaseWhenIdle, true, 'idle release armed on the later disconnect');
      assert.ok(await waitFor(() => entry._sent.some((m) => m.type === 'shutdown')),
        `worker released after spontaneous ${mode} + disconnect`);
      assert.equal(sup.sessionOwners.has(sess), false, 'claim freed');
    } finally {
      sup.children.delete(paneKey);
      sup.childSseSubs.delete(paneKey);
      sup.sessionOwners.delete(sess);
      server.close();
    }
  }
});

test('supervisor: a dead child stream does not release a still-open pane, and a re-subscribe starts a fresh count', async () => {
  const { server, port } = await stubChildSseServer('end');
  const paneKey = 'wsD~sess-SPON-RESUB';
  const sess = 'sess-SPON-RESUB';
  const entry = fakeChildEntry(paneKey, { port });
  sup.children.set(paneKey, entry);
  sup.claimSession(sess, paneKey, paneKey);
  const client = sup.deckHub.add({ write: () => {} }, [paneKey]);
  try {
    sup.subscribeChildSse(paneKey, entry);
    assert.equal(entry.sseCount, 1);
    assert.ok(await waitFor(() => entry.sseCount === 0, 5000), 'sseCount returns to 0 after the stream ends');
    assert.equal(entry.releaseWhenIdle, false, 'no release while a deck subscriber remains');
    // A new deck client (reload) re-subscribes: the tombstone is replaced
    // by a fresh live subscription, not treated as already-subscribed.
    sup.subscribeChildSse(paneKey, entry);
    assert.equal(entry.sseCount, 1, 're-subscription counts as a subscriber again');
    assert.equal(entry.releaseWhenIdle, false);
    assert.equal(sup.childSseSubs.get(paneKey).dead, false, 'fresh subscription is live');
    // The deck client leaves: normal unsubscribe path, exactly once.
    sup.deckHub.remove(client);
    sup.unsubscribeChildSse(paneKey);
    assert.equal(entry.sseCount, 0);
    assert.equal(entry.releaseWhenIdle, true);
    assert.ok(await waitFor(() => entry._sent.some((m) => m.type === 'shutdown')), 'worker released after disconnect');
    assert.equal(sup.sessionOwners.has(sess), false, 'claim freed');
  } finally {
    try { sup.deckHub.remove(client); } catch {}
    sup.children.delete(paneKey);
    sup.childSseSubs.delete(paneKey);
    sup.sessionOwners.delete(sess);
    server.close();
  }
});

test('supervisor: deck SSE disconnect releases an idle session-pane worker; same-pane re-ready restarts it', async (t) => {  // Live integration: a real pane worker, a real /api/events stream, a
  // real disconnect (reader.cancel() — the tab-close signal), then a
  // same-pane-key re-ready. The workspace worker must survive the same
  // disconnect (it is reused across panes).
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepi-supagent-'));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir; });
  const { base } = await startServer(t);
  const a = await addWs(base, wsDir());
  const { loadSdk } = require('./pi-loader.cjs');
  const sdk = await loadSdk();
  const sm = sdk.SessionManager.create(a.path);
  sm.appendMessage({ role: 'user', content: 'seed one', timestamp: Date.now() });
  const sessId = sm.getSessionId();
  const paneKey = `${a.id}~${sessId}`;
  const ready = await fetch(`${base}/api/workspaces/${a.id}/session-panes/${sessId}/ready?pane=${encodeURIComponent(paneKey)}`);
  assert.equal(ready.status, 200, await ready.text());
  assert.ok(sup.children.has(paneKey), 'pane worker started');
  // Connect the deck stream for the workspace pane + the session pane.
  const res = await fetch(`${base}/api/events?panes=${encodeURIComponent(a.id)},${encodeURIComponent(paneKey)}`);
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const { value } = await reader.read();
  const line = new TextDecoder().decode(value).split('\n').find((l) => l.startsWith('data:'));
  assert.equal(JSON.parse(line.slice(5).trim()).type, 'connected');
  // Tab close: drop the deck stream.
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(await waitFor(() => !sup.children.has(paneKey), 20000),
    'session-pane worker released after the last subscriber disconnects');
  assert.ok(sup.children.has(a.id), 'workspace worker survives the same disconnect');
  assert.equal(sup.sessionOwners.has(sessId), false, 'claim freed');
  // Same-pane-key re-ready after release still works and restarts the worker.
  const readyAgain = await fetch(`${base}/api/workspaces/${a.id}/session-panes/${sessId}/ready?pane=${encodeURIComponent(paneKey)}`);
  assert.equal(readyAgain.status, 200, await readyAgain.text());
  assert.ok(sup.children.has(paneKey), 'pane worker restarted on re-ready');
  const st = await fetch(`${base}/api/workspaces/${a.id}/session-panes/${sessId}/state`);
  assert.equal(st.status, 200, await st.text());
});
