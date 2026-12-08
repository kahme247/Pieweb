<script>
  import { tick } from 'svelte';
  import { api } from '../lib/api.js';
  import { filterPackages } from '../lib/packages.js';
  // Packages page: Installed / Discover tabs, add banner, filter pills,
  // installed rows with expand + remove, Discover search/sort/Get.
  // Server contract: GET /api/packages returns { packages: [...] }
  // with { name, version, description, scope, category, capabilities, installed,
  // filtered }; GET /api/packages/:name returns one package; POST /api/packages
  // { source, scope } installs and persists; POST /api/packages/install { name };
  // Discover uses the worker’s npm registry search route.
  let { workspaceId = '', sessionId = '', onBack = () => {} } = $props();
  let tab = $state('installed');
  let installed = $state([]);
  let loading = $state(true);
  let loadError = $state('');
  let source = $state('');
  let scope = $state('Global (user)');
  let installing = $state(false);
  let installMsg = $state('');
  let filter = $state('');
  let category = $state('All');
  let expanded = $state(null);
  let confirmRemove = $state(null);
  let updatingAll = $state(false);
  // Add banner is hidden until "+ Add" opens it (no banner on load).
  let showAdd = $state(false);
  let menuOpen = $state(false);
  let menuBtn = $state(null);
  function closeMenu(restoreFocus = false) {
    menuOpen = false;
    if (restoreFocus) menuBtn?.focus?.();
  }
  // Package-actions menu (shared keyboard rules): focus the first item on
  // open, arrows cycle, Home/End jump, Escape closes + restores focus.
  // A click into another pane closes it (deck broadcasts pieweb-pane-blur).
  function onMenuKeydown(e) {
    const items = [...e.currentTarget.querySelectorAll('[role="menuitem"]:not(:disabled)')];
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); }
  }
  $effect(() => {
    if (menuOpen) {
      requestAnimationFrame(() => {
        const menu = document.querySelector('.pkg-page .menu');
        (menu?.querySelector('[role="menuitem"]:not(:disabled)') || menu)?.focus();
      });
    }
  });
  $effect(() => {
    const onPaneBlur = () => { menuOpen = false; };
    window.addEventListener('pieweb-pane-blur', onPaneBlur);
    return () => window.removeEventListener('pieweb-pane-blur', onPaneBlur);
  });

  let discoverQuery = $state('');
  let discoverSort = $state('popular');
  let discoverResults = $state([]);
  let discoverTotal = $state(0);
  let discoverLoading = $state(false);
  let discoverError = $state('');
  let discoverHasMore = $state(false);
  let discoverPage = $state(1);
  let discoverSearch = $state(null);
  let getting = $state(null);
  let detail = $state(null);


  let base = $derived(`/api/workspaces/${encodeURIComponent(workspaceId)}${sessionId ? `/session-panes/${encodeURIComponent(sessionId)}` : ''}`);
  const initials = (name) => (name || '?').replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  const scopeLabel = (p) => (p.scope === 'project' || p.scope === 'Project' ? 'Project' : 'User');
  // Surface the server's own error text (e.g. the honest 501 reason) instead
  // of a bare HTTP status.
  async function errorText(res, fallback) {
    try { const d = await res.json(); if (d && d.error) return d.error; } catch { /* not JSON */ }
    return fallback;
  }

  async function toggleAdd() {
    showAdd = !showAdd;
    if (showAdd) {
      await tick();
      document.getElementById('pkg-source')?.focus();
    }
  }
  async function updateAllFromMenu() {
    closeMenu(true);
    await updateAll();
  }

  async function loadInstalled() {
    loading = true; loadError = '';
    try {
      const res = await fetch(`${base}/packages`);
      if (!res.ok) throw new Error(await errorText(res, `HTTP ${res.status}`));
      const d = await res.json();
      installed = Array.isArray(d) ? d : d.packages || [];
    } catch (e) {
      loadError = `Could not load packages: ${e.message || e}`;
      installed = [];
    }
    loading = false;
  }
  $effect(() => { if (workspaceId) loadInstalled(); });

  let filtered = $derived(filterPackages(installed, filter, category));

  async function installPackage(packageSource, installScope) {
    const d = await api(`${base}/packages/install`, { method: 'POST', body: { source: packageSource, scope: installScope } });
    installed = d.packages;
    loadError = '';
    installMsg = d.reloadWarning
      ? 'Package installed. Reload Pi config to use it: ' + d.reloadWarning
      : 'Package installed.';
  }

  async function install() {
    if (!source.trim() || installing || getting) return;
    installing = true; installMsg = '';
    try {
      await installPackage(source.trim(), scope.startsWith('Project') ? 'project' : 'user');
      source = '';
      showAdd = false;
    } catch (e) { installMsg = 'Could not install package: ' + e.message; }
    finally { installing = false; }
  }
  async function toggleEnabled(p) {
    try {
      const result = await api(`${base}/packages/${encodeURIComponent(p.source || p.name)}`, { method: 'PATCH', body: { enabled: !p.enabled, scope: p.scope } });
      p.enabled = result.enabled;
      installMsg = result.note || 'Package settings saved. Reload Pi config to apply the change.';
    } catch (e) { installMsg = 'Could not change ' + p.name + ': ' + e.message; }
  }
  async function removePkg(p) {
    try {
      const res = await fetch(`${base}/packages/${encodeURIComponent(p.name)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      confirmRemove = null; expanded = null;
      await loadInstalled();
    } catch (e) { installMsg = `Could not remove package: ${e.message || e}`; }
  }
  async function updateAll() {
    updatingAll = true;
    try { await fetch(`${base}/packages/update-all`, { method: 'POST' }); await loadInstalled(); } catch { /* tolerate */ }
    updatingAll = false;
  }
  function openDiscover() {
    tab = 'discover';
    if (!discoverSearch) searchDiscover();
  }

  async function searchDiscover(page = 1, search = { q: discoverQuery.trim(), sort: discoverSort }) {
    if (discoverLoading) return;
    discoverSearch = search;
    discoverLoading = true; discoverError = '';
    if (page === 1) {
      discoverHasMore = false;
      discoverResults = [];
      detail = null;
    }
    try {
      const params = new URLSearchParams({ ...search, page });
      const res = await fetch(`${base}/packages/discover?${params}`);
      if (!res.ok) throw new Error(await errorText(res, `HTTP ${res.status}`));
      const d = await res.json();
      discoverResults = [...new Map([...discoverResults, ...d.results].map((p) => [p.name, p])).values()];
      discoverTotal = d.total;
      discoverHasMore = d.hasMore === true;
      discoverPage = page;
    } catch (e) {
      discoverError = 'Could not load Discover results: ' + e.message;
    } finally {
      discoverLoading = false;
    }
  }
  async function getPkg(p) {
    if (getting || installing) return;
    getting = p.name; installMsg = '';
    try { await installPackage('npm:' + p.name, 'user'); }
    catch (e) { installMsg = 'Could not install ' + p.name + ': ' + e.message; }
    finally { getting = null; }
  }
  const dateLabel = (date) => new Date(date).toLocaleDateString();
  let installedSources = $derived(new Set(installed.flatMap((p) => [p.source, 'npm:' + p.name])));
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape' && menuOpen) { e.preventDefault(); closeMenu(true); } }} />

<div class="pkg-page">
  <div class="topbar">
    <button class="back" onclick={onBack} aria-label="Back">←</button>
    <h1>Pi Packages</h1>
    <button class="add" aria-expanded={showAdd} onclick={toggleAdd}>+ Add</button>
    <div class="menu-wrap">
      <button class="menu-btn" aria-label="Package actions" aria-haspopup="menu" aria-expanded={menuOpen} bind:this={menuBtn} onclick={() => (menuOpen = !menuOpen)}>⋯</button>
      {#if menuOpen}
        <div class="menu" role="menu" tabindex="-1" onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); closeMenu(true); } else onMenuKeydown(e); }}>
          <button role="menuitem" disabled={installed.length === 0 || updatingAll} onclick={updateAllFromMenu}>{updatingAll ? 'Updating…' : 'Update all'}</button>
        </div>
        <button class="menu-scrim" aria-label="Close menu" onclick={() => closeMenu()}></button>
      {/if}
    </div>
  </div>

  {#if showAdd}
    <div class="add-banner">
      <input id="pkg-source" bind:value={source} placeholder="npm:@scope/pkg, git:github.com/user/repo, or local path…" aria-label="Package source" disabled={installing} onkeydown={(e) => e.key === 'Enter' && install()} />
      <select bind:value={scope} aria-label="Install scope">
        <option>Global (user)</option><option>Project</option>
      </select>
      <button onclick={install} disabled={!source.trim() || installing || !!getting}>{installing ? 'Installing…' : 'Install'}</button>
    </div>
  {/if}
  {#if installMsg}<p class="status" role="status">{installMsg}</p>{/if}

  <div class="content" class:discover={tab === 'discover'}>
    <div class="tabs" role="tablist" aria-label="Packages">
      <button role="tab" aria-selected={tab === 'installed'} class:active={tab === 'installed'} onclick={() => (tab = 'installed')}>Installed · {installed.length}</button>
      <button role="tab" aria-selected={tab === 'discover'} class:active={tab === 'discover'} onclick={openDiscover}>Discover</button>
    </div>

    {#if tab === 'installed'}
      <div class="filter-col">
        <span class="search-wrap"><span class="search-ico" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5" /><line x1="10.6" y1="10.6" x2="14" y2="14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg></span><input bind:value={filter} placeholder="Filter installed packages…" aria-label="Filter installed packages" /></span>
        <div class="pills" role="group" aria-label="Category">
          {#each ['All', 'Extensions', 'Skills', 'Prompts'] as c (c)}
            <button class:active={category === c} aria-pressed={category === c} onclick={() => (category = c)}>{c}</button>
          {/each}
        </div>
      </div>
      {#if loading}<p class="muted">Loading packages…</p>
      {:else if loadError}<p class="error" role="alert">{loadError} <button onclick={loadInstalled}>Retry</button></p>
      {:else if installed.length === 0 && !filter.trim() && category === 'All'}
        <div class="empty"><p>No packages installed yet</p><p class="muted">Install a package from Discover or add a local folder.</p><button onclick={openDiscover}>Browse Discover</button></div>
      {:else if filtered.length === 0}<div class="empty"><p class="muted">No installed packages match your filter.</p></div>
      {:else}
        <ul class="list">
          {#each filtered as p (p.name)}
            <li>
              <div class="pkg-row">
                <span class="avatar" aria-hidden="true">{initials(p.name)}</span>
                <div class="pkg-main">
                  <p class="pkg-name" title={p.name}>{p.name} <span class="ver">{p.version || ''}</span></p>
                  <p class="desc">{p.description || ''}</p>
                  <p class="caps">
                    {#if p.capabilities?.extensions}<span>🔧 {p.capabilities.extensions}</span>{/if}
                    {#if p.capabilities?.skills}<span>✦ {p.capabilities.skills}</span>{/if}
                    {#if p.capabilities?.prompts}<span>⌘ {p.capabilities.prompts}</span>{/if}
                    <span class="scope">{scopeLabel(p)}</span>
                  </p>
                </div>
                {#if p.enabled !== undefined}
                  <button class="switch" class:on={p.enabled} role="switch" aria-checked={p.enabled} aria-label="{p.enabled ? 'Disable' : 'Enable'} {p.name}" onclick={() => toggleEnabled(p)}><span class="knob"></span></button>
                {/if}
                <button class="row-btn" aria-label="Package actions for {p.name}" aria-expanded={expanded === p.name} onclick={() => (expanded = expanded === p.name ? null : p.name)}>⋯</button>
              </div>
              {#if expanded === p.name}
                <div class="detail">
                  <p class="desc">{p.description || 'No description.'}</p>
                  <p class="muted mono">Scope: {scopeLabel(p)} · Category: {p.category || '—'}</p>
                  {#if confirmRemove === p.name}
                    <p>Remove {p.name}? <button class="danger" onclick={() => removePkg(p)}>Remove package</button> <button onclick={() => (confirmRemove = null)}>Cancel</button></p>
                  {:else}
                    <button class="danger" onclick={() => (confirmRemove = p.name)}>Remove package</button>
                  {/if}
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      <form class="filter-row" onsubmit={(e) => { e.preventDefault(); searchDiscover(); }}>
        <span class="search-wrap">
          <span class="search-ico" aria-hidden="true"><svg width="13" height="13" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5" /><path d="m10.6 10.6 3.4 3.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg></span>
          <input type="search" bind:value={discoverQuery} placeholder="Search npm for Pi packages…" aria-label="Search npm for Pi packages" />
        </span>
        <select bind:value={discoverSort} aria-label="Sort Discover results">
          <option value="popular">Popular</option><option value="match">Best match</option><option value="recent">Recent</option>
        </select>
        <button type="submit" disabled={discoverLoading}>{discoverLoading ? 'Searching…' : 'Search'}</button>
      </form>
      <div class="registry-results">
        {#if discoverError}<p class="error" role="alert">{discoverError} <button onclick={() => searchDiscover(1, discoverSearch)}>Retry</button></p>{/if}
        {#if discoverResults.length > 0}<p class="muted">Registry results{discoverTotal === null ? '' : ' · ' + discoverTotal.toLocaleString() + ' packages'}</p>{/if}
        {#if discoverLoading && discoverResults.length === 0}<p class="muted" role="status">Loading registry results…</p>
        {:else if !discoverLoading && discoverResults.length === 0 && !discoverError}<p class="muted">No packages found.</p>{/if}
        <ul class="list">
          {#each discoverResults as p (p.name)}
            <li>
              <div class="pkg-row registry-row">
                <span class="avatar" aria-hidden="true">{initials(p.name)}</span>
                <div class="pkg-main">
                  <p class="pkg-name" title={p.name}>{p.name} <span class="ver">{p.version || ''}</span></p>
                  <p class="desc">{p.description || ''}</p>
                  <p class="meta">{[p.publisher, p.downloads == null ? '' : p.downloads.toLocaleString() + '/mo', p.updated && 'updated ' + dateLabel(p.updated)].filter(Boolean).join(' · ')}</p>
                </div>
                <div class="registry-actions">
                  <button class="details-btn" aria-expanded={detail === p.name} onclick={() => (detail = detail === p.name ? null : p.name)}>Details</button>
                  {#if installedSources.has('npm:' + p.name)}<span class="installed-label">Installed</span>
                  {:else}<button class="get" onclick={() => getPkg(p)} disabled={!!getting || installing || loading}>{getting === p.name ? 'Installing…' : 'Get'}</button>{/if}
                </div>
              </div>
              {#if detail === p.name}
                <div class="detail"><p>{p.description || 'No description.'}</p><a href={'https://www.npmjs.com/package/' + p.name.split('/').map(encodeURIComponent).join('/')} target="_blank" rel="noopener noreferrer">View on npm</a></div>
              {/if}
            </li>
          {/each}
        </ul>
        {#if discoverHasMore}<button class="load-more" disabled={discoverLoading} onclick={() => searchDiscover(discoverPage + 1, discoverSearch)}>Load more</button>{/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .pkg-page { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--bg); }
  .topbar { min-height: 40px; display: flex; align-items: center; gap: 8px; padding: 0 16px; flex: none; }
  .topbar h1 { font-size: 15px; margin: 0; flex: 1; color: var(--fg-bright); }
  .back { padding: 4px 8px; border-radius: 6px; }
  .back:hover { background: var(--hover); }
  .add { padding: 5px 10px; border-radius: 6px; color: var(--fg-bright); }
  .add:hover { background: var(--hover); }
  .menu-wrap { position: relative; flex: none; }
  .menu-btn { padding: 5px 10px; border-radius: 6px; color: var(--fg-bright); }
  .menu-btn:hover { background: var(--hover); }
  .menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; min-width: 160px; background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 8px; padding: 4px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); }
  .menu button { display: block; width: 100%; text-align: left; padding: 6px 10px; border-radius: 6px; color: var(--fg); }
  .menu button:hover:not(:disabled) { background: var(--hover); }
  .menu button:disabled { opacity: .4; }
  .menu-scrim { position: fixed; inset: 0; z-index: 9; background: transparent; border: 0; padding: 0; cursor: default; }
  .add-banner { display: flex; gap: 8px; padding: 10px 16px; background: var(--surface-soft); border-bottom: 1px solid var(--border); flex: none; }
  .add-banner input { flex: 1; min-width: 0; background: var(--surface); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px 8px; }
  .add-banner select { background: var(--surface); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px; }
  .add-banner button { background: var(--accent); color: #fff; border-radius: 6px; padding: 6px 12px; }
  .add-banner button:disabled { opacity: .4; }
  .status { padding: 6px 24px 0; margin: 0; font-size: 12px; color: var(--muted); }
  .content { flex: 1; min-height: 0; overflow-y: auto; width: 732px; max-width: 100%; margin: 0 auto; padding: 12px 18px 24px; }
  .tabs { display: flex; width: 696px; max-width: 100%; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; margin-bottom: 12px; }
  .tabs button { flex: 1; padding: 8px; }
  .tabs button:hover:not(.active) { background: var(--hover); }
  .tabs button.active { background: var(--hover); color: var(--fg-bright); }
  .content.discover { display: flex; flex-direction: column; overflow: hidden; }
  .discover .tabs, .discover .filter-row { flex: none; }
  .registry-results { flex: 1; min-height: 0; overflow-y: auto; }
  .registry-results .load-more { margin: 12px 4px; }
  .filter-row { display: flex; gap: 6px; margin-bottom: 8px; }
  .filter-row .search-wrap { flex: 1; min-width: 0; }
  .registry-row { align-items: center; }
  .registry-row .avatar { border-radius: 8px; }
  .registry-actions { display: flex; flex: none; align-items: center; gap: 8px; }
  .registry-results .detail a { color: var(--link); }
  @media (max-width: 480px) {
    .registry-row { flex-wrap: wrap; }
    .registry-row .pkg-main { flex-basis: calc(100% - 40px); }
    .registry-actions { margin-left: 40px; }
    .add-banner { flex-wrap: wrap; }
  }
  .filter-col { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
  .search-wrap { position: relative; display: block; }
  .search-wrap input { width: 100%; background: var(--surface); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px 8px 6px 28px; box-sizing: border-box; }
  .search-ico { position: absolute; left: 9px; top: 50%; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
  .filter-row select { background: var(--surface); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px; }
  .filter-row > button { background: var(--accent); color: #fff; border-radius: 6px; padding: 6px 12px; }
  .pills { display: flex; gap: 6px; }
  .pills button { border: 1px solid var(--border-strong); border-radius: 12px; padding: 4px 10px; }
  .pills button:hover:not(.active) { background: var(--hover); }
  .pills button.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  .list { list-style: none; margin: 0; padding: 0; }
  .list li { border-bottom: 1px solid var(--border); }
  .pkg-row { display: flex; gap: 10px; align-items: flex-start; padding: 10px 8px; }
  .avatar { width: 30px; height: 30px; flex: none; border-radius: 50%; background: var(--surface-soft); border: 1px solid var(--border-strong); display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 600; }
  .pkg-main { flex: 1; min-width: 0; }
  .pkg-name { margin: 0; font-size: 13px; color: var(--fg-bright); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ver { font-size: 11px; color: var(--muted); }
  .desc { margin: 2px 0; font-size: 12px; color: var(--muted); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .caps, .meta { margin: 2px 0 0; font-size: 11px; color: var(--warning); display: flex; gap: 10px; flex-wrap: wrap; }
  .meta { color: var(--muted); }
  .scope { color: var(--muted); border: 1px solid var(--border-strong); border-radius: 4px; padding: 0 6px; }
  .row-btn { padding: 4px 8px; border-radius: 6px; }
  .row-btn:hover { background: var(--hover); }
  .get { background: var(--accent); color: #fff; border-radius: 6px; padding: 5px 12px; flex: none; }
  .get:disabled { opacity: .4; }
  .installed-label { color: var(--success); font-size: 12px; flex: none; align-self: center; }
  .detail { padding: 8px 14px 12px; }
  .danger { color: var(--error); border: 1px solid var(--error); border-radius: 6px; padding: 4px 10px; }
  .muted { color: var(--muted); font-size: 12px; }
  .mono { font-family: Consolas, monospace; }
  .error { color: var(--error); font-size: 12px; }
  .error button { color: var(--link); text-decoration: underline; }
  .empty { text-align: center; padding: 24px 0; }
  .empty p { margin: 4px 0; }
  .empty button { color: var(--link); text-decoration: underline; }
  .switch { flex: none; width: 34px; height: 20px; border-radius: 10px; background: var(--border-strong); position: relative; padding: 0; transition: background 120ms ease; align-self: center; }
  .switch.on { background: var(--accent); }
  .switch .knob { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform 120ms ease; }
  .switch.on .knob { transform: translateX(14px); }
  .details-btn, .load-more { border: 1px solid var(--border-strong); border-radius: 6px; padding: 5px 12px; flex: none; }
  .details-btn:hover, .load-more:hover { background: var(--hover); }
</style>
