<script>
  import { SvelteSet } from 'svelte/reactivity';
  import { formatDuration, toolStatus, truncationNote } from '../lib/transcript.js';

  // One tool call. Collapsed: one 28px line, whole row toggles.
  // Expanded: Command/Arguments/Output sections; codemode cards expand into
  // a nested timeline with a Script section. `tool` shape (tolerant of
  // missing fields): { id, name, status, summary, command, args, output,
  // error, durationMs, path, images, nested: [tool], script, cost,
  // truncated, truncation: { outputLines, totalLines?, truncatedBy?,
  // lastLinePartial? } }. When truncated is true the head carries a
  // "Truncated" badge and the expanded Output section states the honest
  // kept range via truncationNote(); short runs show neither.
  let { tool = {}, open = false, onOpenFile = null } = $props();
  // `open` is the initial state; user toggles override it afterwards.
  let userExpanded = $state(null);
  let expanded = $derived(userExpanded ?? open);
  let copied = $state('');
  let expandedNested = new SvelteSet();
  function toggleNested(key) {
    if (expandedNested.has(key)) expandedNested.delete(key); else expandedNested.add(key);
  }
  const status = $derived(toolStatus(tool));
  const truncNote = $derived(truncationNote(tool));
  const isCodemode = $derived(
    (tool.nested && tool.nested.length > 0) || /^codemode/i.test(tool.name || '')
  );
  const title = $derived(isCodemode ? 'Codemode' : (tool.name || 'tool'));
  const script = $derived(tool.script || (typeof tool.args?.code === 'string' ? tool.args.code : ''));
  const callCount = $derived(tool.nested?.length || 0);
  const output = $derived(tool.error || tool.output);

  async function copyText(text, what) {
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch {} ta.remove();
    }
    copied = what;
    setTimeout(() => { copied = ''; }, 1500);
  }
  function statusGlyph(s) {
    return s === 'success' ? '✓' : s === 'error' ? '⚠' : s === 'stopped' ? '■' : s === 'running' ? '◌' : '·';
  }
</script>

