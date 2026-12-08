<script>
  // Each worker owns its open shells and their bounded output buffers.
  let { workspaceId = '', sessionId = '', onBack = () => {} } = $props();
  let sessions = $state([]);
  let loading = $state(true);
  let loadError = $state('');
  let selectedId = $state(null);
  let output = $state('');
  let status = $state('no session');
  let cwd = $state('');
  let readOnly = $state(false);
  let kind = $state('shell');
  let input = $state('');
  let inputError = $state('');
  let exitCode = $state(null);
  let starting = $state(false);
  let stopping = $state(false);
  let showJump = $state(false);
  let outEl = $state(null);
  let pollTimer = null;

  let base = $derived(`/api/workspaces/${encodeURIComponent(workspaceId)}${sessionId ? `/session-panes/${encodeURIComponent(sessionId)}` : ''}`);
  const running = $derived(['starting', 'running'].includes(status));

  async function listSessions() {
    loading = true; loadError = '';
    try {
      const res = await fetch(`${base}/terminal/sessions`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      sessions = Array.isArray(d) ? d : d.sessions || [];
      // Reconnect: reattach to the same id when it still exists.
      if (selectedId && !sessions.some((s) => s.id === selectedId)) selectedId = null;
      if (selectedId) await attach(selectedId);
    } catch (e) {
      loadError = 'Could not load terminals: ' + e.message;
      sessions = [];
    }
    loading = false;
  }
  async function attach(id) {
    const changing = selectedId !== id;
    const follow = changing || !showJump;
    selectedId = id;
    try {
      const res = await fetch(`${base}/terminal/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      if (selectedId !== id) return;
      output = d.output || '';
      exitCode = d.exitCode ?? null;
      status = d.status || 'running';
      cwd = d.cwd || '';
      readOnly = Boolean(d.readOnly || d.kind === 'native');
      kind = d.kind || 'shell';
      if (follow) scrollBottom();
    } catch (e) { if (selectedId === id) inputError = String(e.message || e); }
  }
  async function newShell() {
    starting = true; inputError = '';
    try {
      const res = await fetch(`${base}/terminal/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
      const d = await res.json();
      await listSessions();
      if (d.id) await attach(d.id);
    } catch (e) { inputError = `Could not start a shell: ${e.message || e}`; }
    starting = false;
  }
  async function stopOrKill() {
    if (!selectedId || stopping) return;
    stopping = true;
    try {
      const action = kind === 'native' ? 'stop' : 'kill';
      const res = await fetch(`${base}/terminal/${encodeURIComponent(selectedId)}/${action}`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await attach(selectedId);
    } catch (e) { inputError = String(e.message || e); }
    stopping = false;
  }
  async function submitInput() {
    if (!selectedId || readOnly || !running) return;
    const id = selectedId;
    const text = input;
    input = ''; inputError = '';
    try {
      const res = await fetch(`${base}/terminal/${encodeURIComponent(id)}/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text + '\n' }) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
      if (selectedId === id) await attach(id);
    } catch (e) {
      inputError = 'Could not send input: ' + e.message;
      if (!input && selectedId === id) input = text;
    }
  }
  function scrollBottom() {
    if (outEl) requestAnimationFrame(() => { outEl.scrollTop = outEl.scrollHeight; });
  }
  function onScroll() {
    if (!outEl) return;
    showJump = outEl.scrollHeight - outEl.scrollTop - outEl.clientHeight > 120;
  }

  $effect(() => {
    void base;
    if (workspaceId) listSessions();
    pollTimer = setInterval(() => { if (selectedId && running) attach(selectedId); }, 1000);
    return () => clearInterval(pollTimer);
  });
</script>

<div class="term-page">
  <header class="page-head">
    <button class="back" onclick={onBack} aria-label="Back">←</button>
    <span class="glyph" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.5 6l2.5 2-2.5 2M8.5 10.5H12"/></svg></span>
    <h1>Terminal</h1>
    {#if cwd}<span class="meta" title={cwd}><svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 2h4.5A1.5 1.5 0 0 1 14 6.5v6A1.5 1.5 0 0 1 12.5 14h-9A1.5 1.5 0 0 1 2 12.5v-8z"/></svg> {cwd}</span>{/if}
    {#if selectedId}<span class="meta mono" title={selectedId}># {selectedId}</span>{/if}
    <span class="badge {status}" role="status">{status}</span>
    <span class="actions">
      {#if sessions.length > 1}<button onclick={() => { selectedId = null; output = ''; status = 'no session'; }}>Sessions</button>{/if}
      {#if running}
        <button onclick={stopOrKill} disabled={stopping}>{kind === 'native' ? 'Stop' : 'Kill'}</button>
      {:else}
        <button onclick={newShell} disabled={starting}>{starting ? 'Starting…' : selectedId ? 'New shell' : 'Start shell'}</button>
      {/if}
    </span>
  </header>

  {#if loading}<p class="muted pad">Loading terminals…</p>
  {:else if loadError}
    <p class="error pad" role="alert">{loadError}</p>
    <p class="pad"><button class="retry" onclick={listSessions}>Retry</button></p>
  {:else if !selectedId}
    <div class="picker pad">
      {#if sessions.length === 0}
        <p>No terminal session yet.</p>
        <p class="muted">Start a line-input shell. Full-screen terminal apps are not supported.</p>
        <button class="primary" onclick={newShell} disabled={starting}>{starting ? 'Starting…' : 'Start shell'}</button>
      {:else}
        <p>Select a terminal session:</p>
        <ul>
          {#each sessions as s (s.id)}
            <li><button onclick={() => attach(s.id)}>{s.id} — {s.status || 'running'}{s.cwd ? ` · ${s.cwd}` : ''}</button></li>
          {/each}
        </ul>
      {/if}
    </div>
  {:else}
    <div class="output" bind:this={outEl} onscroll={onScroll} role="log" aria-label="Terminal output">{output || '(no output yet)'}{#if !running && exitCode !== null}{'\n[terminal exited with code ' + exitCode + ']'}{/if}</div>
    {#if showJump}<button class="jump" aria-label="Jump to bottom" onclick={scrollBottom}>↓</button>{/if}
    {#if readOnly}
      <p class="readonly pad">This native background terminal is read-only. Stop ends the process.</p>
    {:else}
      <div class="input-row">
        <span class="prompt" aria-hidden="true">$</span>
        <input bind:value={input} placeholder="Type a command or input…" aria-label="Terminal input" disabled={!running}
          onkeydown={(e) => e.key === 'Enter' && submitInput()} />
      </div>
    {/if}
  {/if}
  {#if inputError}<p class="error pad" role="alert">{inputError} <button onclick={() => (inputError = '')}>Dismiss</button></p>{/if}
</div>

<style>
  .term-page { flex: 1; display: flex; flex-direction: column; overflow: hidden; background: var(--bg); position: relative; /* anchors the absolute jump-to-bottom button */ }
  .page-head { min-height: 46px; display: flex; align-items: center; gap: 8px; padding: 0 16px; border-bottom: 1px solid var(--border); flex: none; }
  .page-head h1 { font-size: 15px; margin: 0; color: var(--fg-bright); }
  .glyph { color: var(--muted); font-size: 16px; display: flex; }
  .meta svg { vertical-align: -2px; margin-right: 2px; }
  .back { padding: 4px 8px; border-radius: 6px; }
  .back:hover { background: var(--hover); }
  .meta { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 260px; }
  .mono { font-family: Consolas, monospace; }
  .badge { font-size: 12px; padding: 3px 8px; border-radius: 10px; border: 1px solid var(--border-strong); color: var(--muted); }
  .badge.running, .badge.starting { color: var(--success); border-color: var(--success); }
  .badge.exited, .badge.ended, .badge.failed { color: var(--error); border-color: var(--error); }
  .actions { margin-left: auto; display: flex; gap: 6px; }
  .actions button, .primary, .retry { border: 1px solid var(--border-strong); border-radius: 6px; padding: 5px 10px; }
  .actions button:hover:not(:disabled), .primary:hover:not(:disabled), .retry:hover:not(:disabled) { background: var(--hover); }
  .actions button:disabled, .primary:disabled { opacity: .4; }
  .primary { background: var(--accent); color: #fff; border-color: var(--accent); }
  .pad { padding: 12px 16px; }
  .muted { color: var(--muted); font-size: 12px; }
  .error { color: var(--error); font-size: 12px; }
  .error button { color: var(--link); text-decoration: underline; }
  .picker ul { list-style: none; padding: 0; }
  .picker li button { display: block; width: 100%; text-align: left; padding: 8px; border-radius: 6px; }
  .picker li button:hover { background: var(--hover); }
  .output { flex: 1; overflow-y: auto; background: #0b0b0b; color: #d8d8d8; font-family: Consolas, 'JetBrains Mono', monospace; font-size: 12.5px; line-height: 1.36; padding: 10px 12px; white-space: pre; tab-size: 4; }
  .jump { position: absolute; right: 24px; bottom: 64px; width: 28px; height: 28px; border-radius: 50%; background: var(--surface-elevated); border: 1px solid var(--border-strong); box-shadow: 0 12px 32px rgba(0, 0, 0, .5); }
  .jump:hover { background: var(--hover); }
  .input-row { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-top: 1px solid var(--border); flex: none; }
  .prompt { color: var(--success); font-family: Consolas, monospace; font-size: 12.5px; }
  .input-row input { flex: 1; background: var(--surface); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 6px; padding: 7px 10px; font-family: Consolas, monospace; font-size: 12.5px; }
  .input-row input:focus { border-color: var(--focus); outline: none; }
  .readonly { color: var(--muted); font-size: 12px; border-top: 1px solid var(--border); margin: 0; }
</style>
