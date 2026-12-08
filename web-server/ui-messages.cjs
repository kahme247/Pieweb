// AgentMessage[] -> Transcript UI message shape.
// The SDK's own messages (see @earendil-works/pi-agent-core AgentMessage)
// are NOT what web-client/src/lib/transcript.js renders: the UI expects
//   { id, role: 'user'|'assistant'|'tool', kind, text, thinking,
//     tools: [{ id, name, status, summary, command, args, output, error,
//               durationMs, path, truncated, truncation }], diffs: [{ path, unified, status }] }
// A bash tool carries truncated:true when the SDK tail-truncated its
// stored output, plus truncation { outputLines, totalLines?,
// truncatedBy?, lastLinePartial? } — whatever the stored data supports
// (bashExecution messages keep only the boolean + the tail itself, so
// outputLines is counted from the stored output; bash toolResults keep
// the SDK's details.truncation totals). The card renders the honest
// kept range from it; nothing here invents a total.
// This module is the single mapping, used by the transcript route, the
// session snapshot (live turns) and the SSE session_changed frames, so all
// three surfaces render the same transcript. No format is invented beyond
// this documented projection of SDK fields; unknown message shapes are
// passed through as plain assistant text rather than dropped.
//
// SDK shapes handled:
//   user:      { role:'user', content: string | [{type:'text',text}] }
//   assistant: { role:'assistant', content: [{type:'thinking',thinking},
//                {type:'text',text}, {type:'toolCall',id,name,arguments}] }
//   toolResult:{ role:'toolResult', toolCallId, toolName,
//                content:[{type:'text',text}], isError, durationMs }
//   bashExecution: { role:'bashExecution', command, output, exitCode }
// Tool results are merged into the assistant message that made the call
// (status/output/error/durationMs); a result with no matching call becomes
// a standalone tool message so groupTranscript still shows the work.
// Unified diffs embedded in edit/write results (--- a/<path> +++ b/<path>
// @@ hunks) are extracted onto the owning assistant message as diffs.
'use strict';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text).join('');
  }
  return '';
}

function toolPath(name, args) {
  if (!args || typeof args !== 'object') return undefined;
  if (typeof args.path === 'string') return args.path;
  if (name === 'bash') return undefined;
  return undefined;
}

// Count added/removed lines in a unified diff body (header lines
// '--- '/'+++ ' are not changes). The diff head (+N −M) and the
// collapsed activity edited-strip both render only when the
// projection carries these counts — the SDK result carries no counts,
// so they are derived from the patch text here, next to extractDiffs.
function countDiffLines(unified) {
  let additions = 0, deletions = 0;
  for (const line of String(unified || '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
  }
  return { additions, deletions };
}

// Extract unified diffs from an edit/write tool result. Returns
// [{ path, unified, status }] or [].
// Headers are '--- a/<path>' / '+++ b/<path>' in seeded transcripts, but
// the SDK's own edit result carries its unified diff in details.patch
// with bare absolute-path headers ('--- /tmp/...' / '+++ /tmp/...' —
// measured against SDK 1.6.0), so the a//b/
// prefixes are optional here. The result TEXT of a real edit carries no
// diff at all ("Successfully replaced 1 block(s)..."), so callers must
// also pass details.patch — see diffsForResult below.
function extractDiffs(output) {
  if (typeof output !== 'string' || !output.includes('--- ') || !output.includes('+++ ')) return [];
  const diffs = [];
  // Split on diff headers: '--- [a/]<path>' followed by '+++ [b/]<path>'.
  const re = /--- (?:a\/)?([^\n]+)\n\+\+\+ (?:b\/)?([^\n]+)\n/g;
  let m;
  const starts = [];
  while ((m = re.exec(output)) !== null) starts.push({ path: m[1], index: m.index });
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1].index : output.length;
    const unified = output.slice(starts[i].index, end).trimEnd();
    if (unified.includes('@@')) {
      diffs.push({ path: starts[i].path, unified, status: 'M', ...countDiffLines(unified) });
    }
  }
  return diffs;
}

// Count the lines in stored tool output the way the SDK counts them for
// its own truncation (split on '\n', drop the empty tail after a final
// newline). Used only to state honestly how many lines a truncated bash
// tail actually holds — the persisted bashExecution message carries just
// a boolean, not the original total, so the kept tail is counted from
// the stored output itself (the SDK keeps the tail: truncateTail, last
// 2000 lines / 50KB, whichever hits first).
function countStoredLines(output) {
  const text = typeof output === 'string' ? output : '';
  if (!text) return 0;
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines.length;
}

