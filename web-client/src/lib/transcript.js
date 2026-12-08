// Pure transcript logic. No DOM, no Svelte. Testable in node.
// Session snapshot shape (backend-provided; fields may be absent):
//   session = { id, title, model, thinking, cwd, workspaceName, forkedFrom,
//     streaming: bool, error: string|null,
//     messages: [ { id, role: 'user'|'assistant'|'tool'|'system',
//                   kind: 'text'|'thinking'|'tool-call'|'diff'|'error',
//                   text, thinking, tools: [toolCall], diffs: [diff],
//                   images: [url], createdAt, model, tokensPerSec, durationMs } ] }
//   toolCall = { id, name, status: 'running'|'success'|'error'|'stopped'|'cancelled',
//                summary, command, args, output, error, durationMs, path,
//                truncated: bool, truncation: { outputLines, totalLines?,
//                truncatedBy?, lastLinePartial? },
//                nested: [toolCall], script, cost }
//   diff = { path, status: 'A'|'M'|'D'|'R', additions, deletions, hunks: string|lines,
//            unified: string }
// Rendering is tolerant of missing fields everywhere.

export const SCROLL_PILL_THRESHOLD_PX = 120;

export function shouldShowScrollPill(distanceFromBottomPx) {
  return (distanceFromBottomPx ?? 0) > SCROLL_PILL_THRESHOLD_PX;
}

export function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function isToolMessage(m) {
  return m && (m.role === 'tool' || m.kind === 'tool-call' || (m.kind === 'thinking' && m.role !== 'assistant'));
}

export function isAssistantText(m) {
  return m && m.role === 'assistant' && (m.text || m.thinking || (m.tools && m.tools.length) || (m.diffs && m.diffs.length));
}

// Keep consecutive assistant tool calls together until visible prose or
// a new turn. Explicit shell runs are separate from assistant activity.
export function groupTranscript(messages) {
  const units = [];
  let pending = [];
  let pendingDiffs = [];
  let groupType;
  let fromMessage;
  const flushActivity = () => {
    if (pending.length) units.push({ type: 'activity', items: pending, fromMessage });
    units.push(...pendingDiffs);
    pending = [];
    pendingDiffs = [];
    groupType = undefined;
    fromMessage = undefined;
  };
  function appendWork(m, work, type) {
    if (groupType !== type) flushActivity();
    groupType = type;
    fromMessage ??= m.id;
    for (const item of work) pending.push(item);
    if (m.diffs?.length) pendingDiffs.push({ type: 'diffs', diffs: m.diffs, fromMessage: m.id });
  }
  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === 'user') {
      flushActivity();
      units.push({ type: 'user', message: m });
    } else if (m.role === 'assistant') {
      const hasTools = Boolean(m.tools?.length);
      const hasText = Boolean(m.text?.trim());
      if (hasText || !hasTools || m.error) {
        flushActivity();
        units.push({ type: 'assistant', message: m });
      }
      if (hasTools) {
        const work = m.thinking ? [{ id: m.id + '-thinking', kind: 'thinking', text: m.thinking }, ...m.tools] : m.tools;
        appendWork(m, work, 'assistant');
      } else if (m.diffs?.length) {
        units.push({ type: 'diffs', diffs: m.diffs, fromMessage: m.id });
      }
    } else if (isToolMessage(m)) {
      appendWork(m, m.tools?.length ? m.tools : [m], 'standalone');
    } else {
      flushActivity();
      if (m.kind === 'diff') units.push({ type: 'diffs', diffs: m.diffs || [m], fromMessage: m.id });
      else units.push({ type: m.kind === 'error' ? 'error' : 'assistant', message: m });
    }
  }
  flushActivity();
  return units;
}

export function toolStatus(item) {
  if (!item) return 'unfinished';
  const s = String(item.status || '').toLowerCase();
  if (s === 'success' || s === 'complete' || s === 'completed' || s === 'ok') return 'success';
  if (s === 'error' || s === 'failed' || s === 'failure') return 'error';
  if (s === 'stopped' || s === 'aborted') return 'stopped';
  if (s === 'running' || s === 'pending' || s === 'in_progress') return 'running';
  if (item.kind === 'thinking') return 'success';
  return 'unfinished';
}

