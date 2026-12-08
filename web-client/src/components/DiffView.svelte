<script>
  import { SvelteSet } from 'svelte/reactivity';
  import { parseDiff, collapseUnchanged, pairDiffRows } from '../lib/transcript.js';
  import { escapeHtml } from '../lib/markdown.js';

  // Unified / side-by-side diff.
  // diff: { path, status: 'A'|'M'|'D'|'R', additions, deletions,
  //         unified: string, hunks?: [{ header, lines: [...] }] }
  let { diff = {}, onOpenFile = null } = $props();
  let mode = $state('unified'); // 'unified' | 'side-by-side'
  let expandedRuns = new SvelteSet();

  const hunks = $derived(
    diff.hunks && diff.hunks.length ? diff.hunks : parseDiff(diff.unified || '')
  );
  const hasLines = $derived(hunks.some((h) => h.lines.length > 0));
  const statusLabel = $derived({ A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' }[diff.status] || diff.status || '');

  function toggleRun(key) {
    if (expandedRuns.has(key)) expandedRuns.delete(key); else expandedRuns.add(key);
  }

  // Side-by-side pairing lives in lib/transcript.js (pairDiffRows) so it
  // is unit-testable; see the comment there for the pairing rules.
  const pairRows = pairDiffRows;

  function segmentsHtml(line) {
    if (!line) return '';
    if (line.highlights && line.highlights.length) {
      return line.highlights
        .map((s) => s.changed ? `<span class="word-changed">${escapeHtml(s.text)}</span>` : escapeHtml(s.text))
        .join('');
    }
    return escapeHtml(line.text ?? '');
  }
</script>

<div class="diff-shell">
  <div class="diff-head">
    <button type="button" class="path-btn" title={diff.path} onclick={() => onOpenFile && onOpenFile(diff.path)} aria-label="Open file {diff.path}">
      <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5l3.5 3.5v9.5h-8.5z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" /><path d="M9 1.5V5h3.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" /></svg><span class="path">{diff.path || 'unknown file'}</span>
    </button>
    <span class="diff-right">
      {#if diff.status}<span class="status-badge status-{diff.status}" title={statusLabel}>{diff.status}</span>{/if}
      {#if diff.additions != null || diff.deletions != null}
        <span class="stats"><span class="add">+{diff.additions ?? 0}</span> <span class="del">−{diff.deletions ?? 0}</span></span>
      {/if}
      <button
        type="button" class="mode-btn" aria-label={mode === 'unified' ? 'Switch to side-by-side diff' : 'Switch to line-by-line diff'}
        onclick={() => (mode = mode === 'unified' ? 'side-by-side' : 'unified')}
      >{#if mode === 'unified'}<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="5.5" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.3" /><rect x="9" y="2.5" width="5.5" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.3" /></svg>{:else}<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><line x1="2" y1="4" x2="14" y2="4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /><line x1="2" y1="8" x2="14" y2="8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /><line x1="2" y1="12" x2="14" y2="12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>{/if}</button>
    </span>
  </div>

  {#if !hasLines}
    <p class="empty-diff">No changes</p>
  {:else if mode === 'unified'}
    <div class="diff-body unified">
      {#each hunks as hunk, hi (hi)}
        {#if hunk.header}<div class="hunk-row">{hunk.header}</div>{/if}
        {#each collapseUnchanged(hunk.lines) as row, ri (ri)}
          {#if row.type === 'collapsed'}
            <button type="button" class="collapsed-row" aria-expanded={expandedRuns.has(`${hi}:${ri}`)} onclick={() => toggleRun(`${hi}:${ri}`)}>
              {expandedRuns.has(`${hi}:${ri}`) ? '▾' : '▸'} {row.count} unchanged lines
            </button>
            {#if expandedRuns.has(`${hi}:${ri}`)}
              {#each row.hidden || [] as hidden (hidden.oldNo)}
                <div class="diff-line context">
                  <span class="ln">{hidden.oldNo ?? ''}</span>
                  <span class="ln">{hidden.newNo ?? ''}</span>
                  <span class="sign"></span>
                  <span class="code">{hidden.text ?? ''}</span>
                </div>
              {/each}
            {/if}
          {:else if row.type === 'meta'}
            <div class="diff-line meta"><span></span><span></span><span></span><span class="code">{row.text}</span></div>
          {:else}
            <div class="diff-line {row.type}">
              <span class="ln">{row.oldNo ?? ''}</span>
              <span class="ln">{row.newNo ?? ''}</span>
              <span class="sign">{row.type === 'add' ? '+' : row.type === 'del' ? '−' : ''}</span>
              <span class="code">{@html segmentsHtml(row)}</span>
            </div>
          {/if}
        {/each}
      {/each}
    </div>
  {:else}
    <div class="diff-body side-by-side">
      {#each hunks as hunk (hunk.header)}
        {#if hunk.header}<div class="hunk-row">{hunk.header}</div>{/if}
        {#each pairRows(hunk.lines) as row, ri (ri)}
          {#if row.kind === 'full' || row.kind === 'meta'}
            <div class="pair-row full"><span class="code">{row.left ? row.left.text ?? '' : ''}</span></div>
          {:else}
            <div class="pair-row">
              <span class="cell {row.left ? row.left.type : 'empty'}">
                <span class="ln">{row.left?.oldNo ?? ''}</span><span class="sign">{row.left?.type === 'del' ? '−' : ''}</span>
                <span class="code">{@html segmentsHtml(row.left)}</span>
              </span>
              <span class="cell {row.right ? row.right.type : 'empty'}">
                <span class="ln">{row.right?.newNo ?? ''}</span><span class="sign">{row.right?.type === 'add' ? '+' : ''}</span>
                <span class="code">{@html segmentsHtml(row.right)}</span>
              </span>
            </div>
          {/if}
        {/each}
      {/each}
    </div>
  {/if}
</div>

<style>
  .diff-shell { background: var(--code-bg); border: 1px solid var(--border); border-radius: 7px; font-family: Consolas, 'JetBrains Mono', monospace; font-size: 12px; overflow: hidden; }
  .diff-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; background: var(--surface-soft); padding: 5px 10px; border-bottom: 1px solid var(--border); }
  .path-btn { display: flex; gap: 6px; align-items: center; min-width: 0; font-family: Consolas, monospace; font-size: 11.5px; color: var(--fg); }
  .path-btn:hover { color: var(--link); text-decoration: underline; }
  .path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .diff-right { display: flex; gap: 8px; align-items: center; flex: none; }
  .status-badge { font-size: 10.5px; font-weight: 700; padding: 0 5px; border-radius: 4px; border: 1px solid var(--border-strong); }
  .status-A { color: var(--success); } .status-M { color: var(--warning); }
  .status-D { color: var(--error); } .status-R { color: var(--link); }
  .stats { font-size: 11px; }
  .add { color: var(--success); } .del { color: var(--error); }
  .mode-btn { font-size: 13px; padding: 2px 6px; border-radius: 5px; display: inline-flex; align-items: center; color: var(--muted); }
  .mode-btn:hover { background: var(--hover); color: var(--fg); }
  .mode-btn svg { display: block; }
  .path-btn svg { flex: none; }
  .diff-body { max-height: 420px; overflow: auto; line-height: 1.5; padding: 1px 8px; }
  .diff-line { display: grid; grid-template-columns: 40px 40px 14px 1fr; white-space: pre; }
  .diff-line.add { background: var(--diff-add); }
  .diff-line.del { background: var(--diff-del); }
  .diff-line.add .sign { color: var(--success); }
  .diff-line.del .sign { color: var(--error); }
  .ln { font-size: 11px; color: var(--dim); text-align: right; padding-right: 6px; }
  .sign { text-align: center; }
  .code { overflow-wrap: break-word; white-space: pre-wrap; }
  .word-changed { background: color-mix(in srgb, var(--warning) 32%, transparent); border-radius: 2px; }
  .hunk-row { background: var(--surface-soft); color: var(--link); padding: 2px 8px; white-space: pre-wrap; }
  .collapsed-row { display: block; width: 100%; text-align: left; padding: 3px 10px; font-family: 'Segoe UI', system-ui, sans-serif; font-size: 11px; color: var(--link); background: var(--surface-soft); border-radius: 4px; }
  .collapsed-row:hover { text-decoration: underline; }
  .diff-line.meta { color: var(--dim); }
  .empty-diff { text-align: center; padding: 18px; color: var(--dim); font-size: 12px; font-family: 'Segoe UI', system-ui, sans-serif; margin: 0; }
  .pair-row { display: grid; grid-template-columns: 1fr 1fr; }
  .pair-row.full { grid-template-columns: 1fr; background: var(--surface-soft); color: var(--dim); padding: 2px 8px; white-space: pre-wrap; }
  .cell { display: grid; grid-template-columns: 34px 14px 1fr; white-space: pre; min-width: 0; }
  .cell:first-child { border-right: 1px solid var(--border); }
  .cell.add { background: var(--diff-add); }
  .cell.del { background: var(--diff-del); }
  .cell.empty { background: color-mix(in srgb, var(--fg) 2%, transparent); }
  @media (max-width: 700px) { .diff-line { grid-template-columns: 30px 30px 14px 1fr; } }
</style>
