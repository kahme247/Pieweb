<script>
  import { api } from '../lib/api.js';

  let { workspaceId = '', sessionId = '', onBack = () => {} } = $props();
  let extensions = $state([]);
  let enabledCount = $state(0);
  let total = $state(0);
  let note = $state('');
  let live = $state(false);
  let loading = $state(true);
  let loadError = $state('');
  let status = $state('');
  let query = $state('');
  let toggling = $state(null);
  let reloading = $state(false);
  let inventoryWarning = $state('');

  let base = $derived(`/api/workspaces/${encodeURIComponent(workspaceId)}${sessionId ? `/session-panes/${encodeURIComponent(sessionId)}` : ''}`);

  async function load() {
    loading = true; loadError = '';
    try {
      const d = await api(`${base}/extensions`);
      inventoryWarning = d.liveError || '';
      extensions = Array.isArray(d) ? d : d.extensions || [];
      total = typeof d.total === 'number' ? d.total : extensions.length;
      enabledCount = typeof d.enabledCount === 'number' ? d.enabledCount : extensions.filter((e) => e.enabled).length;
      note = typeof d.note === 'string' ? d.note : '';
      live = d.live === true;
    } catch (e) {
      loadError = `Could not load extensions: ${e.message || e}`;
      extensions = []; total = 0; enabledCount = 0;
    }
    loading = false;
  }
  $effect(() => { if (workspaceId) load(); });

  let filtered = $derived(extensions.filter((e) => {
    const q = query.trim().toLowerCase();
    return !q || [e.name, e.path, e.badge, e.source, e.scope, ...(e.tools || [])].filter(Boolean).join(' ').toLowerCase().includes(q);
  }));

  async function reload() {
    reloading = true; status = '';
    try {
      await api(`${base}/reload`, { method: 'POST' });
      await load();
      if (!loadError) status = 'Pi config reloaded.';
    } catch (error) {
      status = 'Could not reload Pi config: ' + error.message;
    } finally {
      reloading = false;
    }
  }

  async function toggle(ext) {
    if (!ext.canToggle || toggling || reloading) return;
    toggling = ext.path; status = '';
    try {
      const id = ext.kind === 'builtin' ? ext.name : ext.path;
      const d = await api(`${base}/extensions/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled: !ext.enabled } });
      extensions = Array.isArray(d) ? d : d.extensions || extensions;
      total = typeof d.total === 'number' ? d.total : extensions.length;
      enabledCount = typeof d.enabledCount === 'number' ? d.enabledCount : extensions.filter((x) => x.enabled).length;
      status = `${ext.name} ${ext.enabled ? 'disabled' : 'enabled'} — applies on ${d.appliesOn || 'next session start'}.`;
    } catch (e) {
      // No optimistic flip anywhere: a failed PATCH leaves the switch
      // exactly as the server reported it.
      status = `Could not change ${ext.name}: ${e.message || e}`;
    }
    toggling = null;
  }
</script>

<div class="ext-page">
  <div class="topbar">
    <button class="back" onclick={onBack} aria-label="Back">←</button>
    <svg class="glyph" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 4 9 5 9-5" /></svg>
    <h1>Extensions</h1>
    {#if !loading}<span class="count-pill" aria-label="{total} extensions">{total}</span>{/if}
    <button class="refresh" onclick={reload} disabled={loading || reloading || !!toggling} aria-label="Reload Pi config" title="Reload Pi config">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 7a5.5 5.5 0 1 0-.6 4m.6-7.5V7H10" /></svg>
    </button>
  </div>

  <div class="search-row">
    <div class="search-box">
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5" /><line x1="10.6" y1="10.6" x2="14" y2="14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
      <input type="search" bind:value={query} placeholder="Search extensions…" aria-label="Search extensions" />
      {#if query}<button class="clear" onclick={() => (query = '')} aria-label="Clear search">✕</button>{/if}
    </div>
    <span class="enabled-count">{enabledCount} enabled</span>
  </div>
  {#if status || reloading}<p class="status" role="status">{reloading ? 'Reloading Pi config…' : status}</p>{/if}

  <div class="content">
    {#if inventoryWarning}<p class="error" role="alert">{inventoryWarning}</p>{/if}
    {#if loading}
      <p class="muted">Loading extensions…</p>
    {:else if loadError}
      <p class="error" role="alert">{loadError} <button class="retry" onclick={load}>Retry</button></p>
    {:else if extensions.length === 0}
      <p class="muted empty-state">No extensions installed. Install a Pi package or add an extension in your Pi agent directory.</p>
    {:else}
      <p class="of-label">{filtered.length} of {total}</p>
      {#if filtered.length === 0}
        <p class="muted empty-state">No extensions match “{query}”.</p>
      {:else}
        <ul class="list">
          {#each filtered as ext (ext.path)}
            <li class="row">
              <div class="row-main">
                <div class="badge-line"><strong class="ext-name">{ext.name}</strong><span class="badge" class:builtin={ext.kind === 'builtin'} class:inline={ext.kind === 'inline'}>{ext.badge}</span></div>
                <p class="path" title={ext.path}>{ext.path}</p>
                {#if !ext.enabled && ext.loaded}
                  <p class="sub">Disabled in config; still loaded by this session.</p>
                {:else if !ext.enabled}
                  <p class="sub">Disabled — not loaded by this session.</p>
                {:else if !ext.canToggle}
                  <p class="sub">Managed by Pi; this extension is read-only here.</p>
                {:else if !ext.loaded}
                  <p class="sub">Enabled in config; not loaded by this session.</p>
                {:else if ext.tools?.length}
                  <p class="sub">Tools: {ext.tools.join(', ')}</p>
                {/if}
              </div>
              <button
                class="switch" role="switch" aria-checked={ext.enabled} aria-label="{ext.enabled ? 'Disable' : 'Enable'} {ext.name}"
                class:on={ext.enabled} disabled={!ext.canToggle || !!toggling || reloading}
                title={ext.canToggle ? `${ext.enabled ? 'Disable' : 'Enable'} ${ext.name}` : 'Managed by Pi; read-only'}
                onclick={() => toggle(ext)}
              ><span class="knob"></span></button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if note}<p class="note">{note}</p>{/if}
      {#if !live}<p class="note">No live session yet — inline extensions are listed only once a session is running.</p>{/if}
    {/if}
  </div>
</div>

<style>
  .ext-page { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--bg); }
  .topbar { min-height: 46px; display: flex; align-items: center; gap: 8px; padding: 0 16px; border-bottom: 1px solid var(--border); flex: none; }
  .topbar h1 { font-size: 15px; margin: 0; color: var(--fg-bright); }
  .glyph { color: var(--fg-bright); font-size: 15px; }
  .back { padding: 4px 8px; border-radius: 6px; }
  .back:hover { background: var(--hover); }
  .count-pill { background: var(--surface-soft); border: 1px solid var(--border-strong); border-radius: 10px; padding: 1px 8px; font-size: 12px; color: var(--muted); }
  .refresh { margin-left: auto; display: flex; align-items: center; padding: 6px; border-radius: 6px; color: var(--muted); }
  .refresh:hover:not(:disabled) { background: var(--hover); color: var(--fg); }
  .refresh:disabled { opacity: .4; }
  .search-row { display: flex; align-items: center; gap: 12px; width: 720px; max-width: 100%; margin: 0 auto; padding: 12px 18px 0; flex: none; box-sizing: border-box; }
  .search-box { flex: 1; display: flex; align-items: center; gap: 8px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 8px; padding: 7px 10px; color: var(--muted); }
  .search-box svg { flex: none; display: block; }
  .search-box input { flex: 1; min-width: 0; border: none; background: transparent; color: var(--fg); font-size: 13px; outline: none; }
  .clear { color: var(--muted); padding: 0 4px; border-radius: 4px; }
  .clear:hover { background: var(--hover); color: var(--fg); }
  .enabled-count { font-size: 12px; color: var(--muted); white-space: nowrap; }
  .status { padding: 8px 24px 0; margin: 0; font-size: 12px; color: var(--muted); }
  .content { flex: 1; min-height: 0; overflow-y: auto; width: 720px; max-width: 100%; margin: 0 auto; padding: 16px 18px 24px; }
  .of-label { font-size: 12px; letter-spacing: .04em; color: var(--muted); margin: 0 0 8px; }
  .list { list-style: none; margin: 0; padding: 0; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
  .row { display: flex; gap: 10px; align-items: flex-start; padding: 14px 16px; border-bottom: 1px solid var(--border); }
  .row:last-child { border-bottom: none; }
  .row-main { flex: 1; min-width: 0; }
  .badge-line { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; margin-bottom: 4px; }
  .ext-name { color: var(--fg-bright); overflow-wrap: anywhere; }
  .empty-state { text-align: center; padding: 28px 12px; }
  .badge { font-size: 10px; font-weight: 700; letter-spacing: .05em; border-radius: 4px; padding: 2px 6px; background: var(--surface-soft); color: var(--muted); border: 1px solid var(--border-strong); }
  .badge.builtin { color: var(--link); border-color: var(--accent); background: color-mix(in srgb, var(--accent) 15%, transparent); }
  .badge.inline { color: var(--muted); }
  .path { margin: 0; font-size: 12.5px; font-family: Consolas, monospace; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { margin: 3px 0 0; font-size: 11.5px; color: var(--muted); }
  .switch { flex: none; width: 34px; height: 20px; border-radius: 10px; background: var(--border-strong); position: relative; padding: 0; margin-top: 2px; transition: background-color 120ms ease; }
  .switch.on { background: var(--accent); }
  .switch:disabled { opacity: .45; cursor: not-allowed; }
  /* Shared timing family (120ms ease): the knob slides on transform,
     not `left` — animating `left` re-lays-out every frame. Was 150ms + `left`. */
  .knob { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform 120ms ease; }
  .switch.on .knob { transform: translateX(14px); }
  .note { font-size: 12px; color: var(--muted); margin: 14px 2px 0; }
  .muted { color: var(--muted); font-size: 12px; }
  .error { color: var(--error); font-size: 12px; }
  .retry { color: var(--link); text-decoration: underline; }
</style>
