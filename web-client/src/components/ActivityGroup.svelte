<script>
  import ToolCard from './ToolCard.svelte';
  import { activitySummary, formatDuration, toolStatus } from '../lib/transcript.js';

  // One activity unit. Two presentations, chosen by the
  // transcript setting: 'focused' (default heading + spine) or 'card'
  // (bordered tool-group card). Collapsed by default; running groups open.
  let { items = [], presentation = 'focused', onOpenFile = null } = $props();
  const summary = $derived(activitySummary(items));
  // Running groups start open, completed ones collapsed; a user toggle
  // overrides the derived default afterwards.
  let userExpanded = $state(null);
  let expanded = $derived(userExpanded ?? summary.running);
  const tools = $derived(items.filter((i) => i && i.kind !== 'thinking'));
  const thinking = $derived(items.filter((i) => i && i.kind === 'thinking'));
  // Edited-file strip shown while collapsed (focused mode): files named by
  // tool items that carry a path plus add/del counts.
  const editedFiles = $derived.by(() => {
    const files = new Map();
    for (const t of tools) {
      if (!t.path || (t.additions == null && t.deletions == null && !t.diff)) continue;
      const file = files.get(t.path) || { path: t.path, additions: 0, deletions: 0 };
      file.additions += t.additions ?? 0;
      file.deletions += t.deletions ?? 0;
      files.set(t.path, file);
    }
    return [...files.values()];
  });
  function basename(p) { const i = String(p).lastIndexOf('/'); return i >= 0 ? String(p).slice(i + 1) : String(p); }
  function statusGlyph(s) {
    return s === 'complete' ? '✓' : s === 'failed' ? '⚠' : s === 'stopped' ? '■' : s === 'running' ? '◌' : '⚙';
  }
  function toolNames() {
    const names = tools.slice(0, 3).map((t) => t.name || 'tool');
    return tools.length > 3 ? `${names.join(', ')} +${tools.length - 3}` : names.join(', ');
  }
</script>