// Truncation carried on a projected bash tool, from whatever the stored
// data actually supports — never invented:
//  - bashExecution message (`!` turns): only `truncated: true` survives,
//    so the range is the kept tail itself, counted from the stored
//    output ({ outputLines }). The original total is unknowable here.
//  - bash toolResult (model-driven): details.truncation has the real
//    totals (totalLines/outputLines/truncatedBy/lastLinePartial), so
//    the range is exact. Other tools are left alone (bash-only scope).
// Returns null when nothing truncated is recorded.
function truncationFromDetails(raw) {
  let details = raw && raw.details;
  if (typeof details === 'string') { try { details = JSON.parse(details); } catch { return null; } }
  const t = details && typeof details === 'object' ? details.truncation : null;
  if (!t || t.truncated !== true) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const out = { outputLines: num(t.outputLines), totalLines: num(t.totalLines) };
  if (typeof t.truncatedBy === 'string') out.truncatedBy = t.truncatedBy;
  if (t.lastLinePartial === true) out.lastLinePartial = true;
  return out;
}

// One-line summary for a collapsed tool card head (name + summary).
// The SDK toolCall carries arguments but no summary text, so the summary
// is the most informative argument: the path for file tools, the command
// for bash, the pattern for grep, the echoed text for MCP tools, the
// first code line for codemode. Empty when nothing informative exists.
function toolSummary(name, args) {
  if (!args || typeof args !== 'object') return '';
  const s = (v) => (typeof v === 'string' ? v : '');
  if (name === 'bash') return s(args.command);
  if (name === 'grep') return s(args.pattern) || s(args.path);
  if (name === 'codemode') return s(args.code).split('\n')[0].trim().slice(0, 80);
  if (s(args.path)) return s(args.path);
  if (s(args.command)) return s(args.command);
  if (s(args.text)) return s(args.text);
  for (const v of Object.values(args)) if (typeof v === 'string' && v) return v.slice(0, 80);
  return '';
}

// Codemode nested-call timeline: the SDK codemode result carries
// its nested calls in details.calls ([{ id, name, args, status, durationMs }]
// — measured against SDK 1.6.0: status 'ok', args a JSON string).
// details may be an object or a JSON string; anything else yields [].
function nestedCalls(raw) {
  let details = raw && raw.details;
  if (typeof details === 'string') { try { details = JSON.parse(details); } catch { return []; } }
  const calls = details && Array.isArray(details.calls) ? details.calls : null;
  if (!calls) return [];
  return calls.map((c, i) => {
    let args = c && c.args;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* keep the raw string */ } }
    const status = String(c && c.status || '').toLowerCase();
    return {
      id: (c && c.id) || `nested-${i}`,
      name: (c && c.name) || 'tool',
      status: status === 'ok' ? 'success' : status === 'error' || status === 'failed' ? 'error' : status || 'unfinished',
      args, summary: toolSummary(c && c.name, typeof args === 'object' ? args : {}),
      target: toolSummary(c && c.name, typeof args === 'object' ? args : {}),
      durationMs: c && typeof c.durationMs === 'number' ? c.durationMs : undefined,
    };
  });
}

// Diffs for one toolResult message: the result text first, then the SDK's
// details.patch (where a real edit/write result carries its unified diff —
// the text alone has none). Deduped by unified body so a result carrying
// the same diff in both places yields one diff, not two.
function diffsForResult(raw, text) {
  const out = extractDiffs(text);
  const patch = raw && raw.details && typeof raw.details.patch === 'string' ? raw.details.patch : null;
  if (patch) {
    for (const d of extractDiffs(patch)) {
      if (!out.some((x) => x.unified === d.unified)) out.push(d);
    }
  }
  return out;
}

