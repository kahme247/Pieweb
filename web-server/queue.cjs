'use strict';
// Durable prompt queue. One entry per accepted prompt,
// stored as wepi-prompt-queue.json under the Pi agent dir, written atomically
// and sanitised on load. Entries survive restart and leave only when
// delivered, cleared, or returned to the composer. Writes are serialised
// per file through a promise chain (the supervisor additionally serialises
// cross-worker queue writes over IPC — see index.cjs).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function queueFile(agentDir) {
  if (!agentDir || typeof agentDir !== 'string') throw new Error('agentDir is required');
  return path.join(agentDir, 'wepi-prompt-queue.json');
}
const MODES = new Set(['prompt', 'steer', 'followUp']);

function asStringArray(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => typeof x === 'string').slice(0, 50);
}
function asObjectArray(v, keys) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => x && typeof x === 'object').slice(0, 50).map((x) => {
    const out = {};
    for (const k of keys) if (x[k] !== undefined) out[k] = x[k];
    return out;
  });
}

// Sanitise on load: keep only known fields, coerce types, drop junk.
function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = typeof raw.text === 'string' ? raw.text : '';
  const images = asStringArray(raw.images);
  const files = asObjectArray(raw.files, ['path', 'name']);
  const contextFiles = asStringArray(raw.contextFiles);
  const quotes = asObjectArray(raw.quotes, ['text', 'source']);
  if (!text && images.length === 0 && files.length === 0) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    text,
    sentText: typeof raw.sentText === 'string' ? raw.sentText : text,
    images,
    files,
    contextFiles,
    quotes,
    mode: MODES.has(raw.mode) ? raw.mode : 'prompt',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    workspaceId: typeof raw.workspaceId === 'string' ? raw.workspaceId : null,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
  };
}

function loadQueueSync(agentDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(queueFile(agentDir), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.map(sanitizeEntry).filter(Boolean);
  } catch { return []; }
}

function saveQueueSync(agentDir, entries) {
  const file = queueFile(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = (Array.isArray(entries) ? entries : []).map(sanitizeEntry).filter(Boolean);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  return clean;
}

// Serialised async writes, one chain per queue file.
const chains = new Map();
function serialized(agentDir, fn) {
  const file = queueFile(agentDir);
  const prev = chains.get(file) || Promise.resolve();
  const next = prev.then(fn, fn);
  chains.set(file, next.catch(() => {}));
  return next;
}

async function enqueue(agentDir, entry) {
  const clean = sanitizeEntry(entry);
  if (!clean) throw Object.assign(new Error('empty prompt'), { status: 400 });
  return serialized(agentDir, () => {
    const q = loadQueueSync(agentDir);
    q.push(clean);
    saveQueueSync(agentDir, q);
    return clean;
  });
}
async function removeEntry(agentDir, id) {
  return serialized(agentDir, () => {
    const q = loadQueueSync(agentDir).filter((e) => e.id !== id);
    saveQueueSync(agentDir, q);
    return q;
  });
}
async function clearQueue(agentDir) {
  return serialized(agentDir, () => {
    const before = loadQueueSync(agentDir).length;
    saveQueueSync(agentDir, []);
    return { cleared: before };
  });
}
// The last prompt_return, persisted: when the drain
// returns an entry to the composer, the return is a fact like the queue
// entry itself — it must survive the worker process that produced it. A
// drain that fires just before a supervisor restart otherwise loses the
// text forever: the entry is already removed and the one-shot broadcast
// went nowhere. Stored as wepi-prompt-return.json next to the queue file,
// written atomically with the same 0600 discipline; replayed while fresh
// (PROMPT_RETURN_TTL_MS) and cleared by the next prompt POST / queue clear.
const PROMPT_RETURN_TTL_MS = 5 * 60 * 1000;
function promptReturnFile(agentDir) {
  if (!agentDir || typeof agentDir !== 'string') throw new Error('agentDir is required');
  return path.join(agentDir, 'wepi-prompt-return.json');
}
function savePromptReturnSync(agentDir, saved) {
  if (!saved || !saved.frame || saved.frame.type !== 'prompt_return' || typeof saved.at !== 'number') return null;
  const file = promptReturnFile(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  return saved;
}
function loadPromptReturnSync(agentDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(promptReturnFile(agentDir), 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.frame || raw.frame.type !== 'prompt_return' || typeof raw.at !== 'number') return null;
    return raw;
  } catch { return null; }
}
function clearPromptReturnSync(agentDir) { try { fs.unlinkSync(promptReturnFile(agentDir)); } catch {} }

async function listQueue(agentDir) { return loadQueueSync(agentDir); }

// Build the text actually sent to the agent: contextFiles become
// "[Attached file: …]" lines and quotes become ">" blocks. Raw text is kept
// separately (entry.text) for restoration.
function buildSentText(entry) {
  const parts = [];
  if (entry.text) parts.push(entry.text);
  for (const f of entry.contextFiles || []) parts.push(`[Attached file: ${f}]`);
  for (const q of entry.quotes || []) {
    const t = typeof q === 'string' ? q : q.text || '';
    if (t) parts.push(t.split('\n').map((l) => `> ${l}`).join('\n'));
  }
  return parts.join('\n');
}

module.exports = {
  queueFile, sanitizeEntry, loadQueueSync, saveQueueSync,
  enqueue, removeEntry, clearQueue, listQueue, buildSentText,
  PROMPT_RETURN_TTL_MS, promptReturnFile, savePromptReturnSync,
  loadPromptReturnSync, clearPromptReturnSync,
};