// Honest "output truncated" note for a bash tool card. The
// projection carries only what the stored data supports, so the note
// degrades gracefully and never invents a total:
//  - exact range when the SDK's details.truncation survived (model-driven
//    bash tool): "showing lines 3,001–5,000 of 5,000";
//  - kept-tail count when only the bashExecution boolean survived
//    (`!` turns): "showing last 2,000 lines" — the count is the lines
//    in the stored tail, counted by the projection;
//  - bare note when only the boolean is known.
// '' when the output was not truncated, so short runs show nothing.
export function truncationNote(tool) {
  if (!tool || !tool.truncated) return '';
  const t = (tool.truncation && typeof tool.truncation === 'object') ? tool.truncation : {};
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const total = typeof t.totalLines === 'number' ? t.totalLines : undefined;
  const kept = typeof t.outputLines === 'number' ? t.outputLines : undefined;
  if (total !== undefined && kept !== undefined && total > kept) {
    if (t.lastLinePartial) return `Output truncated — showing the end of line ${fmt(total)}`;
    return `Output truncated — showing lines ${fmt(total - kept + 1)}–${fmt(total)} of ${fmt(total)}`;
  }
  if (kept !== undefined && kept > 0) return `Output truncated — showing last ${fmt(kept)} lines`;
  return 'Output truncated';
}

export function activitySummary(items) {
  const tools = (items || []).filter((i) => i && i.kind !== 'thinking');
  const thinking = (items || []).filter((i) => i && i.kind === 'thinking');
  let failed = 0, stopped = 0, unfinished = 0, running = false, durationMs = 0;
  for (const t of tools) {
    const s = toolStatus(t);
    if (s === 'error') failed++;
    else if (s === 'stopped') stopped++;
    else if (s === 'running') { running = true; unfinished++; }
    else if (s === 'unfinished') unfinished++;
    if (typeof t.durationMs === 'number') durationMs += t.durationMs;
  }
  const count = tools.length;
  const verb = running ? 'Working' : 'Worked';
  // Sub-second totals round to "0s" and read as a broken timer; the
  // duration is shown only once it reaches a whole second (labels are
  // "Worked · 3 actions" / "Worked for 38s · 3 actions").
  const dur = durationMs >= 1000 ? ` for ${formatDuration(durationMs)}` : '';
  const label = `${verb}${dur} · ${count} action${count === 1 ? '' : 's'}`;
  const status = running ? 'running' : failed ? 'failed' : stopped ? 'stopped' : unfinished ? 'unfinished' : 'complete';
  return { count, thinkingCount: thinking.length, failed, stopped, unfinished, running, durationMs, label, status };
}

// --- Diffs -----------------------------------------------------------

// Parse a unified diff body into hunks of typed lines. Line numbers are
// tracked for both sides. `unified` may be a string or an array of lines.
//
// PERF: DiffView re-derives this on every parent render, and a fresh
// session snapshot gives every diff a fresh object identity — so without
// a cache the same 5000-line diff was re-parsed (measured ~29ms) on every
// snapshot/focus reload. Results are memoised by the exact unified text
// (bounded FIFO cache); hunks are treated as read-only by callers.
const PARSE_DIFF_CACHE_MAX = 64;
const parseDiffCache = new Map();
export function parseDiff(unified) {
  const key = Array.isArray(unified) ? unified.join('\n') : String(unified || '');
  const hit = parseDiffCache.get(key);
  if (hit) return hit;
  const hunks = parseDiffUncached(key);
  parseDiffCache.set(key, hunks);
  if (parseDiffCache.size > PARSE_DIFF_CACHE_MAX) {
    parseDiffCache.delete(parseDiffCache.keys().next().value);
  }
  return hunks;
}

function parseDiffUncached(unified) {
  const raw = String(unified || '').replace(/\r\n?/g, '\n').split('\n');
  const hunks = [];
  let cur = null;
  let oldNo = 0, newNo = 0;
  for (const line of raw) {
    if (!line) continue;
    if (line.startsWith('@@')) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldNo = m ? Number(m[1]) : 0;
      newNo = m ? Number(m[2]) : 0;
      cur = { header: line, lines: [] };
      hunks.push(cur);
      continue;
    }
    if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      if (!cur) { cur = { header: '', lines: [] }; hunks.push(cur); }
      cur.lines.push({ type: 'meta', text: line });
      continue;
    }
    if (!cur) { cur = { header: '', lines: [] }; hunks.push(cur); }
    const sign = line[0];
    const text = line.slice(1);
    if (sign === '+') { cur.lines.push({ type: 'add', oldNo: null, newNo: newNo++, text }); }
    else if (sign === '-') { cur.lines.push({ type: 'del', oldNo: oldNo++, newNo: null, text }); }
    else if (sign === '\\') { cur.lines.push({ type: 'meta', text: line }); }
    else { cur.lines.push({ type: 'context', oldNo: oldNo++, newNo: newNo++, text: sign === ' ' ? text : line }); }
  }
  // Word-level highlights for aligned del/add pairs.
  for (const hunk of hunks) {
    const lines = hunk.lines;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].type !== 'del') continue;
      const adds = [];
      let j = i;
      while (j < lines.length && lines[j].type === 'del') j++;
      let k = j;
      while (k < lines.length && lines[k].type === 'add') { adds.push(lines[k]); k++; }
      const dels = lines.slice(i, j);
      const n = Math.min(dels.length, adds.length);
      for (let p = 0; p < n; p++) {
        const [dSegs, aSegs] = wordDiffSegments(dels[p].text, adds[p].text);
        dels[p].highlights = dSegs;
        adds[p].highlights = aSegs;
      }
      i = k - 1;
    }
  }
  return hunks;
}

