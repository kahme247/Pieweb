'use strict';
// Pieweb supervisor entry. Loopback only, no auth.
// With WEPI_WORKSPACE_CHILD=1 this same file runs as a workspace worker child
// (see worker.cjs). The supervisor owns the workspace registry and routes
// every request; each workspace / session-pane runs in a forked child with
// its own Pi SDK instance. The browser talks JSON over HTTP and receives
// state over ONE multiplexed SSE stream per tab.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4318);
const ROOT = path.join(__dirname, '..');
const RUNTIME_DIR = process.env.WEPI_WORKSPACES_FILE
  ? path.dirname(process.env.WEPI_WORKSPACES_FILE)
  : path.join(ROOT, '.runtime');
const WORKSPACES_FILE = process.env.WEPI_WORKSPACES_FILE || path.join(RUNTIME_DIR, 'workspaces.json');
const DIST = path.join(ROOT, 'web-client', 'dist');

if (process.env.WEPI_WORKSPACE_CHILD === '1') {
  require('./worker.cjs').runChild();
  // runChild is async; do not fall through to supervisor setup.
  return;
}

const registry = require('./registry.cjs');
const queue = require('./queue.cjs');
const { formatFrame, connectedFrame, SseHub } = require('./sse.cjs');
const piLoader = require('./pi-loader.cjs');
const { sanitizeErrorMessage } = require('./sanitize-error.cjs');