{#if presentation === 'card'}
  <section class="activity-card" class:failed={summary.status === 'failed'} aria-label="Tool activity: {summary.label}">
    <button type="button" class="card-head" aria-expanded={expanded} onclick={() => (userExpanded = !expanded)}>
      <span class="chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      <span class="group-icon" aria-hidden="true">{#if summary.running}◌{:else}<svg width="13" height="13" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>{/if}</span>
      <span class="card-title">{summary.running ? 'Exploring…' : 'Explored'}</span>
      <span class="card-summary" title={toolNames()}>{toolNames()}</span>
      <span class="badges">
        <span class="badge">{summary.count}</span>
        {#if summary.failed}<span class="badge failed">⚠ {summary.failed} failed</span>{/if}
        {#if summary.stopped}<span class="badge stopped">■ {summary.stopped} stopped</span>{/if}
        {#if summary.unfinished && !summary.running}<span class="badge">? {summary.unfinished} unfinished</span>{/if}
        {#if summary.running}<span class="badge running"><span class="spinner" aria-hidden="true"></span>Running</span>{/if}
        {#if summary.durationMs >= 1000}<span class="badge dur">{formatDuration(summary.durationMs)}</span>{/if}
      </span>
    </button>
    {#if expanded}
      <div class="card-body">
        {#each thinking as t (t.id || t.text)}
          <details class="thinking">
            <summary><span aria-hidden="true">◉</span> Thinking</summary>
            <pre>{t.text || ''}</pre>
          </details>
        {/each}
        {#each tools as t, i (t.id || `${t.name}-${i}`)}
          {@const s = toolStatus(t)}
          <div class="card-row" class:failed-row={s === 'error'}>
            <span class="row-index">{i + 1}</span>
            <span class="row-icon" aria-hidden="true">{#if s === 'error'}⚠{:else if s === 'running'}◌{:else}<svg width="11" height="11" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>{/if}</span>
            <span class="row-name">{t.name || 'tool'}</span>
            <span class="row-summary" title={t.summary || ''}>{t.summary || ''}</span>
            {#if t.durationMs != null}<span class="row-dur">{formatDuration(t.durationMs)}</span>{/if}
            <span class="sr-only" role="status">Tool {t.name || 'tool'}: {s}</span>
            {#if s === 'error' && t.error}
              <span class="row-error-chip">Error</span>
              <pre class="row-error">{t.error}</pre>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </section>
{:else}
  <section class="activity-focused" aria-label="Activity: {summary.label}">
    <div class="af-head">
      <span class="status-slot {summary.status}" aria-hidden="true">{statusGlyph(summary.status)}</span>
      <span class="sr-only" role="status">Activity {summary.status}: {summary.label}</span>
      <button type="button" class="trigger" aria-expanded={expanded} onclick={() => (userExpanded = !expanded)}>
        <span>{summary.label}</span>
        <svg class="disclosure-chevron" class:chevron-right={!expanded} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
      </button>
      {#if summary.failed}<span class="secondary error-text">{summary.failed} failed {summary.failed === 1 ? 'tool' : 'tools'}</span>{/if}
      {#if summary.stopped}<span class="secondary">{summary.stopped} stopped</span>{/if}
      {#if summary.unfinished && !summary.running}<span class="secondary">{summary.unfinished} unfinished</span>{/if}
    </div>
    {#if !expanded && editedFiles.length}
      <ul class="edited-strip">
        {#each editedFiles as f (f.path)}
          <li>
            <span aria-hidden="true">▤</span>
            <button type="button" class="file-link" title={f.path} onclick={() => onOpenFile && onOpenFile(f.path)}>{basename(f.path)}</button>
            <span class="file-counts"><span class="add">+{f.additions}</span> <span class="del">−{f.deletions}</span></span>
          </li>
        {/each}
      </ul>
    {/if}
    {#if expanded}
      <div class="af-body">
        {#each thinking as t (t.id || t.text)}
          <details class="thinking">
            <summary><span aria-hidden="true">◉</span> Thinking</summary>
            <pre>{t.text || ''}</pre>
          </details>
        {/each}
        {#each tools as t, i (t.id || `${t.name}-${i}`)}
          <ToolCard tool={t} onOpenFile={onOpenFile} />
        {/each}
      </div>
    {/if}
  </section>
{/if}

<style>
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .spinner { display: inline-block; width: 8px; height: 8px; border: 2px solid var(--accent); border-top-color: transparent; border-radius: 50%; animation: spin 900ms linear infinite; vertical-align: -1px; margin-right: 3px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .badge { font-size: 10px; padding: 1px 6px; border: 1px solid var(--border-strong); border-radius: 10px; color: var(--muted); white-space: nowrap; }
  .badge.failed { color: var(--error); border-color: color-mix(in srgb, var(--error) 60%, transparent); }
  .badge.stopped { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 60%, transparent); }
  .badge.running { color: var(--accent); border-color: var(--accent); }
  .badge.dur { font-family: Consolas, monospace; }
  .thinking { font-size: 12px; color: var(--muted); padding: 5px 8px; }
  .thinking summary { cursor: pointer; display: flex; gap: 6px; align-items: center; }
  .thinking pre {
    margin: 6px 0 0; font-family: Consolas, monospace; font-size: 12px; white-space: pre-wrap;
    max-height: 280px; overflow: auto; color: var(--muted);
  }
  /* --- Focused (A) --- */
  .activity-focused { margin: 4px 0; }
  .af-head { display: flex; align-items: center; gap: 4px; min-height: 22px; color: var(--muted); flex-wrap: wrap; }
  .status-slot { width: 15px; text-align: center; flex: none; font-size: 12px; }
  .status-slot.complete { color: var(--success); }
  .status-slot.failed { color: var(--error); }
  .status-slot.stopped { color: var(--warning); }
  .status-slot.running { color: var(--accent); }
  .trigger { display: flex; align-items: center; gap: 5px; padding: 0 6px; margin-left: -6px; border-radius: 5px; line-height: 22px; font-size: 13px; color: var(--fg); }
  .trigger[aria-expanded='true'] { background: var(--hover); }
  .trigger:hover, .trigger:focus-visible { background: var(--hover); color: var(--fg-bright); }
  .chevron { font-size: 12px; color: var(--muted); }
  .secondary { font-size: 11px; color: var(--muted); }
  .secondary.error-text { color: var(--error); }
  .af-body { margin: 4px 0 0 6px; padding-left: 8px; border-left: 1px solid var(--border); display: flex; flex-direction: column; gap: 3px; }
  .edited-strip { list-style: none; margin: 3px 0 0 6px; padding: 0 0 0 12px; border-left: 1px solid var(--border); max-width: 373px; display: flex; flex-direction: column; }
  .edited-strip li { display: flex; align-items: center; gap: 6px; min-height: 18px; font-size: 12px; }
  .file-link { color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file-link:hover { text-decoration: underline; }
  .file-counts { font-family: Consolas, monospace; font-size: 10px; margin-left: auto; white-space: nowrap; }
  .add { color: var(--success); } .del { color: var(--error); }
  /* --- Tool-group card (B) --- */
  .activity-card { background: var(--tool-surface); border: 1px solid var(--border); border-radius: 8px; }
  .activity-card.failed { border-color: color-mix(in srgb, var(--error) 38%, var(--border)); }
  .card-head { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 11px; font-size: 12.5px; text-align: left; }
  .group-icon { font-size: 13px; display: inline-flex; align-items: center; }
  .group-icon svg, .row-icon svg { display: block; }
  .card-title { font-size: 13px; font-weight: 600; color: var(--fg-bright); }
  .card-summary { font-family: Consolas, monospace; font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
  .badges { display: flex; gap: 4px; flex: none; }
  .card-body { background: var(--surface-soft); border-top: 1px solid var(--border); padding: 4px 0; }
  .card-row { display: grid; grid-template-columns: 18px 16px auto minmax(0, 1fr) auto; gap: 4px; align-items: baseline; padding: 4px 11px; }
  .card-row.failed-row { background: color-mix(in srgb, var(--error) 7%, transparent); }
  .row-index { font-family: Consolas, monospace; font-size: 10px; color: var(--dim); }
  .row-icon { font-size: 11px; color: var(--muted); display: inline-flex; align-items: center; }
  .row-name { font-family: Consolas, monospace; font-size: 11.5px; }
  .row-summary { font-family: Consolas, monospace; font-size: 11px; color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-dur { font-family: Consolas, monospace; font-size: 10.5px; color: var(--muted); }
  .row-error-chip { grid-column: 3 / -1; font-size: 10px; color: var(--error); border: 1px solid color-mix(in srgb, var(--error) 60%, transparent); border-radius: 10px; padding: 0 6px; justify-self: start; }
  .row-error {
    grid-column: 1 / -1; background: var(--code-bg); border: 1px solid color-mix(in srgb, var(--error) 30%, transparent);
    border-radius: 6px; padding: 7px 9px; margin: 2px 0; font-family: Consolas, monospace; font-size: 11px;
    max-height: 180px; overflow: auto; white-space: pre-wrap; color: var(--error);
  }
  @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
</style>