// Token-level diff (LCS over whitespace-separated tokens). Returns
// [oldSegments, newSegments] where each segment is { text, changed }.
//
// PERF: the LCS table is O(n*m) in token counts — a 1000-token line pair
// costs ~110ms and would jank the render of any diff containing it
// (measured 2026-11-28: 200 tokens 6ms, 500 tokens 15ms, 1000 tokens
// 110ms). Above WORD_DIFF_TOKEN_BUDGET the whole lines are marked
// changed instead: the highlight degrades to line-level, which is what
// the diff already shows, and the cost stays bounded.
export const WORD_DIFF_TOKEN_BUDGET = 200000;
export function wordDiffSegments(oldText, newText) {
  const a = String(oldText ?? '').split(/(\s+)/);
  const b = String(newText ?? '').split(/(\s+)/);
  if (a.length * b.length > WORD_DIFF_TOKEN_BUDGET) {
    return [
      [{ text: String(oldText ?? ''), changed: true }],
      [{ text: String(newText ?? ''), changed: true }],
    ];
  }
  const n = a.length, m = b.length;
  // LCS table.
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  // Walk the LCS path, marking tokens present on only one side as changed.
  const walk = () => {
    const oldSegs = [], newSegs = [];
    let i = 0, j = 0;
    const pushO = (t, c) => { const l = oldSegs[oldSegs.length - 1]; if (l && l.changed === c) l.text += t; else oldSegs.push({ text: t, changed: c }); };
    const pushN = (t, c) => { const l = newSegs[newSegs.length - 1]; if (l && l.changed === c) l.text += t; else newSegs.push({ text: t, changed: c }); };
    while (i < n && j < m) {
      if (a[i] === b[j]) { pushO(a[i], false); pushN(b[j], false); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { pushO(a[i], true); i++; }
      else { pushN(b[j], true); j++; }
    }
    while (i < n) { pushO(a[i], true); i++; }
    while (j < m) { pushN(b[j], true); j++; }
    return [oldSegs, newSegs];
  };
  return walk();
}

// Side-by-side pairing: context lines span both sides as paired
// rows (each cell keeps its own line number); del/add runs pair up row by
// row, a lone side getting an empty cell; hunk headers and metadata are
// full-width rows. Rendering context as full rows left the right column
// empty on every unchanged line.
export function pairDiffRows(lines) {
  const rows = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.type === 'context') {
      rows.push({ kind: 'pair', left: l, right: l });
      i++;
    } else if (l.type === 'meta' || l.type === 'hunk') {
      rows.push({ kind: l.type === 'meta' ? 'meta' : 'full', left: l, right: null });
      i++;
    } else if (l.type === 'del') {
      const dels = [];
      while (i < lines.length && lines[i].type === 'del') { dels.push(lines[i]); i++; }
      const adds = [];
      while (i < lines.length && lines[i].type === 'add') { adds.push(lines[i]); i++; }
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) rows.push({ kind: 'pair', left: dels[k] || null, right: adds[k] || null });
    } else {
      rows.push({ kind: 'pair', left: null, right: l });
      i++;
    }
  }
  return rows;
}

// Collapse long runs of unchanged (context) lines into a single
// { type: 'collapsed', count } row, keeping `keep` lines of context around
// changes. Short runs are left intact.
export function collapseUnchanged(lines, keep = 3) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    if (run.length <= keep * 2) out.push(...run);
    else {
      out.push(...run.slice(0, keep));
      out.push({ type: 'collapsed', count: run.length - keep * 2, hidden: run.slice(keep, -keep) });
      out.push(...run.slice(-keep));
    }
    run = [];
  };
  for (const line of lines) {
    if (line.type === 'context') run.push(line);
    else { flush(); out.push(line); }
  }
  flush();
  return out;
}

// --- Changed-files summary ------------------------------------------