<div class="tool-card" class:expanded class:error={status === 'error'} class:running={status === 'running'}>
  <button
    type="button" class="tool-head" aria-expanded={expanded}
    aria-label="{title}: {tool.summary || status}"
    onclick={() => (userExpanded = !expanded)}
  >
    <span class="tool-icon" aria-hidden="true">{#if isCodemode}<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5 2 8l3 3m6-6 3 3-3 3M9.5 3l-3 10" /></svg>{:else}<svg width="14" height="14" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>{/if}</span>
    <span class="tool-name" title={title}>{title}</span>
    {#if isCodemode && callCount}<span class="call-count">{callCount} {callCount === 1 ? 'call' : 'calls'}</span>
    {:else if !isCodemode && tool.summary}<span class="tool-summary" title={tool.summary}>{tool.summary}</span>{/if}
    <span class="badges">
      {#if status === 'running'}<span class="badge running"><span class="spinner" aria-hidden="true"></span>Running</span>{/if}
      {#if status === 'error'}<span class="badge error">Error</span>{/if}
      {#if status === 'stopped'}<span class="badge stopped">■ Stopped</span>{/if}
      {#if tool.truncated}<span class="badge trunc" title={truncNote || 'Output truncated'}>Truncated</span>{/if}
      {#if tool.durationMs != null}<span class="badge dur">{formatDuration(tool.durationMs)}</span>{/if}
    </span>
    <span class="sr-only" role="status">Status: {status}</span>
  </button>

  {#if expanded}
    <div class="tool-body">
      {#if isCodemode}
        {#if isCodemode && tool.nested}
          <details class="tool-disclosure" open>
            <summary>Activity <span>{callCount} {callCount === 1 ? 'call' : 'calls'}</span></summary>
            <div class="nested-timeline">
              {#each tool.nested as nested, ni (nested.id || `${nested.name}-${ni}`)}
                {@const ns = toolStatus(nested)}
                {@const nkey = nested.id || `${nested.name}-${ni}`}
                {@const nopen = expandedNested.has(nkey)}
                <div class="nested-call">
                  <span class="status-dot {ns}" aria-hidden="true"></span>
                  <span class="sr-only" role="status">Nested call {nested.name || 'tool'}: {ns}</span>
                  <button type="button" class="nested-head" aria-expanded={nopen} onclick={() => toggleNested(nkey)}>
                    <span class="nested-name" title={nested.name || 'tool'}>{nested.name || 'tool'}</span>
                    <span class="nested-target" title={nested.summary || nested.target || nested.path || ''}>{nested.summary || nested.target || nested.path || ''}</span>
                  </button>
                  {#if nopen}
                    <div class="nested-body">
                      <p class="nested-status">Status: {ns}{nested.durationMs != null && nested.durationMs >= 1000 ? ` · ${formatDuration(nested.durationMs)}` : ''}</p>
                      {#if nested.args !== undefined}
                        <pre class="output">{typeof nested.args === 'string' ? nested.args : JSON.stringify(nested.args, null, 2)}</pre>
                      {/if}
                      {#if nested.diff}
                        <pre class="output">{nested.diff}</pre>
                      {/if}
                      {#if nested.error}<pre class="output error-text">{nested.error}</pre>{/if}
                      {#if nested.path && onOpenFile}
                        <button type="button" class="link-btn" onclick={() => onOpenFile(nested.path)}>Open file</button>
                      {/if}
                    </div>
                  {/if}
                </div>
              {/each}
          </div>
          </details>
        {/if}
        {#if script}
          <div class="script-section">
            <details class="tool-disclosure">
              <summary>Script <span>JavaScript</span></summary>
              <pre class="output">{script}</pre>
            </details>
            <button type="button" class="script-copy" aria-label="Copy script" onclick={() => copyText(script, 'script')}>
              {copied === 'script' ? 'Copied' : 'Copy'}
            </button>
          </div>
        {/if}
        {#if tool.cost}<p class="cost-note">Model cost: {tool.cost}</p>{/if}
      {:else}
        {#if tool.command}
          <div class="section">
            <div class="section-head"><span class="section-label">Command</span>
              {#if tool.path}<button type="button" class="link-btn" onclick={() => onOpenFile && onOpenFile(tool.path)}>Open file</button>{/if}
            </div>
            <pre class="output">{tool.command}</pre>
          </div>
        {:else if tool.args !== undefined}
          <div class="section">
            <div class="section-head"><span class="section-label">Arguments</span>
              {#if tool.path}<button type="button" class="link-btn" onclick={() => onOpenFile && onOpenFile(tool.path)}>Open file</button>{/if}
            </div>
            <pre class="output">{typeof tool.args === 'string' ? tool.args : JSON.stringify(tool.args, null, 2)}</pre>
          </div>
        {/if}
      {/if}
      {#if output}
        <div class="section">
          <span class="section-label">Output</span>
          <pre class="output" class:error-text={status === 'error'}>{output}</pre>
        </div>
      {:else if !isCodemode}
        <p class="empty-note">{tool.output === '' ? 'No output.' : 'No output yet.'}</p>
      {/if}
      {#if truncNote}<p class="trunc-note">{truncNote}</p>{/if}
      {#if tool.images && tool.images.length}
        <div class="section">
          <span class="section-label">Images</span>
          <div class="images">
            {#each tool.images as img, i (i)}
              <button type="button" class="img-thumb" aria-label="Open result image {i + 1}"
                onclick={() => window.open(typeof img === 'string' ? img : img.url, '_blank')}>
                <img src={typeof img === 'string' ? img : img.url} alt="Tool result {i + 1}">
              </button>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .tool-card { border: 1px solid transparent; border-radius: 6px; min-width: 0; }
  .tool-card.expanded { background: var(--tool-surface); border-color: var(--border); }
  .tool-card.expanded.error { border-color: color-mix(in srgb, var(--error) 60%, var(--border)); }
  .tool-head {
    display: flex; align-items: center; gap: 8px; min-height: 28px; width: 100%;
    padding: 3px 8px; border-radius: 6px; text-align: left; color: var(--fg);
  }
  .tool-head:hover { background: var(--hover); }
  .tool-icon { color: var(--muted); flex: none; display: inline-flex; align-items: center; }
  .tool-icon svg { display: block; }
  .tool-name { font-size: 13px; font-weight: 600; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: none; }
  .call-count { color: var(--muted); font-size: 12px; flex: 1; }
  .tool-head > .badges { margin-inline-start: auto; }
  .tool-summary { font-size: 13px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
  .badges { display: flex; gap: 4px; flex: none; }
  .badge { font-size: 10px; padding: 1px 6px; border: 1px solid var(--border-strong); border-radius: 10px; color: var(--muted); white-space: nowrap; }
  .badge.error { color: var(--error); border-color: transparent; }
  .badge.trunc { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 60%, transparent); }
  .badge.stopped { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 60%, transparent); }
  .badge.running { color: var(--accent); border-color: var(--accent); }
  .badge.dur { font-family: Consolas, monospace; }
  .spinner { display: inline-block; width: 8px; height: 8px; border: 2px solid var(--accent); border-top-color: transparent; border-radius: 50%; animation: spin 900ms linear infinite; vertical-align: -1px; margin-right: 3px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .tool-body { padding: 8px 10px; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
  .section { display: flex; flex-direction: column; gap: 4px; }
  .section-head { display: flex; justify-content: space-between; align-items: center; }
  .section-label { font-size: 11px; font-weight: 600; color: var(--dim); }
  .link-btn { font-size: 11px; color: var(--link); }
  .link-btn:hover { text-decoration: underline; }
  .tool-disclosure summary { cursor: pointer; padding: 4px 2px; font-weight: 600; }
  .tool-disclosure summary span { margin-inline-start: 4px; color: var(--muted); font-size: 11px; font-weight: 400; }
  .tool-disclosure summary::marker { color: var(--muted); }
  .script-section { position: relative; }
  .script-section summary { padding-inline-end: 55px; }
  .script-copy { position: absolute; inset-block-start: 1px; inset-inline-end: 0; padding: 4px 6px; color: var(--link); font-size: 11px; }
  .script-copy:hover { text-decoration: underline; }
  .output {
    background: var(--code-bg); border: 1px solid var(--border); border-radius: 6px;
    padding: 8px 10px; margin: 0; font-family: Consolas, 'JetBrains Mono', monospace;
    font-size: 12px; line-height: 1.48; max-height: 280px; overflow: auto;
    white-space: pre-wrap; overflow-wrap: break-word; color: var(--fg);
  }
  .output.error-text { color: var(--error); }
  .empty-note { color: var(--muted); font-size: 12px; margin: 0; }
  .trunc-note { color: var(--muted); font-size: 12px; margin: 0; }
  .cost-note { color: var(--muted); font-size: 12px; margin: 0; }
  .images { display: flex; gap: 8px; flex-wrap: wrap; }
  .img-thumb { padding: 2px; border: 1px solid var(--border-strong); border-radius: 6px; max-width: 180px; max-height: 120px; overflow: hidden; }
  .img-thumb img { max-width: 176px; max-height: 116px; display: block; }
  .nested-timeline { padding-left: 12px; display: flex; flex-direction: column; gap: 2px; }
  .nested-call { position: relative; border-left: 1px solid var(--border-strong); padding-left: 14px; }
  .status-dot { position: absolute; left: -4px; top: 8px; width: 7px; height: 7px; border-radius: 50%; background: var(--success); }
  .status-dot.error { background: var(--error); border-radius: 0; }
  .status-dot.running { width: 9px; height: 9px; left: -5px; background: transparent; border: 2px solid var(--accent); border-top-color: transparent; animation: spin 900ms linear infinite; }
  .status-dot.stopped, .status-dot.unfinished { background: var(--muted); }
  .nested-head {
    display: grid; grid-template-columns: fit-content(25%) minmax(0, 1fr); gap: 6px;
    padding: 2px 6px; border-radius: 6px; width: 100%; text-align: left; align-items: baseline;
  }
  .nested-head:hover { background: var(--hover); }
  .nested-name { font-family: Consolas, monospace; font-size: 11px; color: var(--muted); max-width: 16ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .nested-target { font-size: 12px; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .nested-body { padding: 4px 6px 6px; display: flex; flex-direction: column; gap: 6px; }
  .nested-status { font-size: 11px; color: var(--muted); margin: 0; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  @media (prefers-reduced-motion: reduce) { .spinner, .status-dot.running { animation: none; } }
</style>