function projectUiMessages(agentMessages) {
  const out = [];
  const byCallId = new Map(); // toolCallId -> { tool, owner }
  let n = 0;
  const nextId = (prefix) => `${prefix}-${++n}`;
  for (const raw of agentMessages || []) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.role === 'user') {
      out.push({
        id: nextId('u'), role: 'user', kind: 'text',
        text: textOf(raw.content), createdAt: raw.timestamp || null,
      });
    } else if (raw.role === 'assistant') {
      const parts = Array.isArray(raw.content) ? raw.content : [];
      const text = typeof raw.content === 'string' ? raw.content
        : parts.filter((p) => p.type === 'text').map((p) => p.text || '').join('');
      const thinking = parts.filter((p) => p.type === 'thinking').map((p) => p.thinking || '').join('\n');
      const msg = {
        id: nextId('a'), role: 'assistant', kind: 'text',
        text, thinking: thinking || undefined,
        tools: [], diffs: [], createdAt: raw.timestamp || null,
        durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
      };
      for (const p of parts) {
        if (p.type !== 'toolCall') continue;
        const args = p.arguments || {};
        const tool = {
          id: p.id || nextId('tc'), name: p.name || 'tool',
          status: 'unfinished', summary: toolSummary(p.name, args),
          args, command: p.name === 'bash' ? (args.command || '') : undefined,
          path: toolPath(p.name, args), output: undefined, error: undefined,
          durationMs: undefined,
        };
        msg.tools.push(tool);
        if (p.id) byCallId.set(p.id, { tool, owner: msg });
      }
      out.push(msg);
    } else if (raw.role === 'toolResult') {
      const text = textOf(raw.content);
      const hit = raw.toolCallId ? byCallId.get(raw.toolCallId) : null;
      if (hit) {
        hit.tool.status = raw.isError ? 'error' : 'success';
        hit.tool.output = text;
        if (raw.isError) hit.tool.error = text;
        if (typeof raw.durationMs === 'number') hit.tool.durationMs = raw.durationMs;
        // Bash tool results carry the SDK's truncation record in
        // details.truncation (totalLines/outputLines/truncatedBy) — the
        // card renders the honest kept range from it. The
        // bash_end broadcast has the same flag, but it is transient;
        // the projection is what the snapshot/transcript render.
        if (hit.tool.name === 'bash') {
          const tr = truncationFromDetails(raw);
          if (tr) { hit.tool.truncated = true; hit.tool.truncation = tr; }
        }
        const diffs = diffsForResult(raw, text);
        if (diffs.length) {
          hit.owner.diffs.push(...diffs);
          // The owning tool carries the same counts so the collapsed
          // activity edited-strip and the diff head render.
          hit.tool.additions = diffs.reduce((s, d) => s + (d.additions || 0), 0);
          hit.tool.deletions = diffs.reduce((s, d) => s + (d.deletions || 0), 0);
          hit.tool.diff = diffs[0].unified;
          if (!hit.tool.path) hit.tool.path = diffs[0].path;
        }
        const nested = nestedCalls(raw);
        if (nested.length) hit.tool.nested = nested;
      } else {
        const diffs = diffsForResult(raw, text);
        const nested = nestedCalls(raw);
        const bashTr = (raw.toolName || 'tool') === 'bash' ? truncationFromDetails(raw) : null;
        out.push({
          id: nextId('t'), role: 'tool', kind: 'tool-call',
          text: '', tools: [{
            id: raw.toolCallId || nextId('tc'), name: raw.toolName || 'tool',
            status: raw.isError ? 'error' : 'success', summary: '',
            args: {}, output: text, error: raw.isError ? text : undefined,
            durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
            truncated: bashTr ? true : undefined,
            truncation: bashTr || undefined,
            additions: diffs.length ? diffs.reduce((s, d) => s + (d.additions || 0), 0) : undefined,
            deletions: diffs.length ? diffs.reduce((s, d) => s + (d.deletions || 0), 0) : undefined,
            nested: nested.length ? nested : undefined,
          }],
          diffs, createdAt: raw.timestamp || null,
        });
      }
    } else if (raw.role === 'bashExecution') {
      // The SDK persists `truncated` on the bashExecution message
      // (recordBashResult) and the worker's bash_end broadcast carries
      // the same flag — but this projection dropped it, so the card
      // never knew the stored output is a tail. Carry the boolean plus
      // the kept-tail line count, counted from the stored output: the
      // original total does not survive, so no total is claimed.
      const truncated = raw.truncated === true;
      out.push({
        id: nextId('b'), role: 'tool', kind: 'tool-call',
        text: '', tools: [{
          id: nextId('tc'), name: 'bash', status: raw.exitCode === 0 ? 'success' : 'error',
          summary: raw.command || '', command: raw.command || '', output: raw.output || '',
          error: raw.exitCode === 0 ? undefined : (raw.output || `exit code ${raw.exitCode}`),
          durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : undefined,
          truncated: truncated ? true : undefined,
          truncation: truncated ? { outputLines: countStoredLines(raw.output || '') } : undefined,
        }],
        diffs: [], createdAt: raw.timestamp || null,
      });
    } else if (['compactionSummary', 'branchSummary', 'session_info', 'system'].includes(raw.role)) {
      // Non-transcript roles: summaries and system prompts carry no
      // transcript text for the UI and are intentionally skipped.
      continue;
    } else {
      // Unknown/custom message with readable text: keep it visible rather
      // than silently dropping transcript content.
      const text = textOf(raw.content);
      if (text) out.push({ id: nextId('x'), role: 'assistant', kind: 'text', text, tools: [], diffs: [] });
    }
    // Other roles (compaction summaries, branch summaries, session_info)
    // carry no transcript text for the UI and are intentionally skipped.
  }
  return out;
}

module.exports = { projectUiMessages, extractDiffs };
