<script>
  import piIcon from '../pi-icon.svg?url&no-inline';
  import { api, getWorkspaces, addWorkspace, forkSession, renameSession } from '../lib/api.js';
  import { parentSegments, paneKey, clampSidebarWidth } from '../lib/deck.js';
  import { buildMoreMenuItems } from '../lib/sidebar-more.js';
  import { clampMenuRect } from '../lib/menu-position.js';
  import { SESSION_PREFS_KEY, LAST_SESSION_KEY } from '../lib/settings.js';

  let { panes, focus, onOpen, onOpenSession, onFocusOnly, onClosePane, onArchiveSession, onSidebarDragStart, collapsed = false, onToggleCollapse, sidebarWidth = 260, onResizeWidth, onOpenView = () => {}, titleOverrides = {}, homeActive = false } = $props();

  let workspaces = $state([]);
  let error = $state('');
  let loading = $state(true);
  let sessionsByWs = $state({}); // id -> { loading, error, items }
  let archivedOpen = $state({});
  let expandedWorkspaces = $state({});
  let note = $state('');
  let asideEl = $state(null);
  let resizing = $state(false); // width transition off while resize-dragging (no lag)

  // Session menu / workspace menu: one floating menu, shared keyboard rules.
  let menu = $state(null); // { kind: 'workspace'|'session'|'more', id, wsId, top, left, trigger, above?, positioned? }
  let menuItems = $state([]);
  let menuEl = $state(null);

  // Add-directory dialog state.
  let addOpen = $state(false);
  let addDialog = $state(null);
  let adding = $state(false);
  let browseRequest = 0;
  $effect(() => { if (addOpen && addDialog && !addDialog.open) addDialog.showModal(); });
  let typedPath = $state('');
  let browsedPath = $state('');
  let browseChildren = $state([]);
  let browseRoots = $state([]);
  let browseParent = $state('');
  let browseTruncated = $state(false);
  let browseError = $state('');
  let browseLoading = $state(false);
  let addError = $state('');

  // Rename / remove dialogs.
  let renameTarget = $state(null); // { id, name }
  let renameKind = $state('workspace'); // 'workspace' | 'session'
  let renameWsId = $state(null); // workspace id when renaming a session
  let renameValue = $state('');
  let removeTarget = $state(null);
  let actionError = $state('');

  // Cross-session search.
  let searchOpen = $state(false);
  let searchQuery = $state('');

  // Local per-session prefs (pin / archive / read) — browser-persisted view
  // state only; rename/fork go to the server routes in lib/api.js.
  let sessionPrefs = $state(loadPrefs());
  function loadPrefs() {
    try { return JSON.parse(localStorage.getItem(SESSION_PREFS_KEY) || '{}'); } catch { return {}; }
  }
  function savePrefs() {
    try { localStorage.setItem(SESSION_PREFS_KEY, JSON.stringify(sessionPrefs)); } catch { /* ignore */ }
  }
  function prefKey(wsId, sid) { return `${wsId}~${sid}`; }
  function pref(wsId, sid) { return sessionPrefs[prefKey(wsId, sid)] || {}; }
  function setPref(wsId, sid, patch) {
    sessionPrefs = { ...sessionPrefs, [prefKey(wsId, sid)]: { ...pref(wsId, sid), ...patch } };
    savePrefs();
  }

  function normalizeSession(raw, wsId, level = 0) {
    const id = raw.id || raw.sessionId || raw.name || '';
    const base = {
      id, wsId, level,
      title: raw.title || raw.name || raw.firstMessage?.trim().split('\n', 1)[0] || id,
      pinned: !!raw.pinned, archived: !!raw.archived, unread: !!raw.unread,
      running: raw.status === 'running' || !!raw.running
    };
    const out = [base];
    for (const child of raw.children || []) out.push(...normalizeSession(child, wsId, level + 1));
    return out;
  }

  // Display title for a session row. Title overrides from transcript
  // renames (the deck forwards 'pieweb-session-renamed' from the pane
  // iframe) are applied HERE at render time, not in normalizeSession:
  // the items are loaded once and stored, so a load-time override would
  // never re-render when the prop changes (the sidebar kept the old
  // title after a rename).
  const displayTitle = (s) => titleOverrides[paneKey(s.wsId, s.id)] || s.title;

  async function load() {
    loading = true; error = '';
    try {
      workspaces = await getWorkspaces();
      for (const ws of workspaces) loadSessions(ws.id);
    } catch (e) { error = String(e.message || e); workspaces = []; }
    loading = false;
  }
  $effect(() => { load(); });

  async function loadSessions(wsId) {
    sessionsByWs = { ...sessionsByWs, [wsId]: { loading: true, error: '', items: [] } };
    try {
      const data = await api(`/api/workspaces/${encodeURIComponent(wsId)}/saved-sessions`);
      const list = Array.isArray(data) ? data : (data.sessions || data.savedSessions || data.saved || []);
      const items = list.flatMap((s) => normalizeSession(s, wsId));
      sessionsByWs = { ...sessionsByWs, [wsId]: { loading: false, error: '', items } };
    } catch (e) {
      sessionsByWs = { ...sessionsByWs, [wsId]: { loading: false, error: String(e.message || e), items: [] } };
    }
  }

  function recordLastSession(wsId, session) {
    try {
      localStorage.setItem(LAST_SESSION_KEY, JSON.stringify({ workspaceId: wsId, sessionId: session.id, title: session.title, at: Date.now() }));
    } catch { /* ignore */ }
  }
  function openSession(wsId, session, mode = 'focused') {
    recordLastSession(wsId, session);
    setPref(wsId, session.id, { unread: false });
    onOpenSession?.(wsId, session.id, mode);
  }

  const withPrefs = (s) => ({ ...s, ...pref(s.wsId, s.id) });
  let allSessions = $derived(Object.values(sessionsByWs).flatMap((s) => (s.items || []).map(withPrefs)));
  let searchResults = $derived(
    searchQuery.trim()
      ? allSessions.filter((s) => (s.title + ' ' + s.id).toLowerCase().includes(searchQuery.trim().toLowerCase())).slice(0, 50)
      : []
  );

  // --- floating menu ---
  function openMenu(kind, id, wsId, event, items, above = false) {
    const rect = event.currentTarget.getBoundingClientRect();
    // A menu opened from the sidebar bottom ("More") opens UPWARD: its
    // trigger sits at the viewport bottom, so rect.bottom + 6 would clip.
    // Start from an estimate, then the focus effect below re-measures the
    // real menu height and pins it exactly above the trigger.
    const top = above ? Math.max(8, rect.top - 340) : Math.min(rect.bottom + 6, window.innerHeight - 40);
    menu = { kind, id, wsId, trigger: event.currentTarget, top, left: Math.min(rect.left, window.innerWidth - 328), above };
    menuItems = items;
    // One floating menu at a time across the deck: the deck closes any
    // pane menu when a sidebar menu opens (and vice versa).
    window.dispatchEvent(new CustomEvent('pieweb-sidebar-menu-opened'));
  }
  function closeMenu(restoreFocus = true) {
    if (menu && restoreFocus) menu.trigger?.focus?.();
    menu = null; menuItems = [];
  }
  $effect(() => {
    if (menu) requestAnimationFrame(() => {
      document.querySelector('.menu [role="menuitem"]:not(:disabled)')?.focus();
      // Viewport clamp for EVERY menu kind, not just More: the menu height
      // is content-dependent (the session menu is ~400px), so the estimate
      // in openMenu cannot know whether it fits below the trigger. After
      // render, re-measure and flip above the trigger / shift left when
      // it would run past the viewport edge (viewport-clamped).
      if (!menu.positioned && menuEl && menu.trigger) {
        const rect = menu.trigger.getBoundingClientRect();
        const { top, left } = clampMenuRect({
          trigger: rect, width: menuEl.offsetWidth, height: menuEl.offsetHeight,
          viewport: { width: window.innerWidth, height: window.innerHeight }
        });
        if (Math.abs(top - menu.top) > 1 || Math.abs(left - menu.left) > 1) {
          menu = { ...menu, top, left, positioned: true };
        } else menu = { ...menu, positioned: true };
      }
    });
  });
  // A click inside any pane iframe never reaches this document's window
  // click handler (the iframe swallows it), so a menu opened from the
  // sidebar would otherwise stay open while the user works in a pane.
  // The deck broadcasts pieweb-close-menus when a pane reports a click.
  $effect(() => {
    const onCloseMenus = () => closeMenu(false);
    window.addEventListener('pieweb-close-menus', onCloseMenus);
    return () => window.removeEventListener('pieweb-close-menus', onCloseMenus);
  });
  function onWindowClick(e) {
    if (menu && !e.target.closest('.menu') && !e.target.closest('[data-menu-trigger]')) closeMenu(false);
  }
  function onMenuKey(e) {
    const items = [...document.querySelectorAll('.menu [role="menuitem"]:not(:disabled)')];
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); closeMenu(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1) % items.length]?.focus(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); return; }
    if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); return; }
    if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); return; }
    if (e.key === 'Tab') { closeMenu(false); return; }
    if (menu?.kind === 'session') {
      const k = e.key.toLowerCase();
      const hit = menuItems.find((it) => it.shortcut === k);
      if (hit && !hit.disabled) { e.preventDefault(); hit.action(); }
    }
  }
  function notWired(label) {
    note = `${label} needs a session route the server does not expose yet.`;
    closeMenu(false);
  }

  function workspaceMenuItems(ws, i) {
    const busy = !!ws.busy || ws.status === 'starting';
    return [
      { label: 'Open workspace', action: () => { onOpen(ws.id); closeMenu(false); } },
      { label: 'Open side by side', action: () => { onOpen(ws.id); closeMenu(false); } },
      { sep: true },
      { label: 'Rename directory', action: () => { renameTarget = ws; renameKind = 'workspace'; renameWsId = null; renameValue = ws.name || ''; actionError = ''; closeMenu(false); } },
      { label: 'Move up', disabled: i === 0, action: () => moveWorkspace(ws, -1) },
      { label: 'Move down', disabled: i === workspaces.length - 1, action: () => moveWorkspace(ws, 1) },
      { sep: true },
      { label: 'Remove from sidebar', danger: true, disabled: busy || workspaces.length <= 1, action: () => { removeTarget = ws; actionError = ''; closeMenu(false); } }
    ];
  }
  function sessionMenuItems(wsId, session) {
    const key = paneKey(wsId, session.id);
    const openInPane = panes.includes(key);
    return [
      { label: 'Open in focused pane', action: () => { openSession(wsId, session, 'focused'); closeMenu(false); } },
      { label: 'Open side by side', action: () => { openSession(wsId, session, 'new-pane'); closeMenu(false); } },
      { label: 'Focus only', action: () => { openSession(wsId, session, 'focused'); onFocusOnly?.(key); closeMenu(false); } },
      { label: 'Close pane', disabled: !openInPane || panes.length <= 1, action: () => { onClosePane?.(key); closeMenu(false); } },
      { sep: true },
      { label: session.pinned ? 'Unpin (P)' : 'Pin (P)', shortcut: 'p', action: () => { setPref(wsId, session.id, { pinned: !session.pinned }); closeMenu(false); } },
      { label: session.unread ? 'Mark as read (U)' : 'Mark as unread (U)', shortcut: 'u', action: () => { setPref(wsId, session.id, { unread: !session.unread }); closeMenu(false); } },
      { label: 'Rename (R)', shortcut: 'r', action: () => { renameTarget = { id: session.id, name: displayTitle(session) }; renameKind = 'session'; renameWsId = wsId; renameValue = displayTitle(session) || ''; actionError = ''; closeMenu(false); } },
      { label: 'Fork (F)', shortcut: 'f', action: () => { closeMenu(false); doFork(wsId, session); } },
      { sep: true },
      { label: session.archived ? 'Unarchive (A)' : 'Archive (A)', shortcut: 'a', action: () => {
        setPref(wsId, session.id, { archived: !session.archived });
        if (!session.archived) onArchiveSession?.(key);
        closeMenu(false);
      } },
      { label: 'Delete (D)', shortcut: 'd', danger: true, disabled: session.running, action: () => { note = 'Session delete is not available — the Pi SDK has no delete API.'; closeMenu(false); } }
    ];
  }

  async function moveWorkspace(ws, dir) {
    const i = workspaces.indexOf(ws);
    const j = i + dir;
    if (j < 0 || j >= workspaces.length) { closeMenu(false); return; }
    const order = [...workspaces];
    [order[i], order[j]] = [order[j], order[i]];
    closeMenu(false);
    try {
      await api('/api/workspaces/order', { method: 'PUT', body: { order: order.map((w) => w.id) } });
      workspaces = order;
    } catch (e) { actionError = String(e.message || e); note = `Could not reorder workspaces: ${e.message || e}`; }
  }
  async function doRename() {
    if (!renameTarget || !renameValue.trim()) return;
    const name = renameValue.trim();
    try {
      if (renameKind === 'session') {
        await renameSession(renameWsId, renameTarget.id, name);
        const list = sessionsByWs[renameWsId];
        if (list) sessionsByWs = { ...sessionsByWs, [renameWsId]: { ...list, items: list.items.map((s) => s.id === renameTarget.id ? { ...s, title: name, name } : s) } };
      } else {
        await api(`/api/workspaces/${encodeURIComponent(renameTarget.id)}`, { method: 'PATCH', body: { name } });
        workspaces = workspaces.map((w) => w.id === renameTarget.id ? { ...w, name } : w);
      }
      renameTarget = null; renameWsId = null;
    } catch (e) { actionError = String(e.message || e); }
  }
  async function doFork(wsId, session) {
    try {
      const result = await forkSession(wsId, session.id);
      const forkId = result.sessionId || result.id;
      await loadSessions(wsId);
      if (forkId) openSession(wsId, { id: forkId, title: displayTitle(session) || 'Forked session' }, 'focused');
      note = `Forked session ${forkId || ''} from ${displayTitle(session) || session.id}.`;
    } catch (e) { note = `Could not fork session: ${e.message || e}`; }
  }
  async function doRemove() {
    if (!removeTarget) return;
    try {
      await api(`/api/workspaces/${encodeURIComponent(removeTarget.id)}`, { method: 'DELETE' });
      workspaces = workspaces.filter((w) => w.id !== removeTarget.id);
      removeTarget = null; await load();
    } catch (e) { actionError = String(e.message || e); }
  }

  // --- add-directory dialog ---
  function openAdd() {
    addOpen = true; typedPath = ''; browsedPath = ''; browseChildren = []; browseRoots = []; browseParent = ''; browseTruncated = false; browseError = ''; addError = '';
    browse('/');
  }
  function closeAdd() {
    browseRequest++;
    addOpen = false;
  }
  async function browse(path) {
    const request = ++browseRequest;
    browseLoading = true; browseError = ''; addError = '';
    try {
      const data = await api('/api/workspaces/browse?path=' + encodeURIComponent(path));
      if (request !== browseRequest) return;
      browseChildren = data.entries || [];
      browseRoots = (data.roots || []).filter((root) => root !== data.path);
      browseParent = data.parent;
      browseTruncated = data.truncated === true;
      browsedPath = data.path || '';
      typedPath = browsedPath;
    } catch (e) {
      if (request !== browseRequest) return;
      browseError = 'Could not browse this path: ' + e.message;
    } finally {
      if (request === browseRequest) browseLoading = false;
    }
  }
  async function doAdd() {
    const path = typedPath.trim();
    if (!path || adding || browseLoading) return;
    adding = true; addError = '';
    try {
      const directory = path === browsedPath ? path : (await api('/api/workspaces/browse?path=' + encodeURIComponent(path))).path;
      let ws = workspaces.find((w) => w.path === directory || (/^[a-z]:/i.test(directory) && w.path.toLowerCase() === directory.toLowerCase()));
      if (!ws) ws = await addWorkspace(directory);
      closeAdd();
      expandedWorkspaces = { ...expandedWorkspaces, [ws.id]: true };
      onOpen(ws.id, ws);
      await load();
    } catch (e) { addError = e.message; }
    finally { adding = false; }
  }

  function goHome() {
    const wsId = focus ? focus.split('~')[0] : workspaces[0]?.id;
    if (wsId) { onOpen(wsId); onOpenView('home'); }
    else note = 'Add a directory first to open Home.';
  }

  // Sidebar bottom "··· More": every item maps to a view the app
  // actually has — never a dead button. Navigation only: the appearance
  // toggles that used to live here moved to Settings with the sidebar
  // Appearance block. Destinations go to the focused pane via
  // onOpenView (the deck forwards them by postMessage).
  function openMore(event) {
    if (menu?.kind === 'more') { closeMenu(false); return; }
    const go = (view) => { closeMenu(false); onOpenView(view); };
    const items = buildMoreMenuItems().map((it) => ({ ...it, action: () => go(it.id) }));
    openMenu('more', 'more', null, event, items, true);
  }

  // Resize handle: 6px strip in a 24px hit area, col-resize.
  function onResizePointerDown(e) {
    if (collapsed) return;
    e.preventDefault();
    resizing = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const rect = asideEl.getBoundingClientRect();
      onResizeWidth?.(clampSidebarWidth(ev.clientX - rect.left));
    };
    const up = () => {
      resizing = false;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  function startDrag(event, workspaceId, sessionId = '') {
    if (!event.dataTransfer) return;
    event.dataTransfer.setData('application/x-pieweb-session', JSON.stringify({ workspaceId, sessionId }));
    event.dataTransfer.effectAllowed = 'move';
    closeMenu(false);
    onSidebarDragStart?.();
  }
  function sessionKeyOf(wsId, s) { return paneKey(wsId, s.id); }
  function isCurrent(wsId, s) { return focus === sessionKeyOf(wsId, s); }
  function isOpenOther(wsId, s) { return panes.includes(sessionKeyOf(wsId, s)) && !isCurrent(wsId, s); }
</script>

<svelte:window onpieweb-sessions-saved={(e) => { if (e.detail) loadSessions(e.detail); }} onclick={onWindowClick} onkeydown={(e) => { if (e.key === 'Escape') { if (addOpen) return; else if (renameTarget) renameTarget = null; else if (removeTarget) removeTarget = null; else if (searchOpen) searchOpen = false; else if (menu) closeMenu(); } }} />

<aside class="sidebar" class:collapsed class:resizing bind:this={asideEl} aria-label="Workspaces" style:--sidebar-width="{sidebarWidth}px">
  <div class="brand">
    <span class="mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><use href={piIcon + '#pi'} width="48" height="48" /></svg></span>
    {#if !collapsed}<span class="wordmark">Pieweb</span>{/if}
    <button class="collapse" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onclick={onToggleCollapse}>{collapsed ? '›' : '‹'}</button>
  </div>

  <nav class="shared" aria-label="Shared actions">
    <button class="row" aria-label="Pi" onclick={() => onOpenView('pi')} aria-haspopup="dialog">
      <span class="ico" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true"><use href={piIcon + '#pi'} width="48" height="48" /></svg></span>{#if !collapsed}<span>Pi</span>{/if}
    </button>
    <button class="row" aria-label="Search sessions" onclick={() => { searchOpen = true; searchQuery = ''; }}>
      <span class="ico" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5" /><line x1="10.6" y1="10.6" x2="14" y2="14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg></span>{#if !collapsed}<span>Search sessions</span>{/if}
    </button>
    <!-- Home is highlighted while the focused pane shows Home
         (full-width hover-surface pill, bright text). The deck owns the
         state — the pane reports it, App passes homeActive down. -->
    <button class="row" class:active={homeActive} aria-label="Home" aria-current={homeActive ? 'page' : undefined} onclick={goHome}>
      <span class="ico" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 8.5 8 3l6 5.5M3.5 7.8V13h9V7.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" /></svg></span>{#if !collapsed}<span>Home</span>{/if}
    </button>
  </nav>

  <div class="dir-head">
    {#if !collapsed}<span>Directories</span>{/if}
    <button class="add-btn" aria-label="Add directory" onclick={openAdd}><span aria-hidden="true">+</span>{#if !collapsed}<span>Add</span>{/if}</button>
  </div>

  {#if loading}<p class="muted">Loading…</p>
  {:else if error}<p class="error" role="alert">{error} <button class="linklike" onclick={load}>Retry</button></p>
  {:else if workspaces.length === 0}<p class="muted">Add a directory to start a session.</p>
  {:else}
    <ul class="ws-list">
      {#each workspaces as ws, wi (ws.id)}
        {@const expanded = expandedWorkspaces[ws.id] ?? focus?.split('~')[0] === ws.id}
        <li>
          <div class="ws-row" class:active={focus?.split('~')[0] === ws.id} class:open={panes.some((p) => p.split('~')[0] === ws.id)}>
            {#if !collapsed}
              <button class="ws-toggle" aria-label="Sessions for {ws.name || ws.path}" aria-expanded={expanded}
                onclick={() => { expandedWorkspaces = { ...expandedWorkspaces, [ws.id]: !expanded }; }}>
                <svg class="disclosure-chevron" class:chevron-right={!expanded} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
              </button>
            {/if}
            <button class="ws-main" draggable="true" ondragstart={(e) => startDrag(e, ws.id)} onclick={() => { expandedWorkspaces = { ...expandedWorkspaces, [ws.id]: true }; onOpen(ws.id); }} aria-current={focus?.split('~')[0] === ws.id ? 'true' : undefined}>
              <span class="folder" aria-hidden="true"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg></span>
              {#if !collapsed}
                <span class="ws-copy">
                  <span class="ws-name">{ws.name || ws.path}</span>
                  {#if focus?.split('~')[0] === ws.id}<span class="ws-path">{parentSegments(ws.path)}</span>{/if}
                </span>
              {/if}
            </button>
            {#if ws.status === 'running' || ws.busy}<span class="dot green" role="img" aria-label="Working"></span>{/if}
            {#if ws.status === 'error'}<span class="dot red" role="img" aria-label="Failed"></span>{/if}
            {#if !collapsed}
              <button class="ws-actions" data-menu-trigger aria-label="Actions for {ws.name || ws.path}" aria-haspopup="menu" aria-expanded={menu?.kind === 'workspace' && menu?.id === ws.id}
                onclick={(e) => openMenu('workspace', ws.id, ws.id, e, workspaceMenuItems(ws, wi))}>⋯</button>
            {/if}
          </div>

          {#if !collapsed && expanded}
            {@const sess = sessionsByWs[ws.id]}
            {#if sess?.loading}<p class="tree-note">Loading sessions…</p>
            {:else if sess?.error}<p class="tree-note">Could not load sessions. <button class="linklike" onclick={() => loadSessions(ws.id)}>Retry</button></p>
            {:else if sess}
              {@const items = sess.items.map(withPrefs).sort((a, b) => Number(b.pinned) - Number(a.pinned))}
              {@const visible = items.filter((s) => !s.archived)}
              {@const archived = items.filter((s) => s.archived)}
              {#if sess.items.length === 0}<p class="tree-note">No saved sessions</p>{:else}
                <ul class="sess-list">
                  {#each visible as s (s.id)}
                    <li>
                      <!-- svelte-ignore a11y_no_static_element_interactions: session row is draggable and opens on click; keyboard access is via the menu button and Enter on the row -->
                      <div class="sess-row" class:current={isCurrent(ws.id, s)} class:open-other={isOpenOther(ws.id, s)} style="--indent:{22 + s.level * 12}px"
                        draggable="true" tabindex="0" role="button" aria-label="Session {displayTitle(s)}"
                        onclick={() => openSession(ws.id, s, 'focused')}
                        onkeydown={(e) => { if (e.key === 'Enter') openSession(ws.id, s, 'focused'); if (e.shiftKey && e.key === 'F10') { e.preventDefault(); openMenu('session', s.id, ws.id, e, sessionMenuItems(ws.id, s)); } }}
                        oncontextmenu={(e) => { e.preventDefault(); openMenu('session', s.id, ws.id, e, sessionMenuItems(ws.id, s)); }}
                        ondragstart={(e) => startDrag(e, ws.id, s.id)}
                      >
                        <svg class="session-ico" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 11.6 2.6 14l2.9-.8a5.7 5.7 0 1 0-2-1.6Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" /></svg>
                        <span class="sess-title" title={displayTitle(s)}>{displayTitle(s)}</span>
                        {#if s.unread}<span class="dot accent" role="img" aria-label="Unread"></span>{/if}
                        {#if s.running}<span class="dot green" role="img" aria-label="Running"></span>{/if}
                        <button class="sess-menu" data-menu-trigger aria-label="Session actions for {displayTitle(s)}" aria-haspopup="menu"
                          onclick={(e) => { e.stopPropagation(); openMenu('session', s.id, ws.id, e, sessionMenuItems(ws.id, s)); }}>⋯</button>
                      </div>
                    </li>
                  {/each}
                </ul>
                {#if archived.length}
                  <button class="archived-toggle" aria-expanded={!!archivedOpen[ws.id]} onclick={() => { archivedOpen = { ...archivedOpen, [ws.id]: !archivedOpen[ws.id] }; }}>
                    {archivedOpen[ws.id] ? 'Hide archived' : `Archived (${archived.length})`}
                  </button>
                  {#if archivedOpen[ws.id]}
                    <ul class="sess-list">
                      {#each archived as s (s.id)}
                        <li>
                          <div class="sess-row" style="--indent:22px" tabindex="0" role="button" aria-label="Archived session {displayTitle(s)}" draggable="true"
                            ondragstart={(e) => startDrag(e, ws.id, s.id)}
                            onclick={() => openSession(ws.id, s, 'focused')}
                            onkeydown={(e) => { if (e.key === 'Enter') openSession(ws.id, s, 'focused'); }}
                            oncontextmenu={(e) => { e.preventDefault(); openMenu('session', s.id, ws.id, e, sessionMenuItems(ws.id, s)); }}
                          >
                            <svg class="session-ico" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 11.6 2.6 14l2.9-.8a5.7 5.7 0 1 0-2-1.6Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" /></svg>
                            <span class="sess-title" title={displayTitle(s)}>{displayTitle(s)}</span>
                            <button class="sess-menu" data-menu-trigger aria-label="Session actions for {displayTitle(s)}" aria-haspopup="menu"
                              onclick={(e) => { e.stopPropagation(); openMenu('session', s.id, ws.id, e, sessionMenuItems(ws.id, s)); }}>⋯</button>
                          </div>
                        </li>
                      {/each}
                    </ul>
                  {/if}
                {/if}
              {/if}
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if note}<p class="note" role="status">{note} <button class="linklike" onclick={() => (note = '')}>Dismiss</button></p>{/if}
  {#if actionError}<p class="error" role="alert">{actionError}</p>{/if}

  <div class="more-wrap">
    <button class="row more-btn" data-menu-trigger aria-label="More" aria-haspopup="menu" aria-expanded={menu?.kind === 'more'} onclick={openMore}>
      <span class="ico" aria-hidden="true">···</span>{#if !collapsed}<span>More</span>{/if}
    </button>
  </div>

  {#if !collapsed}<div class="resize-hit" role="separator" aria-orientation="vertical" aria-label="Resize sidebar" onpointerdown={onResizePointerDown}><div class="resize-strip"></div></div>{/if}
</aside>

{#if menu}
  <div class="menu" role="menu" tabindex="-1" bind:this={menuEl} style="top:{menu.top}px; left:{menu.left}px" onkeydown={onMenuKey}>
    {#if menu.kind === 'more'}<div class="menu-head">More</div>{/if}
    {#each menuItems as item}
      {#if item.sep}<div class="menu-sep" role="separator"></div>
      {:else}
        <button class="menu-item" class:danger={item.danger} role="menuitem" disabled={item.disabled} onclick={item.action}>
          {#if item.checked}<span class="tick" aria-hidden="true">✓</span>{/if}{item.label}{#if item.shortcut}<span class="shortcut">{item.shortcut.toUpperCase()}</span>{/if}
        </button>
      {/if}
    {/each}
  </div>
{/if}

{#if addOpen}
  <dialog class="dialog add-dialog" bind:this={addDialog} aria-labelledby="add-directory-title" onclose={closeAdd}>
      <h2 id="add-directory-title">Add directory</h2>
      <p class="muted">Choose a directory on this host. Its files and saved sessions are not changed by adding it.</p>
      <label class="dlg-label">Path
        <input class="field" bind:value={typedPath} placeholder="/path/to/project" aria-label="Directory path"
          onkeydown={(e) => { if (e.key === 'Enter' && typedPath.trim()) browse(typedPath.trim()); }} />
      </label>
      <div class="browse-bar">
        <button class="btn" onclick={() => browse(browseParent)} disabled={!browseParent || adding}>↑ Parent</button>
        <button class="btn" onclick={() => browse(typedPath.trim())} disabled={!typedPath.trim() || adding || browseLoading}>Go</button>
        <span class="muted mono" title={browsedPath}>{browsedPath || '—'}</span>
      </div>
      {#if browseLoading}<p class="muted">Loading directories…</p>
      {:else}
        {#if browseError}<p class="error" role="alert">{browseError}</p>{/if}
        <ul class="browse-list">
          {#each browseRoots as root (root)}
            <li><button class="browse-row" disabled={adding} onclick={() => browse(root)}>{root} <span class="muted">(root)</span></button></li>
          {/each}
          {#each browseChildren as child (child.path)}
            <li><button class="browse-row" disabled={adding} onclick={() => browse(child.path)}>{child.name}</button></li>
          {/each}
        </ul>
        {#if browseTruncated}<p class="muted">Showing the first 500 directories.</p>{/if}
      {/if}
      {#if addError}<p class="error" role="alert">{addError}</p>{/if}
      <div class="actions">
        <button class="btn" onclick={() => addDialog.close()} disabled={adding}>Cancel</button>
        <button class="btn-primary" onclick={doAdd} disabled={!typedPath.trim() || adding || browseLoading}>{adding ? 'Opening…' : 'Open'}</button>
      </div>
  </dialog>
{/if}

{#if renameTarget}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: backdrop click closes the dialog; keyboard users use Escape or the dialog buttons -->
  <div class="dialog-backdrop" onclick={(e) => { if (e.target === e.currentTarget) renameTarget = null; }}>
    <div class="dialog" role="dialog" aria-modal="true" aria-label={renameKind === 'session' ? 'Rename session' : 'Rename directory'}>
      <h2>{renameKind === 'session' ? 'Rename session' : 'Rename directory'}</h2>
      <p class="muted">{renameKind === 'session' ? 'Rename the saved session.' : 'Rename changes the sidebar label only.'}</p>
      <input class="field" bind:value={renameValue} aria-label="New name" onkeydown={(e) => { if (e.key === 'Enter') doRename(); }} />
      {#if actionError}<p class="error" role="alert">{actionError}</p>{/if}
      <div class="actions">
        <button class="btn" onclick={() => (renameTarget = null)}>Cancel</button>
        <button class="btn-primary" onclick={doRename} disabled={!renameValue.trim()}>Rename</button>
      </div>
    </div>
  </div>
{/if}

{#if removeTarget}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: backdrop click closes the dialog; keyboard users use Escape or the dialog buttons -->
  <div class="dialog-backdrop" onclick={(e) => { if (e.target === e.currentTarget) removeTarget = null; }}>
    <div class="dialog" role="dialog" aria-modal="true" aria-label="Remove directory">
      <h2>Remove from sidebar</h2>
      <p>This only removes the directory from your sidebar. Its files and saved sessions will not be deleted.</p>
      {#if actionError}<p class="error" role="alert">{actionError}</p>{/if}
      <div class="actions">
        <button class="btn" onclick={() => (removeTarget = null)}>Cancel</button>
        <button class="btn-danger" onclick={doRemove}>Remove</button>
      </div>
    </div>
  </div>
{/if}

{#if searchOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: backdrop click closes the dialog; keyboard users use Escape or the dialog buttons -->
  <div class="dialog-backdrop" onclick={(e) => { if (e.target === e.currentTarget) searchOpen = false; }}>
    <div class="dialog" role="dialog" aria-modal="true" aria-label="Search sessions">
      <h2>Search sessions</h2>
      <p class="muted">Searches saved sessions across workspaces.</p>
      <input class="field" bind:value={searchQuery} placeholder="Search by title…" aria-label="Search sessions" />
      <ul class="search-results">
        {#if !searchQuery.trim()}<li class="muted">Type to search saved sessions.</li>{/if}
        {#each searchResults as s (s.wsId + s.id)}
          <li><button class="search-row" onclick={() => { searchOpen = false; openSession(s.wsId, s, 'focused'); }}>{s.title} <span class="muted">{s.wsId}</span></button></li>
        {/each}
        {#if searchQuery.trim() && searchResults.length === 0}<li class="muted">No sessions match.</li>{/if}
      </ul>
      <div class="actions"><button class="btn" onclick={() => (searchOpen = false)}>Close</button></div>
    </div>
  </div>
{/if}

<style>
  /* Collapse/expand eases the width in the shared 120ms family; the
     resize drag suppresses it (.resizing) so the edge tracks the pointer. */
  .sidebar { width: var(--sidebar-width, 260px); flex: none; background: var(--rail); border-right: 1px solid var(--border); display: flex; flex-direction: column; overflow: hidden; position: relative; transition: width 120ms ease; }
  .sidebar.resizing { transition: none; }
  .sidebar.collapsed { width: 60px !important; }
  .brand { height: 64px; padding: 0 16px; display: flex; align-items: center; gap: 8px; flex: none; }
  .sidebar.collapsed .brand { flex-direction: column; height: 76px; padding: 8px 0; gap: 2px; justify-content: center; }
  .mark { color: var(--fg-bright); display: flex; }
  .wordmark { font-size: 15px; font-weight: 600; color: var(--fg-bright); flex: 1; }
  .collapse { width: 28px; height: 28px; border-radius: 6px; flex: none; color: var(--muted); }
  .collapse:hover { background: var(--hover); color: var(--fg); }
  .shared { display: flex; flex-direction: column; padding: 2px 10px 8px; flex: none; }
  .row { min-height: 28px; padding: 6px 8px; text-align: left; border-radius: 4px; display: flex; gap: 8px; align-items: center; line-height: 1.2; }
  .row:hover { background: var(--hover); }
  /* Active nav row (Home while the focused pane shows Home): the
     highlight is the hover surface (#2a2d2e dark), not the blue
     selected-row token — active rows use a surface tint, and the
     blue token is reserved for selection, not nav rows. */
  .row.active { background: var(--hover); color: var(--fg-bright); }
  .sidebar.collapsed .row { justify-content: center; padding: 6px 0; }
  .ico { font-size: 16px; width: 16px; text-align: center; flex: none; color: var(--muted); display: flex; align-items: center; justify-content: center; line-height: 1; }
  .row.active .ico { color: var(--fg); }
  .dir-head { display: flex; justify-content: space-between; align-items: center; padding: 4px 16px 8px; flex: none; font-size: 12px; color: var(--muted); }
  .sidebar.collapsed .dir-head { justify-content: center; padding: 3px 0 10px; }
  .add-btn { display: flex; gap: 4px; align-items: center; font-size: 12px; border-radius: 4px; padding: 2px 6px; }
  .add-btn:hover { background: var(--hover); color: var(--fg-bright); }
  .ws-list { list-style: none; margin: 0; padding: 0 10px; min-height: 0; overflow-y: auto; flex: 1; }
  .ws-row { display: flex; align-items: center; gap: 4px; border-radius: 6px; margin: 2px 0; position: relative; min-height: 36px; }
  .ws-row:hover { background: var(--hover); }
  .ws-row.active { background: var(--surface-soft); }
  .ws-toggle { display: grid; place-items: center; flex: none; width: 26px; min-height: 32px; padding: 0; color: var(--muted); }
  .ws-toggle:hover { color: var(--fg-bright); }
  .ws-row.active .ws-name { color: var(--fg-bright); font-weight: 600; }
  .ws-main { flex: 1; min-width: 0; display: flex; gap: 9px; align-items: center; padding: 5px 0; text-align: left; border-radius: 6px; }
  .sidebar.collapsed .ws-main { justify-content: center; padding: 6px 0; }
  .folder { flex: none; display: flex; align-items: center; justify-content: center; color: var(--muted); }
  .ws-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .ws-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
  .ws-path { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ws-row.active { min-height: 57.5px; }
  .dot { width: 6px; height: 6px; border-radius: 50%; flex: none; }
  .dot.green { background: var(--success); } .dot.red { background: var(--error); } .dot.accent { background: var(--accent); }
  .sidebar.collapsed .dot { position: absolute; right: 6px; top: 6px; }
  .ws-actions { width: 28px; height: 28px; border-radius: 6px; opacity: 0; flex: none; }
  .ws-row:hover .ws-actions, .ws-row:focus-within .ws-actions, .ws-row.active .ws-actions { opacity: 1; }
  .ws-actions:hover { background: var(--hover); }
  .muted { color: var(--muted); padding: 0 12px; font-size: 12px; }
  .error { color: var(--error); padding: 0 12px; font-size: 12px; }
  .linklike { color: var(--link); text-decoration: underline; padding: 0; }
  .note { color: var(--muted); padding: 8px 12px; font-size: 12px; border-top: 1px solid var(--border); }
  .tree-note { color: var(--muted); font-size: 12px; padding: 2px 8px 2px 30px; margin: 0; }
  .sess-list { list-style: none; margin: 0 0 0 22px; padding: 0; }
  .sess-row { display: flex; align-items: center; gap: 8px; min-height: 29px; padding: 3px 5px 3px calc(var(--indent, 22px) - 16px); font-size: 12px; border-radius: 3px; cursor: pointer; }
  .sess-row:hover { background: var(--hover); }
  .sess-row.current { background: var(--hover); box-shadow: inset 2px 0 var(--accent); color: var(--fg-bright); }
  .sess-row.open-other { box-shadow: inset 0 0 0 2px var(--muted); }
  .sess-title { user-select: none; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session-ico { color: var(--muted); flex: none; }
  .sess-menu { width: 20px; height: 22px; border-radius: 5px; opacity: 0; flex: none; }
  .sess-row:hover .sess-menu, .sess-row:focus-within .sess-menu { opacity: 1; }
  .sess-menu:hover { background: var(--hover); }
  .archived-toggle { color: var(--muted); font-size: 12px; padding: 6px 8px 6px 30px; text-align: left; border-radius: 6px; }
  .archived-toggle:hover { background: var(--hover); color: var(--fg); }
  .more-wrap { margin-top: auto; flex: none; padding: 4px 8px 8px; border-top: 1px solid var(--border); }
  .more-btn { width: 100%; }
  .sidebar.collapsed .more-wrap { padding: 4px 0 8px; }
  .tick { color: var(--accent); font-weight: 600; }
  .resize-hit { position: absolute; top: 0; right: -12px; width: 24px; height: 100%; cursor: col-resize; display: flex; justify-content: center; z-index: 5; }
  .resize-strip { width: 6px; height: 100%; }
  .resize-hit:hover .resize-strip, .resize-hit:active .resize-strip { background: var(--accent); opacity: .5; }
  .add-dialog { color: var(--fg); width: min(480px, calc(100% - 32px)); max-height: calc(100dvh - 32px); }
  .add-dialog::backdrop { background: rgba(0, 0, 0, .5); }
  .browse-bar .mono { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dlg-label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 8px; }
  .dlg-label .field { margin-top: 4px; }
  .browse-bar { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
  .browse-list { list-style: none; margin: 0; padding: 0; max-height: 220px; overflow-y: auto; border: 1px solid var(--border); border-radius: 6px; }
  .browse-row { display: block; width: 100%; text-align: left; padding: 6px 8px; font-size: 12px; border-radius: 6px; }
  .browse-row:hover { background: var(--hover); }
  .mono { font-family: Consolas, monospace; padding: 0; }
  .search-results { list-style: none; margin: 12px 0 0; padding: 0; max-height: 300px; overflow-y: auto; }
  .search-row { display: block; width: 100%; text-align: left; padding: 6px 8px; border-radius: 6px; font-size: 13px; }
  .search-row:hover { background: var(--hover); }
  @media (max-width: 1100px) { .sidebar { display: none; } }
  @media (max-width: 700px) {
    .row, .ws-main, .ws-toggle, .sess-row { min-height: 44px; }
    .ws-actions, .sess-menu { opacity: 1; width: 44px; height: 44px; }
  }
</style>