export function changedFilesSummary(diffs) {
  const files = (diffs || []).map((d) => ({
    path: d.path || d.file || '',
    status: d.status || 'M',
    additions: d.additions ?? 0,
    deletions: d.deletions ?? 0
  })).filter((f) => f.path);
  const additions = files.reduce((s, f) => s + f.additions, 0);
  const deletions = files.reduce((s, f) => s + f.deletions, 0);
  return { files, count: files.length, additions, deletions, visible: files.length >= 2 };
}

export function sortChangedFiles(files, mode) {
  const arr = [...files];
  if (mode === 'path') return arr.sort((a, b) => a.path.localeCompare(b.path));
  // Default: sort by size (additions + deletions), largest first.
  return arr.sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions) || a.path.localeCompare(b.path));
}

export function groupFilesByDirectory(files) {
  const groups = new Map();
  for (const f of files) {
    const i = f.path.lastIndexOf('/');
    const dir = i >= 0 ? f.path.slice(0, i) : '.';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(f);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dir, items]) => ({
      dir,
      files: items,
      additions: items.reduce((s, f) => s + f.additions, 0),
      deletions: items.reduce((s, f) => s + f.deletions, 0)
    }));
}

// --- Streaming / draft helpers ---------------------------------

// Text of the current turn as a snapshot sees it: the assistant messages
// after the last user message, concatenated in order. A turn can span
// several assistant messages (text before/after tool calls), so the
// snapshot's view of a turn is the concatenation, not the last message.
export function currentTurnAssistantText(messages) {
  let lastUser = -1;
  const list = messages || [];
  list.forEach((m, i) => { if (m && m.role === 'user') lastUser = i; });
  return list.slice(lastUser + 1)
    .filter((m) => m && m.role === 'assistant')
    .map((m) => m.text || '').join('');
}

// Reconcile accumulated streaming text against a fresh snapshot; returns
// the streaming text to keep ('' when the snapshot absorbed it). The
// snapshot is the source of truth at turn end, and projected message ids
// are synthetic per snapshot (ui-messages.cjs), so this compares content,
// scoped to the current turn — never to an older turn's text:
//  - snapshot's current-turn text starts with the stream: the stream is
//    fully in the snapshot (turn end, or a reconnect that caught up) —
//    drop the overlay so the text renders exactly once.
//  - stream starts with the snapshot's current-turn text: the snapshot
//    lags the stream (reconnect mid-turn) — keep the overlay; it heals
//    at turn end when the snapshot absorbs everything.
//  - neither is a prefix of the other (different turn, stale snapshot):
//    trust the snapshot and drop the stream so stale text never renders
//    alongside the real transcript.
// A snapshot with no current-turn text keeps the stream: the turn's
// message has not landed in the snapshot yet.
export function reconcileStreamingText(snapshotMessages, streamText) {
  if (!streamText) return '';
  const snap = currentTurnAssistantText(snapshotMessages);
  if (!snap) return streamText;
  if (snap.startsWith(streamText)) return '';
  if (streamText.startsWith(snap)) return streamText;
  return '';
}

// Batch token deltas to at most one flush per animation frame (or ~16ms
// when requestAnimationFrame is unavailable, e.g. node). Completed
// messages are never re-rendered through this path.
export function createFrameBatcher(onFlush) {
  let pending = [];
  let scheduled = false;
  const raf = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (cb) => setTimeout(cb, 16);
  const caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
  let handle = null;
  function flush() {
    scheduled = false;
    handle = null;
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    onFlush(batch);
  }
  return {
    push(item) {
      pending.push(item);
      if (!scheduled) {
        scheduled = true;
        handle = raf(flush);
      }
    },
    flush,
    dispose() {
      if (handle != null) caf(handle);
      scheduled = false;
      pending = [];
    }
  };
}

// Debounce a function until `ms` of idle time; returns { call, cancel, flush }.
export function createDebounced(fn, ms) {
  let timer = null;
  let lastArgs = null;
  return {
    call(...args) {
      lastArgs = args;
      clearTimeout(timer);
      timer = setTimeout(() => { timer = null; fn(...lastArgs); }, ms);
    },
    cancel() { clearTimeout(timer); timer = null; },
    flush() {
      if (timer) { clearTimeout(timer); timer = null; fn(...(lastArgs || [])); }
    }
  };
}

export function draftStorageKey(workspaceId, sessionId) {
  return `pieweb:draft:${workspaceId || ''}:${sessionId || ''}`;
}

// Turn pill helpers: user-turn indices for jump navigation.
export function userTurns(messages) {
  return (messages || []).map((m, i) => ({ message: m, index: i })).filter(({ message: m }) => m && m.role === 'user');
}
