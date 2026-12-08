<script>
  import { tick, untrack } from 'svelte';
  import PiPanel from './components/PiPanel.svelte';
  import Extensions from './components/Extensions.svelte';
  import Packages from './components/Packages.svelte';
  import piIcon from './pi-icon.svg?url&no-inline';
  import { parsePaneKeys, serializePaneKeys, columnsFor, addPane, closePane, movePane, reorderPane, workspaceOf, sessionOf, paneKey, missingPanes, focusAfterClose, homeActiveForPane, MAX_VISIBLE_PANES } from './lib/deck.js';
  import { clampMenuRect } from './lib/menu-position.js';
  import { flipInvert, flipTransform, motionAllowed } from './lib/flip.js';
  import { getWorkspaces, releaseSessionPane } from './lib/api.js';
  import { settings } from './lib/settings-store.svelte.js';
  import Sidebar from './components/Sidebar.svelte';
  import PaneDocument from './components/PaneDocument.svelte';

  const params = new URLSearchParams(location.search);
  const isPaneDoc = params.has('pane');
  const paneWorkspace = params.get('workspace') || '';
  const paneIndex = Number(params.get('pane') || 0);

  const initialPanes = parsePaneKeys(location.search);
  let panes = $state(initialPanes);
  let stacked = $state(params.get('layout') === 'stacked');
  // A ?focus naming a pane the URL parse dropped (7th pane, duplicate) must
  // not strand focus on a pane that does not exist.
  let focus = $state(
    (params.get('focus') && initialPanes.includes(params.get('focus')))
      ? params.get('focus')
      : initialPanes[0] || null,
  );
  let hiddenPanes = $state([]); // focus-only preserves the other panes
  // The URL parse caps at 6; say so when panes were dropped, rather
  // than silently losing a seventh pane.
  const rawPaneCount = (params.get('panes') || '').split(',').filter(Boolean).length;
  let banner = $state(rawPaneCount > MAX_VISIBLE_PANES ? 'Deck is full — close a pane before opening another (6 panes max).' : '');
  let missingDismissed = $state(false);
  let registeredIds = $state([]);
  let workspaces = $state([]);
  let sheetOpen = $state(false);
  let piDialog = $state(null);
  let piView = $state('');
  let piWorkspaceId = $derived(focus ? workspaceOf(focus) : workspaces[0]?.id || '');
  let piSessionId = $derived(focus ? sessionOf(focus) : '');
  let piWorkspaceName = $derived(workspaces.find((w) => w.id === piWorkspaceId)?.name || '');
  $effect(() => { if (piDialog && !piDialog.open) piDialog.showModal(); });
  let sseDown = $state(false);

  let columns = $derived(stacked ? 1 : columnsFor(panes.length));
  let missing = $derived(missingPanes(panes, registeredIds));
  let currentName = $derived(
    focus ? (workspaces.find((w) => w.id === workspaceOf(focus))?.name || workspaceOf(focus)) : 'No workspace'
  );

  // Pane header label: workspace display name, never the raw UUID.
  function paneName(key) {
    return workspaces.find((w) => w.id === workspaceOf(key))?.name || workspaceOf(key);
  }

  $effect(() => { settings.apply(); });
  $effect(() => {
    (async () => {
      try { workspaces = await getWorkspaces(); registeredIds = workspaces.map((w) => w.id); }
      catch { registeredIds = []; }
    })();
  });

  // One multiplexed SSE stream for the whole deck. Frames carry
  // a pane key; the deck forwards each frame only to that pane's iframe.
  // Pane documents never open their own EventSource.
  // Last session frame per pane: a pane that mounts AFTER its
  // session_changed was forwarded would otherwise strand on Home forever.
  // The pane posts 'pieweb-pane-ready' on mount and the deck replays the
  // stored frame for that pane.
  // Renamed titles: a transcript rename is committed in the pane
  // iframe and the sidebar keeps its own session list, so the pane also
  // posts 'pieweb-session-renamed'; the deck keeps the override and hands
  // it to the Sidebar so the tree shows the new title without a reload.
  let lastSessionFrameByPane = new Map();
  let renamedTitles = $state({});
  // Whether each pane is currently showing Home, as reported by the pane
  // document ('pieweb-pane-view'). The sidebar highlights its Home row
  // while the FOCUSED pane is Home.
  let homePanes = $state({});
  let homeActive = $derived(homeActiveForPane(focus, homePanes));
  $effect(() => {
    if (isPaneDoc) return;
    const onPaneMessage = (e) => {
      if (!e.data) return;
      // A click inside a pane iframe never reaches the deck document, so
      // the pane reports it: close the deck's floating menus, and tell
      // every OTHER pane to close its own popovers/menus (one open at a
      // time across the deck — the source pane keeps its own).
      if (e.data.type === 'pieweb-pane-pointerdown') {
        closePaneMenu(false);
        window.dispatchEvent(new CustomEvent('pieweb-close-menus'));
        document.querySelectorAll('iframe[data-pane]').forEach((fr, i) => {
          if (i !== Number(e.data.pane)) fr.contentWindow?.postMessage({ type: 'pieweb-pane-blur' }, location.origin);
        });
        return;
      }
      if (e.data.type === 'pieweb-pane-view' && typeof e.data.home === 'boolean') {
        const key = panes[Number(e.data.pane)];
        if (key) homePanes = { ...homePanes, [key]: e.data.home };
        return;
      }
      if (e.data.type === 'pieweb-sessions-saved' && e.origin === location.origin) {
        refreshSavedSessions(e.data.workspaceId);
        return;
      }
      if (e.data.type === 'pieweb-session-renamed' && e.data.sessionId && e.data.name) {
        const key = paneKey(e.data.workspaceId, e.data.sessionId);
        renamedTitles = { ...renamedTitles, [key]: e.data.name };
        return;
      }
      // The composer's workspace switcher asks the deck to swap this pane
      // to another workspace in place (fresh session, same position).
      if (e.data.type === 'pieweb-switch-workspace' && e.data.workspaceId) {
        const i = Number(e.data.pane);
        const key = panes[i];
        if (!key) return;
        if (workspaceOf(key) === e.data.workspaceId) { focus = key; syncUrl(); return; }
        const next = paneKey(e.data.workspaceId, '');
        panes = panes.map((k, idx) => (idx === i ? next : k));
        releaseIfOrphaned(key, panes);
        focus = next; banner = ''; syncUrl();
        return;
      }
      if (e.data.type === 'pieweb-open-session' && e.origin === location.origin) {
        const key = panes[Number(e.data.pane)];
        const frame = key && document.querySelector(`iframe[data-pane="${CSS.escape(key)}"]`);
        if (frame && e.source === frame.contentWindow && workspaceOf(key) === e.data.workspaceId && typeof e.data.sessionId === 'string' && e.data.sessionId) {
          openSession(e.data.workspaceId, e.data.sessionId, 'focused', key);
        }
        return;
      }
      if (e.data.type !== 'pieweb-pane-ready') return;
      const key = panes[Number(e.data.pane)];
      if (!key) return;
      const frame = lastSessionFrameByPane.get(key);
      if (!frame) return;
      const iframe = document.querySelector(`iframe[data-pane="${CSS.escape(key)}"]`);
      iframe?.contentWindow?.postMessage({ type: 'pieweb-event', pane: key, event: frame }, location.origin);
    };
    window.addEventListener('message', onPaneMessage);
    return () => window.removeEventListener('message', onPaneMessage);
  });
  $effect(() => {
    if (isPaneDoc || panes.length === 0) return;
    const url = `/api/events?panes=${panes.map((k) => encodeURIComponent(k)).join(',')}`;
    const es = new EventSource(url);
    es.onopen = () => { sseDown = false; };
    es.onmessage = (e) => {
      let frame;
      try { frame = JSON.parse(e.data); } catch { return; }
      if (!frame.pane) return;
      if (frame.type === 'session_changed' || frame.type === 'session_updated') {
        lastSessionFrameByPane.set(frame.pane, frame);
      }
      const iframe = document.querySelector(`iframe[data-pane="${CSS.escape(frame.pane)}"]`);
      iframe?.contentWindow?.postMessage({ type: 'pieweb-event', pane: frame.pane, event: frame }, location.origin);
    };
    es.onerror = () => { sseDown = true; };
    return () => es.close();
  });

  function syncUrl() {
    history.replaceState(null, '', serializePaneKeys(panes, focus, stacked) || location.pathname);
  }
  // Open Pi tools in the deck; forward other views to the focused pane.
  function openView(view) {
    if (view === 'pi' || view === 'extensions' || view === 'packages') {
      sheetOpen = false;
      piView = view;
      return;
    }
    if (!focus) return;
    const iframe = document.querySelector(`iframe[data-pane="${CSS.escape(focus)}"]`);
    iframe?.contentWindow?.postMessage({ type: 'pieweb-open-view', view }, location.origin);
    sheetOpen = false;
  }
  function refreshSavedSessions(id) {
    window.dispatchEvent(new CustomEvent('pieweb-sessions-saved', { detail: id }));
    document.querySelectorAll('iframe[data-pane]').forEach((frame) => {
      if (workspaceOf(frame.dataset.pane) === id) frame.contentWindow?.postMessage({ type: 'pieweb-sessions-saved' }, location.origin);
    });
  }
  async function navigatePi(view) {
    if (view === 'extensions' || view === 'packages') { piView = view; return; }
    if (!focus && piWorkspaceId) openWorkspace(piWorkspaceId);
    piDialog?.close();
    await tick();
    openView(view);
  }
  function openWorkspace(id, registered) {
    if (registered && !registeredIds.includes(id)) {
      workspaces = [...workspaces, registered];
      registeredIds = [...registeredIds, id];
    }
    const next = addPane(panes, id);
    if (next === null) { banner = 'Deck is full — close a pane before opening another (6 panes max).'; return; }
    panes = next; focus = id; banner = ''; sheetOpen = false; syncUrl();
  }
  function openSession(wsId, sid, mode = 'focused', target = focus) {
    const key = paneKey(wsId, sid);
    if (panes.includes(key)) { focus = key; syncUrl(); return; }
    if (mode === 'new-pane') {
      const next = addPane(panes, key);
      if (next === null) { banner = 'Deck is full — close a pane before opening another (6 panes max).'; return; }
      panes = next;
    } else if (target) {
      const old = target;
      panes = panes.map((k) => k === old ? key : k);
      releaseIfOrphaned(old, panes);
    } else {
      const next = addPane(panes, key);
      if (next === null) { banner = 'Deck is full — close a pane before opening another (6 panes max).'; return; }
      panes = next;
    }
    focus = key; banner = ''; sheetOpen = false; syncUrl();
  }
  // A session pane that leaves the deck (closed, or replaced in
  // place by another pane) must release its worker, or the stale worker
  // lingers for the supervisor's life. Hidden panes (focus-only) are
  // NOT released — they come back on restore. Fire-and-forget: the
  // pane document also releases on unmount, and DELETE is idempotent.
  function releaseIfOrphaned(oldKey, nextPanes) {
    if (!oldKey || !sessionOf(oldKey)) return;
    if (nextPanes.includes(oldKey)) return;
    try { releaseSessionPane(workspaceOf(oldKey), sessionOf(oldKey)).catch(() => {}); } catch {}
  }
  function close(id) {
    if (panes.length <= 1) return;
    focus = focusAfterClose(panes, id, focus);
    panes = closePane(panes, id);
    hiddenPanes = hiddenPanes.filter((k) => k !== id);
    releaseIfOrphaned(id, panes);
    syncUrl();
  }
  let archiveHome = $state('');
  function archiveSession(key) {
    if (hiddenPanes.includes(key)) {
      hiddenPanes = hiddenPanes.filter((pane) => pane !== key);
      releaseIfOrphaned(key, panes);
    }
    if (!panes.includes(key)) return;
    if (panes.length > 1) {
      close(key);
      return;
    }
    archiveHome = workspaceOf(key);
    openWorkspace(archiveHome);
    panes = panes.filter((pane) => pane !== key);
    releaseIfOrphaned(key, panes);
    syncUrl();
  }
  function move(id, dir) { panes = movePane(panes, id, dir); syncUrl(); }
  function focusOnly(id) {
    if (panes.length > 1) hiddenPanes = panes.filter((k) => k !== id);
    panes = [id]; focus = id; syncUrl();
  }
  function restorePanes() {
    const merged = [...panes];
    for (const k of hiddenPanes) if (!merged.includes(k) && merged.length < 6) merged.push(k);
    const left = hiddenPanes.filter((k) => !merged.includes(k));
    panes = merged; hiddenPanes = left;
    if (left.length) banner = 'Deck is full — some hidden panes could not be restored (6 panes max).';
    syncUrl();
  }

  // --- pane menu (Focus only, Move left/right, Close pane) ---
  let paneMenu = $state(null); // { key, i, top, left, trigger, positioned? }
  function openPaneMenu(key, i, event) {
    const rect = event.currentTarget.getBoundingClientRect();
    // One floating menu at a time across the deck: a pane menu closes any
    // sidebar menu (the sidebar listens for pieweb-close-menus).
    window.dispatchEvent(new CustomEvent('pieweb-close-menus'));
    // Right-align the menu to its trigger (the ⋯ button at the pane
    // header's right edge); the effect below re-measures the real width
    // and clamps it into the viewport.
    paneMenu = { key, i, trigger: event.currentTarget, top: Math.min(rect.bottom + 6, window.innerHeight - 40), left: Math.min(rect.right - 204, window.innerWidth - 212) };
  }
  let paneMenuEl = $state(null);
  function closePaneMenu(restoreFocus = true) {
    if (paneMenu && restoreFocus) paneMenu.trigger?.focus?.();
    paneMenu = null;
  }
  $effect(() => {
    if (paneMenu) requestAnimationFrame(() => {
      document.querySelector('.menu [role="menuitem"]:not(:disabled)')?.focus();
      if (!paneMenu.positioned && paneMenu.trigger && paneMenuEl) {
        const rect = paneMenu.trigger.getBoundingClientRect();
        const { top, left } = clampMenuRect({
          trigger: rect, width: paneMenuEl.offsetWidth, height: paneMenuEl.offsetHeight,
          viewport: { width: window.innerWidth, height: window.innerHeight }, align: 'right'
        });
        paneMenu = { ...paneMenu, top, left, positioned: true };
      }
    });
  });
  // A sidebar menu likewise closes any pane menu (the sidebar broadcasts
  // pieweb-sidebar-menu-opened when it opens one).
  $effect(() => {
    const onSidebarMenu = () => closePaneMenu(false);
    window.addEventListener('pieweb-sidebar-menu-opened', onSidebarMenu);
    return () => window.removeEventListener('pieweb-sidebar-menu-opened', onSidebarMenu);
  });
  function onWindowClick(e) {
    if (paneMenu && !e.target.closest('.menu') && !e.target.closest('[data-menu-trigger]')) closePaneMenu(false);
  }
  function onPaneMenuKey(e) {
    const items = [...document.querySelectorAll('.menu [role="menuitem"]:not(:disabled)')];
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); closePaneMenu(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1) % items.length]?.focus(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); return; }
    if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); return; }
    if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); return; }
    if (e.key === 'Tab') closePaneMenu(false);
  }

  // --- drag reorder + session drop ---
  let dragIndex = $state(null);
  let paneGrid = $state(null);
  let paneDrag = null;
  let moveAnnouncement = $state('');
  let dropIndex = $state(null);
  let dropAfter = $state(false);
  let sidebarDrag = $state(false);
  let sessionDropTarget = $state(null);
  const newPaneDrop = 'new';
  $effect(() => {
    window.addEventListener('dragend', onDragEnd);
    return () => window.removeEventListener('dragend', onDragEnd);
  });
  // Deck reflow FLIP: when the pane set / column count / stacked
  // layout changes, surviving panes glide from their old geometry to the
  // new one over 120ms ease instead of snapping. Grid layout math is
  // untouched — the invert transform is visual only and is removed when
  // the play ends. Skipped entirely under Reduce motion (app setting or
  // OS) and while a pane drag is live (the drag owns pane geometry).
  let prevPaneRects = new Map();
  $effect(() => {
    const keys = [...panes];
    void columns; void stacked; // reflow triggers beyond the pane set
    if (!paneGrid) { prevPaneRects = new Map(); return; }
    const els = new Map();
    for (const el of paneGrid.querySelectorAll(':scope > .pane')) {
      const key = el.querySelector('iframe[data-pane]')?.dataset.pane;
      if (key) els.set(key, el);
    }
    const nextRects = new Map(keys.filter((k) => els.has(k)).map((k) => [k, els.get(k).getBoundingClientRect()]));
    const allowed = untrack(() => motionAllowed({
      reduceMotionSetting: settings.reduceMotion,
      osPrefersReduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    })) && untrack(() => dragIndex) === null;
    if (allowed && prevPaneRects.size) {
      for (const key of keys) {
        const el = els.get(key);
        const rect = nextRects.get(key);
        const inv = el && rect ? flipInvert(prevPaneRects.get(key), rect) : null;
        if (!inv) continue;
        el.style.transformOrigin = '0 0';
        el.style.transition = 'none';
        el.style.transform = flipTransform(inv);
        void el.offsetWidth; // commit the invert before playing
        el.style.transition = 'transform 120ms ease';
        el.style.transform = '';
        const done = () => { el.style.transition = ''; el.style.transformOrigin = ''; el.removeEventListener('transitionend', done); };
        el.addEventListener('transitionend', done);
        setTimeout(done, 200); // backstop if transitionend never fires
      }
    }
    prevPaneRects = nextRects;
  });

  function hasSidebarDrag(e) {
    return [...(e.dataTransfer?.types || [])].includes('application/x-pieweb-session');
  }
  function readSidebarDrag(e) {
    try {
      const data = JSON.parse(e.dataTransfer.getData('application/x-pieweb-session'));
      return typeof data?.workspaceId === 'string' && data.workspaceId && typeof data.sessionId === 'string' ? data : null;
    } catch { return null; }
  }
  function startSidebarDrag() {
    // Suppress iframe hit-testing before the pointer enters the deck.
    sidebarDrag = true;
  }
  function startPaneDrag(e, key) {
    if (paneDrag || !e.isPrimary || e.button !== 0) return;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    paneDrag = { pointerId: e.pointerId, key, handle, x: e.clientX, y: e.clientY };
  }
  function updatePaneDrag(e) {
    if (e.pointerId !== paneDrag?.pointerId) return;
    const dx = e.clientX - paneDrag.x;
    const dy = e.clientY - paneDrag.y;
    if (dragIndex === null && Math.hypot(dx, dy) < 8) return;
    const from = panes.indexOf(paneDrag.key);
    if (from < 0 || !paneGrid) return;
    dragIndex = from;
    dropIndex = null;
    const bounds = paneGrid.getBoundingClientRect();
    const { clientX: x, clientY: y } = e;
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return;
    const rects = [...paneGrid.children].map((pane) => pane.getBoundingClientRect());
    const target = rects.findIndex((rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
    if (target >= 0 && target !== from) {
      dropIndex = target;
      dropAfter = y >= (rects[target].top + rects[target].bottom) / 2;
    } else if (!stacked && columns > 1 && Math.abs(dy) >= 32 && Math.abs(dy) > Math.abs(dx)) {
      // Straight-down drags stay in the source column before it is stacked.
      dropIndex = dy > 0 ? panes.length - 1 : 0;
      dropAfter = dy > 0;
    }
  }
  function finishPaneDrag(e) {
    if (e.pointerId !== paneDrag?.pointerId) return;
    updatePaneDrag(e);
    const { key } = paneDrag;
    const from = dragIndex;
    const target = dropIndex;
    const after = dropAfter;
    cancelPaneDrag();
    if (from === null || target === null) return;
    const to = target === from ? from : target + Number(after) - Number(from < target);
    if (to !== from) panes = reorderPane(panes, from, to);
    stacked = true;
    syncUrl();
    moveAnnouncement = paneName(key) + ' is pane ' + (to + 1) + ' of ' + panes.length + ' in the vertical stack.';
    tick().then(() => paneGrid?.children[to]?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }
  function cancelPaneDrag(e) {
    if (!paneDrag || (e && e.pointerId !== paneDrag.pointerId)) return;
    const { handle, pointerId } = paneDrag;
    paneDrag = null;
    dragIndex = null;
    dropIndex = null;
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
  }
  function onDragOverPane(i) {
    return (e) => {
      if (hasSidebarDrag(e)) {
        e.preventDefault(); e.stopPropagation();
        sessionDropTarget = panes.length === 1 ? newPaneDrop : i;
      }
    };
  }
  function onDropPane(i) {
    return (e) => {
      const item = readSidebarDrag(e);
      if (item) {
        e.preventDefault(); e.stopPropagation();
        if (panes.length < 2 || !item.sessionId) openSidebarDrop(item);
        else {
          const key = paneKey(item.workspaceId, item.sessionId);
          if (panes.includes(key) && panes[i] !== key) banner = 'That session is already open in another pane.';
          else openSession(item.workspaceId, item.sessionId, 'focused', panes[i]);
        }
        onDragEnd();
        return;
      }
    };
  }
  function onDragEnd() { sidebarDrag = false; sessionDropTarget = null; }
  function onDragOverDeck(e) {
    if (!hasSidebarDrag(e)) return;
    e.preventDefault();
    sessionDropTarget = newPaneDrop;
  }
  function openSidebarDrop(item) {
    if (item.sessionId) openSession(item.workspaceId, item.sessionId, 'new-pane');
    else openWorkspace(item.workspaceId);
  }
  function onDropDeck(e) {
    const item = readSidebarDrag(e);
    if (!item) return;
    e.preventDefault();
    openSidebarDrop(item);
    onDragEnd();
  }
  function onKeyGrip(e, id) {
    if (e.key === 'Escape') return;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') stacked = true;
      move(id, e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1);
    }
  }
  function focusPane(key) {
    focus = key; syncUrl();
    // Tell the newly focused pane to re-read its state — its
    // worker reloads the session file on /api/state when another worker
    // appended to it, so a background pane comes back fresh.
    const iframe = document.querySelector(`iframe[data-pane="${CSS.escape(key)}"]`);
    iframe?.contentWindow?.postMessage({ type: 'pieweb-pane-focused' }, location.origin);
  }
</script>

<svelte:window onclick={onWindowClick} onkeydown={(e) => { if (e.key === 'Escape') { if (paneDrag) cancelPaneDrag(); else if (sheetOpen) sheetOpen = false; else if (paneMenu) closePaneMenu(); } }} />

{#if isPaneDoc}
  <PaneDocument workspaceId={paneWorkspace} paneIndex={paneIndex} />
{:else}
  <div class="deck-layout" style:--sidebar-width="{settings.sidebarCollapsed ? 60 : settings.sidebarWidth}px">
    <div class="mobile-bar">
      <span class="mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><use href={piIcon + '#pi'} width="48" height="48" /></svg></span>
      <button class="switcher" aria-label="Switch workspace" title={currentName} aria-expanded={sheetOpen} onclick={() => (sheetOpen = true)}>
        <span class="folder-ico" aria-hidden="true"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg></span><span class="switcher-name">{currentName}</span><svg class="disclosure-chevron" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
      </button>
    </div>
    <Sidebar
      {panes}
      {focus}
      onOpen={openWorkspace}
      onOpenSession={openSession}
      onFocusOnly={focusOnly}
      onClosePane={close}
      onArchiveSession={archiveSession}
      onSidebarDragStart={startSidebarDrag}
      collapsed={settings.sidebarCollapsed}
      onToggleCollapse={() => settings.update({ sidebarCollapsed: !settings.sidebarCollapsed })}
      sidebarWidth={settings.sidebarWidth}
      onResizeWidth={(w) => settings.update({ sidebarWidth: w })}
      onOpenView={openView}
      titleOverrides={renamedTitles}
      homeActive={homeActive}
    />
    <main class="deck" ondragover={onDragOverDeck} ondrop={onDropDeck}>
      {#if banner}
        <div class="banner" role="alert">{banner} <button onclick={() => (banner = '')}>Dismiss</button></div>
      {/if}
      {#if missing.length && !missingDismissed}
        <div class="banner" role="alert">A workspace in this link is no longer registered. <button onclick={() => (missingDismissed = true)}>Dismiss</button></div>
      {/if}
      {#if hiddenPanes.length}
        <div class="banner info" role="status">Showing one pane — {hiddenPanes.length} {hiddenPanes.length === 1 ? 'pane' : 'panes'} hidden.
          <button onclick={restorePanes}>Restore panes</button>
          <button onclick={() => (hiddenPanes = [])}>Dismiss</button>
        </div>
      {/if}
      {#if sseDown}
        <div class="banner" role="alert">Live updates disconnected — reconnecting. <button onclick={() => (sseDown = false)}>Dismiss</button></div>
      {/if}
      {#if panes.length === 0}
        <div class="empty-deck">
          <h1>Choose a workspace</h1>
          <p>Open a saved directory or add a project to start working.</p>
        </div>
      {:else}
        <div class="pane-grid" bind:this={paneGrid} class:grabbing={dragIndex !== null} class:stacked={stacked && panes.length > 1} class:suppress-pointer={dragIndex !== null || sidebarDrag} style:grid-template-columns="repeat({columns}, 1fr)">
          {#each panes as key, i (key)}
            <!-- svelte-ignore a11y_no_noninteractive_element_interactions: pane click only focuses the pane; keyboard focus/move is via the grip button and Enter on the pane -->
            <section
              class="pane"
              class:focused={focus === key}
              class:dragging={dragIndex === i}
              class:drop-target={sessionDropTarget === i}
              aria-label="Pane {paneName(key)}"
              onclick={() => focusPane(key)}
              onkeydown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); focusPane(key); } }}
              ondragover={onDragOverPane(i)}
              ondrop={onDropPane(i)}
            >
              {#if panes.length > 1}
                <header class="pane-header">
                  <span
                    class="grip" role="button" tabindex="0"
                    aria-label="Drag to stack pane {paneName(key)}" title="Drag down or onto another pane to stack"
                    onpointerdown={(e) => startPaneDrag(e, key)} onpointermove={updatePaneDrag} onpointerup={finishPaneDrag}
                    onpointercancel={cancelPaneDrag} onlostpointercapture={cancelPaneDrag} onkeydown={(e) => onKeyGrip(e, key)}
                  ><svg width="8" height="14" viewBox="0 0 8 14" aria-hidden="true"><circle cx="2" cy="2" r="1.4" fill="currentColor" /><circle cx="6" cy="2" r="1.4" fill="currentColor" /><circle cx="2" cy="7" r="1.4" fill="currentColor" /><circle cx="6" cy="7" r="1.4" fill="currentColor" /><circle cx="2" cy="12" r="1.4" fill="currentColor" /><circle cx="6" cy="12" r="1.4" fill="currentColor" /></svg></span>
                  <span class="pane-name" title={`${paneName(key)}${sessionOf(key) ? ` · ${sessionOf(key)}` : ''}`}>{paneName(key)}{sessionOf(key) ? ` · ${sessionOf(key)}` : ''}</span>
                  <button class="text-btn" onclick={(e) => { e.stopPropagation(); focusOnly(key); }}>Focus only</button>
                  <button class="text-btn" data-menu-trigger aria-label="Pane actions for {paneName(key)}" aria-haspopup="menu" aria-expanded={paneMenu?.key === key}
                    onclick={(e) => { e.stopPropagation(); openPaneMenu(key, i, e); }}>⋯</button>
                </header>
              {/if}
              {#if dropIndex === i}
                <div class="drop-line" class:after={dropAfter} aria-hidden="true"></div>
              {/if}
              <iframe data-pane={key} title="Workspace {paneName(key)}" onload={(e) => { if (archiveHome === key) { e.currentTarget.contentWindow?.postMessage({ type: 'pieweb-open-view', view: 'home' }, location.origin); archiveHome = ''; } }} src={`/?workspace=${encodeURIComponent(workspaceOf(key))}&pane=${i}${sessionOf(key) ? `&session=${encodeURIComponent(sessionOf(key))}` : ''}`}></iframe>
            </section>
          {/each}
        </div>
      {/if}
      <span class="sr-only" role="status">{moveAnnouncement}</span>
      {#if sidebarDrag}
        <div class="pane-drop-zone" class:ready={sessionDropTarget === newPaneDrop} role="status" ondragover={onDragOverDeck}>
          {panes.length >= 6 ? 'Deck is full' : 'Drop to open a new pane'}
        </div>
      {/if}
    </main>
  </div>

  {#if sheetOpen}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: backdrop click closes the sheet; keyboard users use Escape or the Close button -->
    <div class="sheet-backdrop" class:drag-through={sidebarDrag} onclick={(e) => { if (e.target === e.currentTarget) sheetOpen = false; }}>
      <div class="sheet" role="dialog" aria-modal="true" aria-label="Navigation">
        <Sidebar
          {panes}
          {focus}
          onOpen={openWorkspace}
          onOpenSession={openSession}
          onFocusOnly={focusOnly}
          onClosePane={close}
          onArchiveSession={archiveSession}
          onSidebarDragStart={startSidebarDrag}
          collapsed={false}
          onToggleCollapse={() => {}}
          sidebarWidth={340}
          onResizeWidth={() => {}}
          onOpenView={openView}
          titleOverrides={renamedTitles}
          homeActive={homeActive}
        />
        <button class="sheet-close" onclick={() => (sheetOpen = false)}>Close</button>
      </div>
    </div>
  {/if}

  {#if piView}
    <dialog class="pi-dialog" bind:this={piDialog} aria-labelledby="pi-dialog-title" onclose={() => (piView = '')}>
      <div class="pi-dialog-shell">
        <header class="pi-dialog-head">
          <strong id="pi-dialog-title">{piView === 'extensions' ? 'Extensions' : 'Pi'}{piWorkspaceName ? ' · ' + piWorkspaceName : ''}</strong>
          <button class="pi-close" aria-label="Close Pi dialog" onclick={() => piDialog.close()}>
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
          </button>
        </header>
        {#if !piWorkspaceId}
          <p class="pi-no-workspace">Add a directory to manage Pi resources.</p>
        {:else if piView === 'extensions'}
          <Extensions workspaceId={piWorkspaceId} sessionId={piSessionId} onBack={() => (piView = 'pi')} />
        {:else if piView === 'packages'}
          <Packages workspaceId={piWorkspaceId} sessionId={piSessionId} onBack={() => (piView = 'pi')} />
        {:else}
          <PiPanel workspaceId={piWorkspaceId} sessionId={piSessionId} onBack={() => piDialog.close()} onNavigate={navigatePi}
            onSessionSaved={() => refreshSavedSessions(piWorkspaceId)} onOpenSession={(id) => { openSession(piWorkspaceId, id); piDialog.close(); }} />
        {/if}
      </div>
    </dialog>
  {/if}

  {#if paneMenu}
    <div class="menu" role="menu" tabindex="-1" bind:this={paneMenuEl} style="top:{paneMenu.top}px; left:{paneMenu.left}px" onkeydown={onPaneMenuKey}>
      <button class="menu-item" role="menuitem" onclick={() => { focusOnly(paneMenu.key); closePaneMenu(false); }}>Focus only</button>
      <button class="menu-item" role="menuitem" onclick={() => { stacked = !stacked; syncUrl(); closePaneMenu(false); }}>{stacked ? 'Arrange side by side' : 'Stack vertically'}</button>
      <button class="menu-item" role="menuitem" disabled={paneMenu.i === 0} onclick={() => { move(paneMenu.key, -1); closePaneMenu(false); }}>{stacked ? 'Move up' : 'Move left'}</button>
      <button class="menu-item" role="menuitem" disabled={paneMenu.i === panes.length - 1} onclick={() => { move(paneMenu.key, 1); closePaneMenu(false); }}>{stacked ? 'Move down' : 'Move right'}</button>
      <div class="menu-sep" role="separator"></div>
      <button class="menu-item danger" role="menuitem" disabled={panes.length <= 1} onclick={() => { close(paneMenu.key); closePaneMenu(false); }}>Close pane</button>
    </div>
  {/if}
{/if}

<style>
  .pi-dialog { width: min(760px, calc(100% - 24px)); max-height: calc(100% - 24px); padding: 0; color: var(--fg); background: var(--bg); border: 1px solid var(--border-strong); border-radius: 11px; }
  .pi-dialog::backdrop { background: rgb(0 0 0 / .58); }
  .pi-dialog-shell { display: flex; flex-direction: column; height: min(715px, calc(100dvh - 26px)); }
  .pi-dialog-head { min-height: 39px; flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 10px 0 13px; background: var(--rail); border-bottom: 1px solid var(--border); }
  .pi-dialog-head strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
  .pi-close { width: 26px; height: 26px; padding: 0; display: grid; place-items: center; flex: none; border-radius: 5px; color: var(--muted); }
  .pi-close:hover { background: var(--hover); color: var(--fg-bright); }
  .pi-no-workspace { padding: 0 16px; color: var(--muted); }
  .deck-layout { display: flex; height: 100%; }
  .mobile-bar { display: none; }
  .deck { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; background: var(--bg); }
  .banner { background: color-mix(in srgb, var(--error) 12%, transparent); border: 1px solid var(--error); color: var(--error); padding: 8px 12px; border-radius: 7px; margin: 8px 8px 0; display: flex; gap: 12px; justify-content: space-between; align-items: center; }
  .banner.info { background: var(--surface); border-color: var(--border-strong); color: var(--fg); }
  .banner button { color: var(--link); text-decoration: underline; flex: none; }
  .empty-deck { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
  .empty-deck h1 { font-size: 24px; color: var(--fg-bright); margin: 0 0 8px; }
  .empty-deck p { color: var(--muted); margin: 0; }
  .pane-grid { flex: 1; min-height: 0; display: grid; gap: 1px; background: var(--border); }
  .pane-grid.stacked { grid-auto-rows: minmax(320px, 1fr); overflow-y: auto; }
  .pane-grid.suppress-pointer iframe { pointer-events: none; }
  .pane-drop-zone { position: absolute; z-index: 4; inset: auto 8px 8px; min-height: 52px; padding: 8px; display: grid; place-items: center; border: 1px dashed var(--border-strong); border-radius: 8px; background: var(--surface-elevated); color: var(--fg-bright); }
  .pane-drop-zone.ready { border-color: var(--accent); background: var(--selected); }
  .sheet-backdrop.drag-through { pointer-events: none; opacity: 0; }
  .pane { position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--bg); transition: opacity 120ms ease; }
  .pane.focused { outline: 2px solid var(--focus); outline-offset: -2px; }
  .pane.dragging { opacity: .55; }
  .pane.drop-target { outline: 2px solid var(--accent); outline-offset: -2px; }
  .pane iframe { flex: 1; width: 100%; min-height: 0; border: none; background: var(--bg); }
  .pane-header { height: 32px; display: flex; align-items: center; gap: 8px; padding: 0 8px; background: var(--rail); border-bottom: 1px solid var(--border); flex: none; }
  .pane-header :focus-visible { outline-offset: -2px; }
  .grip { cursor: grab; color: var(--muted); display: grid; place-items: center; width: 24px; align-self: stretch; flex: none; touch-action: none; -webkit-user-select: none; user-select: none; }
  .pane-grid.grabbing, .pane-grid.grabbing * { cursor: grabbing; }
  .grip svg { pointer-events: none; }
  .pane-name { flex: 1; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .text-btn { font-size: 12px; color: var(--muted); padding: 2px 6px; border-radius: 5px; min-height: 24px; }
  .text-btn:hover { background: var(--hover); color: var(--fg); }
  .drop-line { position: absolute; inset: 0 0 auto; height: 3px; background: var(--accent); z-index: 2; pointer-events: none; }
  .drop-line.after { inset: auto 0 0; }
  .sheet-backdrop { position: fixed; inset: 0; z-index: 50; background: rgba(0, 0, 0, .5); }
  .sheet { position: absolute; left: 0; top: 0; bottom: 0; width: 340px; max-width: 85vw; background: var(--rail); display: flex; flex-direction: column; }
  .sheet :global(.sidebar) { display: flex !important; width: 340px !important; max-width: 85vw; height: 100%; border-right: 1px solid var(--border); }
  .sheet-close { margin: 8px; border: 1px solid var(--border-strong); border-radius: 6px; padding: 8px; }
  .sheet-close:hover { background: var(--hover); }
  @media (max-width: 1100px) {
    .deck-layout { flex-direction: column; }
    .mobile-bar { display: flex; align-items: center; gap: 8px; height: 48px; padding: 0 12px; background: var(--rail); border-bottom: 1px solid var(--border); flex: none; }
    .mobile-bar .mark { color: var(--fg-bright); display: flex; }
    .switcher { display: flex; align-items: center; gap: 8px; height: 44px; padding: 0 8px; border-radius: 6px; font-size: 13px; }
    .switcher .folder-ico { display: flex; color: var(--muted); }
    .switcher:hover { background: var(--hover); }
    .switcher-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40vw; }
  }
  @media (max-width: 700px) {
    .pane-grid { grid-template-columns: 1fr !important; overflow-y: auto; }
    .pane-grid.stacked { grid-auto-rows: minmax(480px, 1fr); }
    .pane { min-height: 480px; }
    .pane-header { height: 44px; }
    .text-btn { min-height: 44px; min-width: 44px; }
  }
</style>