function json(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function err(status, message) { return Object.assign(new Error(message), { status }); }
// Supervisor-side error text for JSON/SSE surfaces:
// child errors arrive already sanitised, but supervisor-local failures
// (spawn/proxy/queue errors) can embed host paths — strip them here.
function safeErr(e) { return sanitizeErrorMessage((e && e.message) || e || 'unknown error'); }
function readJsonBody(req, cap = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let tooBig = false;
    req.on('data', (c) => { size += c.length; if (size > cap) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return reject(err(413, 'body too large'));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(err(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}
function readRawBody(req, cap = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let tooBig = false;
    req.on('data', (c) => { size += c.length; if (size > cap) tooBig = true; else chunks.push(c); });
    req.on('end', () => {
      if (tooBig) return reject(err(413, 'body too large'));
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------------------
// Session ownership: one pane per session id.
// sessionOwners: sessionId -> { workerKey, pane, count }
const sessionOwners = new Map();
function claimSession(sessionId, workerKey, pane) {
  if (!sessionId) return null;
  const existing = sessionOwners.get(sessionId);
  if (existing && (existing.workerKey !== workerKey || (pane && existing.pane !== pane))) {
    throw err(409, 'session already owned by another pane');
  }
  // Idempotent re-claim: the same worker/pane claiming the same
  // session again (ready re-call, proxy re-request, attach after a
  // same-session reload) must NOT grow the count — otherwise a single
  // release could never free the session and a reopen would 409.
  if (existing) return existing;
  const rec = { workerKey, pane: pane || workerKey, count: 1 };
  sessionOwners.set(sessionId, rec);
  return rec;
}
function releaseSession(sessionId, workerKey) {
  const rec = sessionOwners.get(sessionId);
  if (!rec) return;
  if (workerKey && rec.workerKey !== workerKey) return;
  rec.count--;
  if (rec.count <= 0) sessionOwners.delete(sessionId);
}

// Session transfer: one worker per session key, one claim per
// session. When a session-pane worker claims a session the workspace
// worker currently holds (the fork case: the fork adopts the session in
// the workspace worker, then the pane opens it), the workspace worker is
// asked over IPC to switch away from it (back to the session it held
// before the fork, else a fresh session) instead of the claim 409ing —
// the pane open is the legitimate next owner, not a second pane.
// A session already owned by another *pane* worker still 409s. The
// transfer waits for the worker's `transferred` ack
// (8s cap — dispose + recreate); on timeout or failure the claim still
// moves to the pane worker, and the pane worker's reload-on-state
// (worker.cjs reloadSessionIfStale) picks up any append the old worker
// makes in the meantime, so a slow transfer can never strand the pane
// on a stale copy.
const transferWaiters = new Map(); // `${workerKey}:${sessionId}` -> resolve
const TRANSFER_TIMEOUT_MS = 8000;
function requestTransfer(entry, sessionId) {
  return new Promise((resolve) => {
    const k = `${entry.key}:${sessionId}`;
    const timer = setTimeout(() => { transferWaiters.delete(k); resolve({ timeout: true }); }, TRANSFER_TIMEOUT_MS);
    transferWaiters.set(k, (msg) => { clearTimeout(timer); resolve(msg || {}); });
    try { entry.child.send({ type: 'transfer-out', sessionId }); }
    catch { clearTimeout(timer); transferWaiters.delete(k); resolve({ error: 'transfer send failed' }); }
  });
}
async function transferSession(sessionId, fromKey, toKey, toPane) {
  const fromEntry = children.get(fromKey);
  if (fromEntry && fromEntry.child && fromEntry.status === 'running') {
    await requestTransfer(fromEntry, sessionId);
  }
  const rec = sessionOwners.get(sessionId);
  if (rec && rec.workerKey === fromKey) sessionOwners.delete(sessionId);
  try { claimSession(sessionId, toKey, toPane); } catch {}
  return true;
}
// Claim a session for a session-pane worker (the claim path every pane
// open goes through — ready route, session-pane proxy, deck SSE). The
// fork path reaches the same map via the worker's attach-claim IPC, so
// a conflict is now seen instead of silently dual-owning the session.
async function claimPaneSession(workspaceId, sessionId, paneKey) {
  const workerKey = `${workspaceId}~${sessionId}`;
  const existing = sessionOwners.get(sessionId);
  if (!existing) { claimSession(sessionId, workerKey, paneKey); return { claimed: true, transferred: false }; }
  if (existing.workerKey === workerKey && existing.pane === paneKey) {
    return { claimed: true, transferred: false }; // idempotent re-open
  }
  if (existing.workerKey === workspaceId) {
    await transferSession(sessionId, workspaceId, workerKey, paneKey);
    return { claimed: true, transferred: true };
  }
  throw err(409, 'session already owned by another pane');
}

// ---------------------------------------------------------------------------
// Worker lifecycle
const children = new Map(); // workerKey -> entry
const pendingExtensionUi = new Map(); // workerKey -> [request, ...] replayed on SSE connect
// Last prompt_return per pane key: prompt_return is a one-shot
// broadcast — a drain that fires while the deck's SSE stream is down (e.g.
// the worker restarts on a supervisor restart before the deck reconnects)
// would otherwise lose the composer's text forever, because the queue entry
// is already removed when the return is broadcast. The supervisor therefore
// remembers the most recent return per pane and replays it to each NEW deck
// client right after `connected` (per-client send, so a client that already
// got the live broadcast never sees a duplicate; the Composer also dedupes
// by entry id). Entries expire after 5 minutes and are cleared by the next
// prompt POST / queue clear for that worker, so a stale return cannot haunt
// a later session.
const lastPromptReturn = new Map(); // paneKey -> { frame, at }
const PROMPT_RETURN_TTL_MS = 5 * 60 * 1000;

function newWorkerEntry(key, cwd, workspaceId, sessionId) {
  return {
    key, cwd, workspaceId: workspaceId || key.split('~')[0],
    sessionId: sessionId || (key.includes('~') ? key.split('~').slice(1).join('~') : null),
    status: 'starting', port: null, error: null, child: null,
    inFlight: 0, sseCount: 0, streaming: false, releaseWhenIdle: false,
    readyWaiters: [],
  };
}

function forkWorker(entry) {
  const { key, cwd } = entry;
  const child = fork(__filename, [], {
    env: {
      ...process.env,
      WEPI_WORKSPACE_CHILD: '1', WEPI_CWD: cwd, WEPI_WORKER_KEY: key,
      WEPI_WORKSPACE_ID: entry.workspaceId,
      WEPI_SESSION_ID: entry.sessionId || '',
      WEPI_RUNTIME_DIR: RUNTIME_DIR,
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  entry.child = child;
  const timer = setTimeout(() => {
    if (entry.status === 'starting' || entry.status === 'stopping') {
      entry.status = 'error'; entry.error = 'worker startup timed out (30s)';
      try { child.kill('SIGKILL'); } catch {}
      settleWaiters(entry);
    }
  }, 30000);
  entry._timer = timer;
  child.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      clearTimeout(timer); entry.status = 'running'; entry.port = msg.port; settleWaiters(entry);
    } else if (msg.type === 'runtime-error') {
      clearTimeout(timer); entry.status = 'error'; entry.error = msg.error; settleWaiters(entry);
    } else if (msg.type === 'status') {
      entry.streaming = msg.streaming === true;
    } else if (msg.type === 'claim' && msg.sessionId) {
      // A worker adopting a live session (start, open, fork, reload).
      // Uncontended: record it. Contended by the workspace worker while
      // the claimant is its session pane: transfer it. Contended
      // any other way (a second pane, another workspace): the claimant
      // is the intruder — tell it to switch away instead of letting
      // two workers write the same session file.
      const existing = sessionOwners.get(msg.sessionId);
      if (!existing || (existing.workerKey === key && existing.pane === (msg.pane || key))) {
        try { claimSession(msg.sessionId, key, msg.pane); } catch {}
        entry.sessionId = entry.sessionId || msg.sessionId;
      } else if (existing.workerKey === entry.workspaceId && key.startsWith(`${entry.workspaceId}~`)) {
        void transferSession(msg.sessionId, existing.workerKey, key, msg.pane || key);
        entry.sessionId = entry.sessionId || msg.sessionId;
      } else {
        try { child.send({ type: 'transfer-out', sessionId: msg.sessionId }); } catch {}
      }
    } else if ((msg.type === 'transferred' || msg.type === 'transfer-failed' || msg.type === 'transfer-deferred') && msg.sessionId) {
      const waiter = transferWaiters.get(`${key}:${msg.sessionId}`);
      // 'transfer-deferred' (streaming) is informational only: the
      // worker acks again with 'transferred' when the turn ends, and
      // the waiter's timeout bounds the wait either way.
      if (waiter && msg.type !== 'transfer-deferred') { transferWaiters.delete(`${key}:${msg.sessionId}`); waiter(msg); }
    } else if (msg.type === 'release' && msg.sessionId) {
      releaseSession(msg.sessionId, key);
    } else if (msg.type === 'extension_ui_request') {
      const list = pendingExtensionUi.get(key) || [];
      list.push(msg.request); pendingExtensionUi.set(key, list);
    } else if (msg.type === 'extension_ui_clear') {
      pendingExtensionUi.delete(key);
    } else if (msg.type && msg.type.startsWith('queue-') && msg.requestId) {
      // Queue writes are serialised by the supervisor over IPC.
      handleQueueIpc(entry, msg).catch(() => {});
    }
  });
  child.on('exit', () => {
    clearTimeout(timer);
    // Release any session claims held by this worker.
    for (const [sid, rec] of [...sessionOwners.entries()]) if (rec.workerKey === key) sessionOwners.delete(sid);
    if (children.get(key) === entry) children.delete(key);
    // A worker that exits before ever running leaves its ready-waiters
    // parked: settle them with an error (only 'starting' entries were
    // settled before, so a waiter parked on an entry that went
    // 'starting' -> 'stopping' -> exit hung forever).
    if (entry.status !== 'running') { entry.status = 'error'; entry.error = entry.error || 'worker exited'; settleWaiters(entry); }
  });
}

function startWorker(key, cwd, workspaceId, sessionId) {
  const existing = children.get(key);
  if (existing) {
    if (existing.status === 'error') {
      // Errored worker restarts fresh on next request.
      try { existing.child.kill('SIGKILL'); } catch {}
      children.delete(key);
    } else if (existing.status === 'stopping') {
      // A request that lands while the old worker is stopping must not
      // park on the dying entry: its waiters are never settled (the exit
      // handler only settled 'starting' entries), so the request would
      // hang forever. This bites in practice: closing a pane releases
      // its worker, navigation re-requests it while it is still
      // stopping (MCP teardown takes ~2.5s), and the SSE `connected`
      // frame never arrives — sidebar
      // stuck on "Loading sessions…", both panes empty.
      const entry = newWorkerEntry(key, cwd, workspaceId, sessionId);
      children.set(key, entry);
      const forkNow = () => { if (children.get(key) === entry && !entry.child) forkWorker(entry); };
      if (!existing.child || existing.child.exitCode !== null) forkNow();
      else existing.child.once('exit', forkNow);
      // Backstop: stopWorker gives up after 8s; if the old child is
      // still alive then, fork anyway (the 30s startup timer, started
      // in forkWorker, bounds the wait for the caller).
      setTimeout(forkNow, 9000);
      return entry;
    } else return existing;
  }
  const entry = newWorkerEntry(key, cwd, workspaceId, sessionId);
  children.set(key, entry);
  forkWorker(entry);
  return entry;
}
function settleWaiters(entry) {
  const waiters = entry.readyWaiters.splice(0);
  for (const w of waiters) w(entry);
}
async function waitForWorker(entry) {
  if (entry.status === 'running') return entry;
  if (entry.status === 'error') throw err(503, `worker failed to start: ${entry.error || 'unknown error'}`);
  return new Promise((resolve, reject) => {
    entry.readyWaiters.push((e) => {
      if (e.status === 'running') resolve(e);
      else reject(err(503, `worker failed to start: ${e.error || 'unknown error'}`));
    });
  });
}
async function ensureWorker(key, cwd, workspaceId, sessionId) {
  const entry = startWorker(key, cwd, workspaceId, sessionId);
  return waitForWorker(entry);
}

// Shutdown: IPC `shutdown`, escalate to tree kill after 3s, give up after 8s.
function stopWorker(key) {
  const entry = children.get(key);
  if (!entry || !entry.child) return false;
  // The worker is going away: free its session claim now, so a
  // reopen does not 409 on a claim held by a dying worker. The exit
  // handler also clears claims for the key as a backstop.
  if (entry.sessionId) releaseSession(entry.sessionId, key);
  try { entry.child.send({ type: 'shutdown' }); } catch {}
  entry.status = 'stopping';
  const killTimer = setTimeout(() => {
    try { entry.child.kill('SIGKILL'); } catch {}
    try { if (entry.child.pid) process.kill(-entry.child.pid, 'SIGKILL'); } catch {}
  }, 3000);
  const giveUpTimer = setTimeout(() => {
    clearTimeout(killTimer);
    if (children.get(key) === entry) {
      entry.status = 'error'; entry.error = 'shutdown timed out after 8s';
    }
  }, 8000);
  entry.child.once('exit', () => { clearTimeout(killTimer); clearTimeout(giveUpTimer); });
  return true;
}
function scheduleReleaseCheck(key) {
  setTimeout(() => {
    const entry = children.get(key);
    if (!entry || !entry.releaseWhenIdle) return;
    if (entry.inFlight === 0 && entry.sseCount === 0 && !entry.streaming) {
      // Release claims, then stop. The worker exits; reopening restarts it
      // from the saved transcript.
      if (entry.sessionId) releaseSession(entry.sessionId, key);
      stopWorker(key);
    } else {
      scheduleReleaseCheck(key); // busy child is rechecked after 5s
    }
  }, 5000);
}

async function handleQueueIpc(entry, msg) {
  const { requestId, agentDir } = msg;
  let reply = { type: 'queue-ack', requestId, ok: false };
  try {
    if (msg.type === 'queue-enqueue') reply = { ...reply, ok: true, entry: await queue.enqueue(agentDir, msg.entry) };
    else if (msg.type === 'queue-remove') reply = { ...reply, ok: true, entries: await queue.removeEntry(agentDir, msg.id) };
    else if (msg.type === 'queue-clear') reply = { ...reply, ok: true, ...(await queue.clearQueue(agentDir)) };
    else if (msg.type === 'queue-list') reply = { ...reply, ok: true, entries: queue.loadQueueSync(agentDir) };
    else reply = { ...reply, error: `unknown queue op ${msg.type}` };
  } catch (e) { reply = { ...reply, error: safeErr(e) }; }
  try { entry.child.send(reply); } catch {}
}

// ---------------------------------------------------------------------------
// Supervisor state
const deckHub = new SseHub();
const childSseSubs = new Map(); // paneKey -> { req, entry }

function workspaceBusy(id) {
  for (const [key, e] of children) {
    if (key === id || key.startsWith(`${id}~`)) {
      if (e.inFlight > 0 || e.streaming || e.status === 'starting') return true;
    }
  }
  return false;
}
function workspaceStatus(id) {
  const e = children.get(id);
  if (!e) return { status: 'stopped', busy: workspaceBusy(id) };
  return { status: e.status, busy: workspaceBusy(id), error: e.error || undefined };
}

async function getAgentDir() {
  try {
    const mod = await piLoader.loadSdk();
    return mod.getAgentDir();
  } catch { return path.join(os.homedir(), '.pi', 'agent'); }
}

async function listSavedSessions(cwd) {
  try {
    const mod = await piLoader.loadSdk();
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
    // Filesystem fallback: ~/.pi/agent/sessions/--<encoded-cwd>--/*.jsonl.
    // Directory/file names only — session JSONL content is never parsed here.
    const agentDir = await getAgentDir();
    const encoded = `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') }--`;
    const dir = path.join(agentDir, 'sessions', encoded);
    let sessions = [];
    try {
      sessions = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()
        .map((f) => ({ id: f.replace(/^\d+_/, '').replace(/\.jsonl$/, ''), path: path.join(dir, f) }));
    } catch {}
    return { source: 'filesystem', sessions, error: safeErr(e) };
  }
}

// ---------------------------------------------------------------------------
// Proxy to a child, preserving method/path/query/headers/body.
async function proxyToChild(entry, req, res, childPath, queryString) {
  const target = `/api/${childPath}${queryString ? `?${queryString}` : ''}`;
  entry.inFlight++;
  const done = () => { entry.inFlight = Math.max(0, entry.inFlight - 1); };
  try {
    const isStream = req.method === 'GET' && childPath === 'events';
    const headers = { ...req.headers };
    delete headers.host; delete headers.connection;
    let body = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      body = await readRawBody(req, 16 * 1024 * 1024);
      headers['content-length'] = String(body.length);
    }
    await new Promise((resolve, reject) => {
      const creq = http.request(
        { host: '127.0.0.1', port: entry.port, path: target, method: req.method, headers },
        (cres) => {
          if (isStream) entry.sseCount++;
          res.writeHead(cres.statusCode, cres.headers);
          cres.pipe(res);
          cres.on('end', () => { if (isStream) entry.sseCount = Math.max(0, entry.sseCount - 1); done(); resolve(); });
          cres.on('error', () => { if (isStream) entry.sseCount = Math.max(0, entry.sseCount - 1); done(); resolve(); });
        },
      );
      creq.on('error', (e) => { done(); reject(err(502, `child proxy failed: ${safeErr(e)}`)); });
      if (body) creq.end(body); else creq.end();
      // If the deck client goes away, tear down the child request.
      res.on('close', () => { try { creq.destroy(); } catch {} });
    });
  } catch (e) {
    done();
    if (!res.headersSent) json(res, e.status || 502, { error: safeErr(e) });
  }
}

// Fetch a child's /api/sessions (its saved-session list, 5s cap;
// failure -> null). Mirrors fetchChildState.
function fetchChildSessions(entry) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: entry.port, path: '/api/sessions', timeout: 5000 }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// Fetch a child's /api/state for a deck snapshot (5s cap; failure -> null snapshot).
function fetchChildState(entry) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: entry.port, path: '/api/state', timeout: 5000 }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// Subscribe the deck hub to one child's event stream; frames are tagged with
// the pane key before forwarding.
//
// One subscription owns exactly one sseCount unit, tracked by the sub's
// `counted` flag: every path that drops a subscription decrements exactly
// once, via decrementChildSseCount(). The child error/end handlers used to
// delete the map entry without decrementing, so a spontaneously erroring
// child stream stranded sseCount at 1 and blocked a later idle
// release: the later unsubscribe found no map entry and never armed the
// release, so the worker + claim lingered. The handlers now mark the sub
// dead (counted down once) but leave a tombstone in the map: the deck may
// still be subscribed, so no release is armed yet, but the later
// last-subscriber unsubscribe still finds the subscription and arms the
// release. A fresh subscribe replaces a tombstone.
function decrementChildSseCount(sub) {
  if (!sub || sub.counted === false) return;
  sub.counted = false;
  sub.entry.sseCount = Math.max(0, sub.entry.sseCount - 1);
}
function markChildSseDead(paneKey, sub) {
  // A destroy() from unsubscribeChildSse fires these handlers afterwards:
  // the map entry is already gone (or replaced), so this is a no-op and
  // the unsubscribe's own decrement is never doubled.
  if (childSseSubs.get(paneKey) !== sub) return;
  decrementChildSseCount(sub);
  sub.dead = true;
}
function subscribeChildSse(paneKey, entry) {
  const existing = childSseSubs.get(paneKey);
  if (existing) {
    if (!existing.dead) return;
    childSseSubs.delete(paneKey); // tombstone from a dead stream: resubscribe fresh
  }
  // A (re)subscription cancels a pending idle release: a plain reload
  // disconnects and immediately reconnects, and the pane is still in use.
  // The release is re-armed by the next last-subscriber disconnect.
  entry.releaseWhenIdle = false;
  const sub = { req: null, entry, counted: true, dead: false };
  const req = http.get({ host: '127.0.0.1', port: entry.port, path: '/api/events' }, (r) => {
    let buf = '';
    r.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const line = raw.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        try {
          const frame = JSON.parse(line.slice(5).trim());
          // PERF (2026-11-28): the child sends its own { type:'connected' }
          // on subscribe, and the deck already got the supervisor's
          // connected frame (with snapshots) before this subscription was
          // made — forwarding it delivered N+1 connected frames per
          // subscribe (1 supervisor + 1 per child). Drop it here; the
          // child frame carries no snapshot.
          if (frame && frame.type === 'connected') continue;
          // Remember prompt_return for late (re)subscribers (see
          // lastPromptReturn); everything else is forwarded as-is.
          if (frame && frame.type === 'prompt_return') lastPromptReturn.set(paneKey, { frame, at: Date.now() });
          deckHub.broadcast(paneKey, frame);
        } catch {}
      }
    });
    r.on('end', () => markChildSseDead(paneKey, sub));
    r.on('error', () => markChildSseDead(paneKey, sub));
  });
  req.on('error', () => markChildSseDead(paneKey, sub));
  sub.req = req;
  entry.sseCount++;
  childSseSubs.set(paneKey, sub);
}
function unsubscribeChildSse(paneKey) {
  const sub = childSseSubs.get(paneKey);
  if (!sub) return;
  if (deckHub.subscribersFor(paneKey).length === 0) {
    try { sub.req.destroy(); } catch {}
    // Exactly-once count: a spontaneously dead stream already counted
    // down in markChildSseDead (tombstone), so this is a no-op there;
    // a live stream counts down here. The destroy() above fires the
    // error/end handlers afterwards, but the map entry is gone by then,
    // so markChildSseDead cannot decrement a second time.
    decrementChildSseCount(sub);
    childSseSubs.delete(paneKey);
    // Disconnect-release backstop: the last deck subscriber for a
    // session-pane key is gone, so the pane's worker is released once
    // the runtime is idle.
    // Before this, release was explicit-DELETE-only: the keepalive DELETE
    // in PaneDocument's unmount cleanup never reaches the supervisor on
    // page teardown, so a tab-closed session pane leaked its worker and
    // its claim indefinitely (ready kept 409ing for other pane keys).
    // Workspace workers are reused across that workspace's panes and are
    // never released this way — their keys carry no '~', session-pane
    // keys are `<workspaceId>~<sessionId>`. scheduleReleaseCheck re-arms
    // every 5s while a turn is running or a subscriber returns, so a
    // disconnect mid-turn defers until idle instead of killing the turn,
    // and a plain reload is safe: the reconnect clears releaseWhenIdle in
    // subscribeChildSse before the 5s check fires.
    if (sub.entry.key.includes('~')) {
      sub.entry.releaseWhenIdle = true;
      scheduleReleaseCheck(sub.entry.key);
    }
  }
}

// ---------------------------------------------------------------------------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function createServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      // CSRF guard: non-GET/HEAD with Origin must match request origin.
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin) {
        const origin = new URL(req.headers.origin);
        if (origin.host !== url.host) return json(res, 403, { error: 'cross-origin mutation rejected' });
      }

      // --- Multiplexed deck SSE ---
      if (url.pathname === '/api/events' && req.method === 'GET') {
        const summary = url.searchParams.get('summary') === '1';
        const panes = (url.searchParams.get('panes') || '').split(',').filter(Boolean);
        const reg = registry.loadRegistry(WORKSPACES_FILE);
        let snapshots = [];
        if (!summary) {
          snapshots = await Promise.all(panes.map(async (pane) => {
            const [wsId, ...sessParts] = pane.split('~');
            const sessionId = sessParts.length ? sessParts.join('~') : null;
            const ws = reg.workspaces.find((w) => w.id === wsId);
            if (!ws) return { pane, session: sessionId, error: 'unknown workspace' };
            // A session pane subscribing here claims its session
            // through the same path as the ready route, so a fork the
            // workspace worker adopted is transferred (not dual-owned)
            // before the worker is even started.
            if (sessionId) {
              try { await claimPaneSession(wsId, sessionId, pane); }
              catch (e) { return { pane, session: sessionId, error: safeErr(e) }; }
            }
            try {
              const entry = await ensureWorker(pane, ws.path, wsId, sessionId);
              const state = await fetchChildState(entry);
              return { pane, session: sessionId, state };
            } catch (e) {
              return { pane, session: sessionId, error: safeErr(e) };
            }
          }));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(formatFrame(connectedFrame(snapshots, summary)));
        // Replay any pending extension UI requests with their pane key.
        if (!summary) {
          for (const pane of panes) {
            for (const r of pendingExtensionUi.get(pane) || []) deckHub.broadcast(pane, { type: 'extension_ui_request', request: r });
          }
        }
        const client = deckHub.add(res, panes);
        // Replay a prompt_return this client missed (see lastPromptReturn):
        // per-client send after `connected`, only while fresh.
        if (!summary) {
          for (const pane of panes) {
            const saved = lastPromptReturn.get(pane);
            if (saved && Date.now() - saved.at < PROMPT_RETURN_TTL_MS) {
              deckHub.send(client, { ...saved.frame, pane });
            }
          }
        }
        // Subscribe to each pane's child stream (one subscription per pane,
        // shared across deck clients on that pane).
        if (!summary) {
          for (const pane of panes) {
            const entry = children.get(pane);
            if (entry && entry.status === 'running') subscribeChildSse(pane, entry);
          }
        }
        req.on('close', () => {
          deckHub.remove(client);
          for (const pane of panes) unsubscribeChildSse(pane);
        });
        return;
      }

      // --- Workspace management (supervisor, 1 MiB bodies) ---
      if (url.pathname === '/api/workspaces' && req.method === 'GET') {
        const reg = registry.loadRegistry(WORKSPACES_FILE);
        return json(res, 200, reg.workspaces.map((w) => {
          const s = workspaceStatus(w.id);
          return { ...w, status: s.status, busy: s.busy, error: s.error, isDefault: reg.defaultWorkspaceId === w.id };
        }));
      }
      if (url.pathname === '/api/workspaces' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const reg = registry.loadRegistry(WORKSPACES_FILE);
        const ws = registry.addWorkspace(reg, body);
        registry.saveRegistry(reg, WORKSPACES_FILE);
        return json(res, 201, ws);
      }
      if (url.pathname === '/api/workspaces/order' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const reg = registry.loadRegistry(WORKSPACES_FILE);
        registry.reorderWorkspaces(reg, body.order);
        registry.saveRegistry(reg, WORKSPACES_FILE);
        return json(res, 200, reg.workspaces);
      }
      if (url.pathname === '/api/workspaces/browse' && req.method === 'GET') {
        return json(res, 200, registry.browseDirectory(url.searchParams.get('path') || ''));
      }
      if (url.pathname === '/api/info' && req.method === 'GET') {
        const sdk = piLoader.probe();
        return json(res, 200, { version: '0.1.0', piSdk: sdk.version || null, piSdkAvailable: sdk.available });
      }

      const singleMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)$/);
      if (singleMatch) {
        const id = decodeURIComponent(singleMatch[1]);
        const reg = registry.loadRegistry(WORKSPACES_FILE);
        if (req.method === 'GET') {
          const ws = registry.findWorkspace(reg, id);
          const s = workspaceStatus(id);
          return json(res, 200, { ...ws, status: s.status, busy: s.busy, error: s.error, isDefault: reg.defaultWorkspaceId === id });
        }
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          let ws = registry.findWorkspace(reg, id);
          if (body.name !== undefined) ws = registry.renameWorkspace(reg, id, body.name);
          if (body.pinned !== undefined) ws = registry.setPinned(reg, id, body.pinned);
          registry.saveRegistry(reg, WORKSPACES_FILE);
          return json(res, 200, ws);
        }
        if (req.method === 'DELETE') {
          const ws = registry.findWorkspace(reg, id);
          registry.removeWorkspace(reg, id, (w) => workspaceBusy(w.id));
          registry.saveRegistry(reg, WORKSPACES_FILE);
          // Stop its workers (workspace + session panes).
          for (const key of [...children.keys()]) if (key === id || key.startsWith(`${id}~`)) stopWorker(key);
          return json(res, 200, { removed: ws.id, defaultWorkspaceId: reg.defaultWorkspaceId });
        }
        return json(res, 404, { error: 'unknown route' });
      }

      const wsMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/(.*)$/);
      if (wsMatch) {
        const id = decodeURIComponent(wsMatch[1]);
        const rest = wsMatch[2];
        const reg = registry.loadRegistry(WORKSPACES_FILE);
        const ws = reg.workspaces.find((w) => w.id === id);
        if (!ws) return json(res, 404, { error: 'unknown workspace' });

        // Saved sessions WITHOUT starting a worker.
        if (rest === 'saved-sessions' && req.method === 'GET') {
          // PERF (2026-11-28): when the workspace worker is already
          // running it has the SDK loaded, so ask it (GET /api/sessions,
          // same { source, sessions } shape) instead of importing the
          // whole SDK into the supervisor — the first supervisor-side
          // import cost ~950ms and ~80MB RSS (65MB -> 142MB) for a list
          // the worker can already answer in ~6ms. A worker is never
          // started for this: with no running worker the SDK list below
          // runs exactly as before.
          const running = children.get(id);
          if (running && running.status === 'running') {
            const proxied = await fetchChildSessions(running);
            if (proxied && Array.isArray(proxied.sessions)) return json(res, 200, proxied);
          }
          return json(res, 200, await listSavedSessions(ws.path));
        }
        // Workspace state: start the worker, proxy its /api/state.
        // The live session is created asynchronously after 'ready', so
        // liveSessionReady:false / model unknown at first is real data —
        // return it as-is, do not wait or poll for the session.
        if (rest === 'state' && req.method === 'GET') {
          let entry;
          try {
            entry = await ensureWorker(id, ws.path, id, null);
          } catch (e) {
            return json(res, e.status || 503, { error: safeErr(e) });
          }
          const childState = await fetchChildState(entry);
          if (!childState) {
            return json(res, 503, { error: 'child state could not be read' });
          }
          return json(res, 200, { ...childState, workspaceId: id, workerStatus: entry.status });
        }
        // Session-pane ready / release.
        const readyMatch = rest.match(/^session-panes\/([^/]+)\/ready$/);
        if (readyMatch && req.method === 'GET') {
          const sessionId = decodeURIComponent(readyMatch[1]);
          const paneKey = url.searchParams.get('pane') || `${id}~${sessionId}`;
          const workerKey = `${id}~${sessionId}`;
          // Ownership: the claim path every pane open goes
          // through. A session the workspace worker holds (e.g. a fresh
          // fork) is transferred to this pane; a session another pane
          // owns still 409s.
          try { await claimPaneSession(id, sessionId, paneKey); }
          catch (e) { return json(res, e.status || 409, { error: safeErr(e) }); }
          try {
            const entry = await ensureWorker(workerKey, ws.path, id, sessionId);
            try { entry.child.send({ type: 'claim', sessionId, pane: paneKey }); } catch {}
            return json(res, 200, { ready: true, workspaceId: id, sessionId, workerKey, workerStatus: entry.status });
          } catch (e) {
            releaseSession(sessionId, workerKey);
            return json(res, e.status || 503, { error: safeErr(e) });
          }
        }
        const paneMatch = rest.match(/^session-panes\/([^/]+)$/);
        if (paneMatch && req.method === 'DELETE') {
          const sessionId = decodeURIComponent(paneMatch[1]);
          const workerKey = `${id}~${sessionId}`;
          const entry = children.get(workerKey);
          if (!entry) return json(res, 200, { released: true, workerKey });
          // Free the claim immediately (the pane is closed), so
          // a reopen can claim the session without waiting for the
          // worker to stop; the worker itself is still stopped once
          // idle, below.
          releaseSession(sessionId, workerKey);
          entry.releaseWhenIdle = true;
          scheduleReleaseCheck(workerKey);
          return json(res, 202, { released: false, releaseWhenIdle: true, workerKey });
        }
        // Worker proxy: /api/workspaces/:id/<route> and
        // /api/workspaces/:id/session-panes/:sessionId/<route>.
        const paneProxy = rest.match(/^session-panes\/([^/]+)\/(.+)$/);
        let workerKey = id; let childRoute = rest; let sessionId = null;
        if (paneProxy) {
          sessionId = decodeURIComponent(paneProxy[1]);
          workerKey = `${id}~${sessionId}`;
          childRoute = paneProxy[2];
          // Every session-pane request claims through the same
          // path as the ready route (transfer from the workspace worker,
          // 409 against another pane), so a pane opened by deep link or
          // reload — which never calls ready — cannot silently dual-own
          // a session either. Idempotent once claimed.
          try { await claimPaneSession(id, sessionId, workerKey); }
          catch (e) { return json(res, e.status || 409, { error: safeErr(e) }); }
        }
        try {
          const entry = await ensureWorker(workerKey, ws.path, id, sessionId);
          // A new prompt (or queue clear) supersedes any stored return for
          // this worker — the composer has new content now.
          if (req.method === 'POST' && (childRoute === 'prompt' || childRoute === 'queue/clear')) {
            lastPromptReturn.delete(workerKey);
          }
          return proxyToChild(entry, req, res, childRoute, url.searchParams.toString());
        } catch (e) {
          return json(res, e.status || 503, { error: safeErr(e) });
        }
      }

      // --- Static assets ---
      if (!url.pathname.startsWith('/api/')) {
        if (!fs.existsSync(DIST)) return json(res, 503, { error: 'client build missing — run npm run build' });
        let file = path.join(DIST, url.pathname === '/' ? 'index.html' : url.pathname);
        // existsSync + statSync is itself a race: the file can vanish between
        // the two calls (vite build rewriting dist/). Treat any failure as
        // "missing" and fall back to index.html; the stream error handler
        // below answers 503 if that is gone too.
        try {
          if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
        } catch { file = path.join(DIST, 'index.html'); }
        const stream = fs.createReadStream(file);
        // A file that vanishes between the existence check and the read used
        // to kill the supervisor: createReadStream emits an async 'error'
        // (ENOENT) with no handler, which Node rethrows as an uncaught
        // exception. Answer a retryable 503 instead — the build is mid-
        // rewrite and the next request will succeed. Headers are only sent
        // once the stream opens, so the 503 can still be written then.
        stream.on('error', () => {
          if (!res.headersSent) json(res, 503, { error: 'client build is being rebuilt — retry' });
          else res.destroy();
        });
        stream.on('open', () => {
          if (res.destroyed || res.writableEnded) return stream.destroy();
          res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
          stream.pipe(res);
        });
        res.on('close', () => stream.destroy());
        return;
      }
      return json(res, 404, { error: 'unknown route' });
    } catch (e) {
      return json(res, e.status || 500, { error: safeErr(e) });
    }
  });
  return server;
}

module.exports = {
  createServer, startWorker, waitForWorker, ensureWorker, stopWorker,
  claimSession, releaseSession, claimPaneSession, transferSession, transferWaiters,
  sessionOwners, children, deckHub, childSseSubs,
  subscribeChildSse, unsubscribeChildSse, scheduleReleaseCheck,
  workspaceBusy, listSavedSessions,
};

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`pieweb listening on http://${HOST}:${PORT}`);
  });
  // Graceful shutdown: a bare SIGTERM/SIGINT used to kill only the
  // supervisor and orphan every forked worker child. Stop each worker via
  // the IPC shutdown path (3s tree-kill escalation in stopWorker), then
  // exit; the 4s cap bounds a stuck child.
  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    try { for (const key of [...children.keys()]) stopWorker(key); } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
