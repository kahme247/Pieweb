<script>
  import { api } from '../lib/api.js';
  import piIcon from '../pi-icon.svg?url&no-inline';
  // Pi panel — full content page. Scope is always explicit:
  // rows read the workspace or the shared Pi configuration, never a blend.
  // Server contract: GET /api/info returns { version, cwd,
  // agentDir, contextFiles, tools, skills, promptTemplates, mcpServers, providers,
  // packages, autoCompaction, autoRetry } — the four lists are the same data
  // the dedicated routes /api/skills, /api/prompt-templates, /api/mcp and
  // /api/packages return. POST /api/reload reloads Pi config.
  let { workspaceId = '', sessionId = '', onBack = () => {}, onNavigate = () => {}, onSessionSaved = () => {}, onOpenSession = () => {} } = $props();
  let info = $state(null);
  let loading = $state(true);
  let error = $state('');
  let reloading = $state(false);
  let reloadError = $state('');
  let confirmReload = $state(false);
  let showAbout = $state(false);
  let aboutDialog = $state(null);
  let aboutTrigger = null; // focus returns here on close (Escape/backdrop/Close alike)
  $effect(() => { if (aboutDialog && !aboutDialog.open) aboutDialog.showModal(); });
  let showTools = $state(false);
  let showProviders = $state(false);
  let providers = $state(null);
  let providersLoading = $state(false);
  let providersError = $state('');
  let showSkills = $state(false);
  let showTemplates = $state(false);
  let showMcp = $state(false);
  let importPath = $state('');
  let importing = $state(false);
  let importMsg = $state('');
  let cloneMsg = $state('');
  let cloning = $state(false);
  let clonedId = $state('');
  let importedId = $state('');

  let base = $derived(`/api/workspaces/${encodeURIComponent(workspaceId)}${sessionId ? `/session-panes/${encodeURIComponent(sessionId)}` : ''}`);
  const count = (v) => (Array.isArray(v) ? v.length : typeof v === 'number' ? v : 0);
  // MCP row meta as one string: Svelte trims whitespace around {#if} blocks,
  // which collapsed the " · " separators when they were inline in the markup.
  const mcpMeta = (s) => [s.scope || '', s.transport || '', s.toolCount ? `${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}` : '', s.exposure || ''].filter(Boolean).join(' · ');

  async function load() {
    loading = true; error = '';
    try {
      const res = await fetch(`${base}/info`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      info = await res.json();
    } catch (e) {
      error = `Could not load Pi details: ${e.message || e}`;
      info = null;
    }
    loading = false;
  }
  $effect(() => { if (workspaceId) load(); });

  async function reload() {
    reloading = true; reloadError = ''; confirmReload = false;
    try {
      const res = await fetch(`${base}/reload`, { method: 'POST' });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
      await load();
    } catch (e) { reloadError = String(e.message || e); }
    reloading = false;
  }
  async function toggleProviders() {
    showProviders = !showProviders;
    if (!showProviders || providers) return;
    providersLoading = true; providersError = '';
    try {
      const res = await fetch(`${base}/providers`);
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
      const d = await res.json();
      providers = d.providers || [];
      if (d.error && providers.length === 0) providersError = d.error;
    } catch (e) { providersError = String(e.message || e); providers = []; }
    providersLoading = false;
  }
  async function cloneSession() {
    if (cloning) return;
    cloning = true; cloneMsg = ''; clonedId = '';
    try {
      const result = await api(`${base}/sessions/clone`, { method: 'POST' });
      clonedId = result.sessionId;
      cloneMsg = 'Session cloned.';
      onSessionSaved();
    } catch (e) { cloneMsg = 'Could not clone session: ' + e.message; }
    finally { cloning = false; }
  }
  async function doImport() {
    if (!importPath.trim() || importing) return;
    importing = true; importMsg = ''; importedId = '';
    try {
      const result = await api(`${base}/sessions/import`, { method: 'POST', body: { path: importPath.trim() } });
      importedId = result.sessionId;
      importMsg = 'Session imported.';
      onSessionSaved();
    } catch (e) { importMsg = `Could not import session: ${e.message || e}`; }
    importing = false;
  }

  let status = $derived(loading ? 'loading' : info ? 'connected' : 'disconnected');
  let tools = $derived(info?.activeTools || info?.tools || []);
  let skills = $derived(info?.skills || []);
  let templates = $derived(info?.promptTemplates || []);
  let contextFiles = $derived(info?.contextFiles || []);
  let mcpServers = $derived(info?.mcpServers || []);
  // Attention only on a known-bad state: 'unknown' means the SDK exposes no
  // live connection status, not a failing server — and 'connecting'
  // is the bounded session-creation window, not a
  // failure either.
  let mcpAttention = $derived(mcpServers.some((s) => ['failed', 'error', 'needs-auth', 'disconnected'].includes(s.status)));
</script>

<div class="pi-page">
  <header class="page-head">
    <button class="back" onclick={onBack} aria-label="Back">←</button>
    <span class="glyph"><svg width="17" height="17" viewBox="0 0 48 48" aria-hidden="true"><use href={piIcon + '#pi'} width="48" height="48" /></svg></span>
    <h1>Pi</h1>
    {#if info?.piSdk}<span class="version">v{info.piSdk}</span>{/if}
    <span class="badge {status}" role="status">
      {#if status === 'loading'}Loading Pi details…
      {:else if status === 'connected'}● Connected to Pi
      {:else}● Disconnected{/if}
    </span>
  </header>

  {#if error}
    <p class="error" role="alert">{error} <button onclick={load}>Retry</button></p>
  {/if}

  <div class="body">
    <section aria-labelledby="res-h">
      <h2 id="res-h">Resources</h2>
      <div class="card">
        <button class="row" onclick={() => onNavigate('packages')}><span>Packages</span><span class="right">{count(info?.packages)} <svg class="disclosure-chevron chevron-right" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
        <button class="row" onclick={() => onNavigate('extensions')}><span>Extensions</span><svg class="disclosure-chevron chevron-right" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></button>
        <button class="row" onclick={toggleProviders} aria-expanded={showProviders}><span>Providers &amp; Models</span><span class="right">{count(info?.providers)} · {count(info?.models)} <svg class="disclosure-chevron" class:chevron-right={!showProviders} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
        {#if showProviders}
          <div class="expand">
            {#if providersLoading}<p class="muted">Loading providers…</p>
            {:else if providersError}<p class="muted">{providersError}</p>
            {:else if providers && providers.length === 0}<p class="muted">No providers reported by the model runtime.</p>
            {:else if providers}{#each providers as p (p.id)}
              <p class="sub">
                <strong>{p.id}</strong>
                <span class="muted"> · {p.modelCount} model{p.modelCount === 1 ? '' : 's'} · {p.hasConfiguredAuth ? 'auth configured' : 'no auth configured'}</span>
              </p>
            {/each}
            <p class="muted">Provider login happens in Pi itself (/login): log a provider in there, then use “Reload Pi config” below to pick it up — no API keys are entered or shown here.</p>{/if}
          </div>
        {/if}
        <button class="row" onclick={() => (showMcp = !showMcp)} aria-expanded={showMcp}><span>MCP Servers</span><span class="right">{count(mcpServers)}{#if mcpAttention} <span class="warn" aria-label="A server needs attention">⚠</span>{/if} <svg class="disclosure-chevron" class:chevron-right={!showMcp} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
        {#if showMcp}
          <div class="expand">
            {#if mcpServers.length === 0}<p class="muted">No MCP servers configured (mcp.json)</p>
            {:else}{#each mcpServers as s (s.name)}
              <p class="sub">
                <strong>{s.name}</strong>
                <span class="pill {s.status === 'connected' ? 'ok' : s.status === 'connecting' ? 'connecting' : 'unknown'}">{s.status}</span>
                <span class="muted">{mcpMeta(s) ? ` · ${mcpMeta(s)}` : ''}</span>
                {#if s.description}<br /><span class="muted">{s.description}</span>{/if}
              </p>
            {/each}
            <p class="muted">MCP tools use the default codemode exposure: the model does not see them directly — they are reachable via codemode / tool search.</p>{/if}
          </div>
        {/if}
        <button class="row" onclick={() => (showTools = !showTools)} aria-expanded={showTools}><span>Active Tools</span><span class="right">{count(tools)} <svg class="disclosure-chevron" class:chevron-right={!showTools} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
        {#if showTools}
          <div class="expand">
            {#if tools.length === 0}<p class="muted">No active tools</p>
            {:else}<p class="chips">{#each tools as t (typeof t === 'string' ? t : t.name)}<span class="chip">{typeof t === 'string' ? t : t.name}</span>{/each}</p>{/if}
          </div>
        {/if}
        <button class="row" onclick={() => (showSkills = !showSkills)} aria-expanded={showSkills}><span>Skills</span><span class="right">{count(skills)} <svg class="disclosure-chevron" class:chevron-right={!showSkills} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
        {#if showSkills}
          <div class="expand">
            {#if skills.length === 0}<p class="muted">No skills loaded</p>
            {:else}{#each skills as s (typeof s === 'string' ? s : s.name)}<p class="sub"><strong>{typeof s === 'string' ? s : s.name}</strong>{#if typeof s !== 'string' && s.description} — {s.description}{/if}</p>{/each}{/if}
          </div>
        {/if}
        <button class="row" onclick={() => (showTemplates = !showTemplates)} aria-expanded={showTemplates}><span>Prompt Templates</span><span class="right">{count(templates)} <svg class="disclosure-chevron" class:chevron-right={!showTemplates} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
        {#if showTemplates}
          <div class="expand">
            {#if templates.length === 0}<p class="muted">No prompt templates</p>
            {:else}{#each templates as t (typeof t === 'string' ? t : t.name)}<p class="sub"><code>/{typeof t === 'string' ? t : t.name}</code>{#if typeof t !== 'string' && t.description} — {t.description}{/if}</p>{/each}{/if}
          </div>
        {/if}
      </div>
    </section>

    <section aria-labelledby="files-h">
      <h2 id="files-h">Instructions &amp; Files</h2>
      <div class="card">
        {#if contextFiles.length === 0}
          <p class="row muted">No context files loaded (AGENTS.md / CLAUDE.md)</p>
        {:else}
          {#each contextFiles as f (typeof f === 'string' ? f : f.path)}
            <div class="row path-row">
              <span>{typeof f === 'string' ? f.split(/[/\\]/).pop() : f.basename || f.path}</span>
              <p class="path" title={typeof f === 'string' ? f : f.path}>{typeof f === 'string' ? f : f.path}</p>
            </div>
          {/each}
        {/if}
        <div class="row path-row"><span>Workspace</span><p class="path" title={info?.cwd || ''}>{info?.cwd || '—'}</p></div>
        <div class="row path-row"><span>Agent Dir</span><p class="path" title={info?.agentDir || ''}>{info?.agentDir || '—'}</p></div>
        <button class="row" onclick={() => onNavigate('settings')}><span>Files &amp; Storage Manager</span><span class="right"><svg class="disclosure-chevron chevron-right" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
      </div>
    </section>

    <section aria-labelledby="sess-h">
      <h2 id="sess-h">Sessions &amp; Actions</h2>
      <div class="card">
        <div class="row">
          <span>Reload Pi config</span>
          {#if confirmReload}
            <span class="confirm">Restart Pi and cancel running work?
              <button class="danger" onclick={reload} disabled={reloading}>Reload</button>
              <button onclick={() => (confirmReload = false)}>Cancel</button>
            </span>
          {:else}
            <button onclick={() => (confirmReload = true)} disabled={reloading}>{reloading ? 'Reloading Pi config…' : 'Reload'}</button>
          {/if}
        </div>
        {#if reloadError}<p class="error" role="alert">{reloadError}</p>{/if}
        <button class="row" onclick={() => onNavigate('terminal')}><span>Terminal</span><svg class="disclosure-chevron chevron-right" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></button>
        <div class="row"><span>Clone current session</span><button onclick={cloneSession} disabled={cloning}>{cloning ? 'Cloning…' : 'Clone'}</button></div>
        {#if cloneMsg}<p class="muted pad" role="status">{cloneMsg} {#if clonedId}<button class="open-saved" onclick={() => onOpenSession(clonedId)}>Open clone</button>{/if}</p>{/if}
        <div class="row import">
          <span>Import session (.jsonl)</span>
          <span class="import-row">
            <input bind:value={importPath} placeholder="Path to session.jsonl" aria-label="Path to session.jsonl" disabled={importing} />
            <button onclick={doImport} disabled={!importPath.trim() || importing}>{importing ? 'Importing…' : 'Import'}</button>
          </span>
        </div>
        {#if importMsg}<p class="muted pad" role="status">{importMsg} {#if importedId}<button class="open-saved" onclick={() => onOpenSession(importedId)}>Open imported session</button>{/if}</p>{/if}
        <button class="row" onclick={() => onNavigate('settings')}><span>Settings</span><span class="right"><svg class="disclosure-chevron chevron-right" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
      </div>
    </section>

    <section aria-labelledby="about-h">
      <h2 id="about-h">About pieweb</h2>
      <div class="card">
        <button class="row" onclick={(e) => { aboutTrigger = e.currentTarget; showAbout = true; }}><span>About pieweb {info?.version ? `v${info.version}` : ''}</span><span class="right"><svg class="disclosure-chevron chevron-right" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg></span></button>
        {#if info}<p class="muted pad">Auto-compaction: {info.autoCompaction ? 'on' : 'off'} · Auto-retry: {info.autoRetry ? 'on' : 'off'}</p>{/if}
      </div>
    </section>
  </div>
</div>

{#if showAbout}
  <dialog class="modal" bind:this={aboutDialog} aria-label="About pieweb" onclose={() => { showAbout = false; aboutTrigger?.focus(); }}
    oncancel={(e) => { e.preventDefault(); aboutDialog.close(); }}
    onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); aboutDialog.close(); } }}
    onpointerdown={(e) => { if (e.target === e.currentTarget) aboutDialog.close(); }}>
    <div class="modal-content">
      <h2>About pieweb</h2>
      <p>pieweb {info?.version ? `v${info.version}` : 'v0.1.0'}</p>
      <p class="muted">A browser workspace for the Pi coding agent.</p>
      <button onclick={() => aboutDialog.close()}>Close</button>
    </div>
  </dialog>
{/if}

<style>
  .pi-page { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--bg); }
  .page-head { min-height: 46px; display: flex; align-items: center; gap: 8px; padding: 0 16px; border-bottom: 1px solid var(--border); flex: none; }
  .page-head h1 { font-size: 15px; margin: 0; color: var(--fg-bright); }
  .glyph { color: var(--fg-bright); display: flex; }
  .version { color: var(--muted); font-size: 12px; }
  .back { padding: 4px 8px; border-radius: 6px; }
  .back:hover { background: var(--hover); }
  .badge { margin-left: auto; font-size: 12px; padding: 3px 8px; border-radius: 10px; border: 1px solid var(--border-strong); }
  .badge.connected { color: var(--success); border-color: var(--success); }
  .badge.disconnected { color: var(--error); border-color: var(--error); }
  .badge.loading { color: var(--muted); }
  .body { flex: 1; min-height: 0; overflow-y: auto; max-width: 720px; width: 100%; margin: 0 auto; padding: 20px 24px; display: flex; flex-direction: column; gap: 20px; }
  section h2 { font-size: 11px; text-transform: uppercase; color: var(--muted); letter-spacing: .04em; margin: 0 0 6px; }
  .card { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); overflow: hidden; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; width: 100%; text-align: left; padding: 8px 14px; border-bottom: 1px solid var(--border); min-height: 39px; }
  .row:last-child { border-bottom: none; }
  button.row:hover { background: var(--hover); }
  .right { color: var(--muted); flex: none; display: inline-flex; align-items: center; gap: 4px; }
  .path-row > span { flex: none; }
  .warn { color: var(--warning); }
  .muted { color: var(--muted); font-size: 12px; }
  .pad { padding: 6px 14px 10px; margin: 0; }
  .open-saved { color: var(--link); text-decoration: underline; }
  .path { font-family: Consolas, monospace; font-size: 11px; color: var(--dim); min-width: 0; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .expand { padding: 8px 14px; border-bottom: 1px solid var(--border); max-height: 280px; overflow-y: auto; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; }
  .chip { background: var(--surface-soft); border: 1px solid var(--border-strong); border-radius: 4px; padding: 2px 8px; font-size: 12px; }
  .sub { margin: 4px 0; font-size: 12px; }
  .sub code { font-family: Consolas, monospace; }
  .pill { font-size: 11px; border: 1px solid var(--border-strong); border-radius: 10px; padding: 1px 7px; margin-left: 4px; }
  .pill.ok { color: var(--success); border-color: var(--success); }
  .pill.unknown { color: var(--muted); }
  .pill.connecting { color: var(--muted); }
  .error { color: var(--error); font-size: 12px; padding: 8px 24px; margin: 0; }
  .error button { color: var(--link); text-decoration: underline; }
  .confirm { display: flex; gap: 6px; align-items: center; font-size: 12px; }
  .confirm button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 3px 8px; }
  .danger { color: var(--error); border-color: var(--error) !important; }
  .import { flex-wrap: wrap; }
  .import-row { display: flex; gap: 6px; }
  .import-row input { background: var(--surface-soft); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 6px; padding: 4px 6px; width: 220px; }
  .import-row button, .row button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 3px 10px; }
  .import-row button:hover:not(:disabled), .row button:hover:not(:disabled) { background: var(--hover); }
  .confirm button:hover:not(:disabled) { background: var(--hover); }
  .modal { color: var(--fg); background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 11px; padding: 0; min-width: 280px; animation: motion-fade-in 120ms ease; }
  .modal::backdrop { background: rgba(0, 0, 0, .5); }
  .modal-content { padding: 20px; }
  .modal h2 { margin: 0 0 8px; font-size: 15px; }
  .modal button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px 12px; margin-top: 8px; }
  .modal button:hover { background: var(--hover); }
</style>
