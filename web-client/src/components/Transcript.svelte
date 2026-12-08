<script>
  import ActivityGroup from './ActivityGroup.svelte';
  import DiffView from './DiffView.svelte';
  import ChangedFiles from './ChangedFiles.svelte';
  import { renderMarkdown } from '../lib/markdown.js';
  import { modelLabel } from '../lib/api.js';
  import { settings } from '../lib/settings-store.svelte.js';
  import {
    groupTranscript, userTurns, shouldShowScrollPill, SCROLL_PILL_THRESHOLD_PX
  } from '../lib/transcript.js';

  // Transcript: chat header and message list.
  //
  // Session snapshot shape (backend-provided; rendering tolerates
  // missing fields — empty/demo states render without a live LLM turn):
  //   session = { id, title, model, thinking, cwd, workspaceName,
  //     streaming, error, forkedFrom: { id, title },
  //     messages: [ { id, role: 'user'|'assistant'|'tool'|'system',
  //       kind, text, thinking, tools: [toolCall], diffs: [diff],
  //       images: [url], createdAt, model, tokensPerSec, durationMs,
  //       estimated: bool, error } ] }
  //   toolCall = { id, name, status, summary, command, args, output,
  //     error, durationMs, path, images, nested, script, cost }
  //   diff = { path, status, additions, deletions, unified, hunks }
  let {
    session = null, loading = false, workspaceName = '', cwd = '',
    error = '', activityPresentation = 'focused',
    onRename = null, onNewChat = null, onEditMessage = null,
    onOpenFile = null, onToggleSidebar = null, onHome = null,
    onOpenContextInspector = null, onOpenSession = null,
    // Live streaming text for the in-flight assistant message
    // (PaneDocument accumulates message_update textDelta frames). Rendered
    // as a trailing assistant turn until the turn-end snapshot absorbs
    // it — never merged into `messages`, so the snapshot stays the sole
    // source of truth for the transcript itself.
    streamingText = ''
  } = $props();

  let container = $state(null);
  let stickToBottom = $state(true);
  let showPill = $state(false);
  let titleEditing = $state(false);
  let titleDraft = $state('');
  let titleInput = $state(null);
  let localTitle = $state(null);
  let openMenu = $state(null); // 'export' | 'more' | null
  let exportBtn = $state(null);
  let moreBtn = $state(null);
  let searchOpen = $state(false);
  let searchQuery = $state('');
  let searchIndex = $state(0);
  let copiedId = $state('');
  let editingId = $state(null);
  let editDraft = $state('');
  let localEdits = $state({});
  let pres = $state(
    (() => { try { return localStorage.getItem('pieweb:activity-presentation') || activityPresentation; } catch { return activityPresentation; } })()
  );
  let turnIdx = $state(0);

  const messages = $derived((session?.messages || []).map((m) => (localEdits[m.id] ? { ...m, text: localEdits[m.id] } : m)));
  const units = $derived(groupTranscript(messages));
  const turns = $derived(userTurns(messages));
  const allDiffs = $derived(messages.flatMap((m) => m.diffs || []));
  const title = $derived(localTitle ?? session?.title ?? workspaceName ?? 'Untitled session');
  const bookmarks = $state([]);
  const bookmarkKey = $derived(`pieweb:bookmarks:${session?.id || ''}`);

  // Bookmarks persist per session in browser storage.
  $effect(() => {
    try {
      const raw = localStorage.getItem(bookmarkKey);
      bookmarks.length = 0;
      if (raw) bookmarks.push(...JSON.parse(raw));
    } catch { /* storage unavailable — bookmarks stay in memory */ }
  });
  function saveBookmarks() {
    try { localStorage.setItem(bookmarkKey, JSON.stringify(bookmarks)); } catch {}
  }
  function toggleBookmark(id) {
    const i = bookmarks.indexOf(id);
    if (i >= 0) bookmarks.splice(i, 1); else bookmarks.push(id);
    saveBookmarks();
  }

  const searchMatches = $derived(
    searchQuery.trim()
      ? messages.filter((m) => (m.text || '').toLowerCase().includes(searchQuery.toLowerCase())).map((m) => m.id)
      : []
  );

  function scrollToBottom(smooth = false) {
    if (!container) return;
    // Smooth scrolling is a setting, not a constant: the
    // scroll pill and turn/search jumps animate only when Smooth
    // scrolling is on AND Reduce motion is off. Previously both call
    // sites hardcoded 'smooth', so jumps animated even with Reduce
    // motion on or Smooth scrolling off (the setting was stored but
    // never read anywhere).
    container.scrollTo({ top: container.scrollHeight, behavior: smooth && smoothScrollEnabled() ? 'smooth' : 'auto' });
  }

  function smoothScrollEnabled() {
    return settings.smoothScrolling !== false && settings.reduceMotion !== true;
  }
  function onScroll() {
    if (!container) return;
    const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
    showPill = shouldShowScrollPill(dist);
    stickToBottom = dist <= SCROLL_PILL_THRESHOLD_PX;
  }
  // New output never steals scroll while the user is reading; only
  // follow the bottom when already pinned there. Streaming text counts as
  // new output, so the view follows a live turn the same way.
  $effect(() => {
    void messages.length;
    void streamingText;
    if (stickToBottom) scrollToBottom(false);
  });
  $effect(() => {
    // On open, scroll to bottom.
    if (container && session) scrollToBottom(false);
  });

  function scrollToMessage(id) {
    const el = container?.querySelector(`[data-msg="${id}"]`);
    if (el) el.scrollIntoView({ block: 'start', behavior: smoothScrollEnabled() ? 'smooth' : 'auto' });
  }
  function jumpTurn(dir) {
    if (!turns.length) return;
    turnIdx = Math.min(turns.length - 1, Math.max(0, turnIdx + dir));
    scrollToMessage(turns[turnIdx].message.id);
  }
  function jumpSearch(dir) {
    if (!searchMatches.length) return;
    searchIndex = (searchIndex + dir + searchMatches.length) % searchMatches.length;
    scrollToMessage(searchMatches[searchIndex]);
  }

  async function copyText(text, id) {
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch {} ta.remove();
    }
    copiedId = id;
    setTimeout(() => { copiedId = ''; }, 1500);
  }
  // Fenced-code shell copy buttons are rendered by the markdown renderer
  // (plain HTML), so copy is handled by delegation on the container.
  function onTranscriptClick(e) {
    const btn = e.target.closest?.('[data-copy-code]');
    if (!btn) return;
    const code = btn.closest('.code-shell')?.querySelector('pre code')?.textContent ?? '';
    copyText(code, 'code');
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  }

  // Clicking the session title opens the rename input: focus it (and select
  // the current title) so typing lands in the input without a second click.
  // Without this, focus stays on <body> after the title button unmounts and
  // the user's keystrokes go nowhere.
  $effect(() => {
    if (titleEditing && titleInput) {
      titleInput.focus();
      try { titleInput.select(); } catch {}
    }
  });

  function commitRename() {
    const next = titleDraft.trim();
    titleEditing = false;
    if (next && next !== title) {
      localTitle = next;
      onRename?.(next);
    }
  }
  // Blur commits ONLY while still editing. Escape sets titleEditing=false in
  // the keydown handler, but removing the focused input fires blur afterwards
  // — without this guard the blur would commit the cancelled draft
  // (Escape would leave the cancelled text as the title).
  function blurRename() {
    if (titleEditing) commitRename();
  }
  function saveEdit(id) {
    localEdits = { ...localEdits, [id]: editDraft };
    editingId = null;
    onEditMessage?.(id, editDraft);
  }
  function download(filename, text, mime) {
    const blob = new Blob([text], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function exportChat() {
    const lines = messages.map((m) => {
      if (m.role === 'user') return `## User\n\n${m.text || ''}`;
      if (m.role === 'assistant') {
        const tools = (m.tools || []).map((t) => `- ${t.name || 'tool'}: ${t.summary || t.status || ''}`).join('\n');
        return `## Assistant\n\n${m.text || ''}${tools ? `\n\n${tools}` : ''}`;
      }
      return '';
    }).filter(Boolean);
    const date = new Date().toISOString().slice(0, 10);
    download(`Pieweb-chat-${date}.md`, `# ${title}\n\n${lines.join('\n\n')}\n`, 'text/markdown');
  }
  function exportReport() {
    const date = new Date().toISOString().slice(0, 10);
    download(`Pieweb-chat-${date}.json`, JSON.stringify(session, null, 2), 'application/json');
  }
  function formatTime(ts) {
    if (!ts) return '';
    try { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
  }
  function cycleBookmarks() {
    if (!bookmarks.length) return;
    const next = bookmarks.find((id) => messages.some((m) => m.id === id));
    if (next) scrollToMessage(next);
  }
  // Header menus (shared keyboard rules): focus the first item on open,
  // arrows cycle, Home/End jump. A click into another pane closes the
  // menu (deck broadcasts pieweb-pane-blur).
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
    if (openMenu) {
      requestAnimationFrame(() => {
        document.querySelector('.chat-header .menu [role="menuitem"]:not(:disabled)')?.focus();
      });
    }
  });
  $effect(() => {
    const onPaneBlur = () => { openMenu = null; };
    window.addEventListener('pieweb-pane-blur', onPaneBlur);
    return () => window.removeEventListener('pieweb-pane-blur', onPaneBlur);
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); searchOpen = true; }
    if (e.key === 'Escape') {
      if (openMenu) {
        // Escape closes the menu and returns focus to its trigger.
        const trigger = openMenu === 'export' ? exportBtn : moreBtn;
        openMenu = null;
        trigger?.focus?.();
      }
      if (searchOpen) searchOpen = false;
    }
  }}
  onclick={(e) => { if (openMenu && !e.target.closest?.('.menu-wrap')) openMenu = null; }}
/>

<div class="chat">
  <header class="chat-header">
    <div class="head-left">
      {#if onToggleSidebar}<button type="button" class="icon-btn" aria-label="Toggle sidebar" onclick={onToggleSidebar}>☰</button>{/if}
      <button type="button" class="icon-btn" aria-label="Home" onclick={() => onHome?.()}>⌂</button>
      <button type="button" class="icon-btn" aria-label="Back" onclick={() => history.back()}>←</button>
      <button type="button" class="icon-btn" aria-label="Forward" onclick={() => history.forward()}>→</button>
      {#if titleEditing}
        <input
          class="title-input" value={titleDraft} aria-label="Session title"
          bind:this={titleInput}
          oninput={(e) => (titleDraft = e.currentTarget.value)}
          onkeydown={(e) => { if (e.key === 'Enter') commitRename(); if (e.key === 'Escape') titleEditing = false; }}
          onblur={blurRename}
        />
      {:else}
        <button type="button" class="session-title" title="{title} — click to rename" onclick={() => { titleDraft = title; titleEditing = true; }}>{title}</button>
      {/if}
      {#if turns.length}
        <span class="turn-pill" role="group" aria-label="Turn navigation">
          <button type="button" aria-label="Previous prompt" disabled={turnIdx <= 0} onclick={() => jumpTurn(-1)}>‹</button>
          <button type="button" class="turn-label" onclick={() => jumpTurn(0)}>Turn {turnIdx + 1}/{turns.length}</button>
          <button type="button" aria-label="Next prompt" disabled={turnIdx >= turns.length - 1} onclick={() => jumpTurn(1)}>›</button>
        </span>
      {/if}
    </div>
    <div class="head-right">
      {#if session?.model}<span class="pill model-pill" title={modelLabel(session.model)}>{modelLabel(session.model)}</span>{/if}
      {#if session?.thinking}<span class="pill" title="Thinking level">{session.thinking}</span>{/if}
      <div class="menu-wrap">
        <button type="button" class="icon-btn" aria-label="Export" aria-haspopup="menu" aria-expanded={openMenu === 'export'} bind:this={exportBtn}
          onclick={() => (openMenu = openMenu === 'export' ? null : 'export')}>⤓</button>
        {#if openMenu === 'export'}
          <div class="menu" role="menu" tabindex="-1" onkeydown={onMenuKeydown}>
            <button type="button" role="menuitem" onclick={() => { openMenu = null; exportChat(); }}>Export chat (.md)</button>
            <button type="button" role="menuitem" onclick={() => { openMenu = null; exportReport(); }}>Export session report (.json)</button>
          </div>
        {/if}
      </div>
      <button type="button" class="icon-btn" aria-label="Search transcript (Ctrl+F)" onclick={() => (searchOpen = !searchOpen)}>⌕</button>
      <button type="button" class="icon-btn" aria-label="Bookmarks ({bookmarks.length})" onclick={cycleBookmarks}>
        ⚑{#if bookmarks.length}<span class="count-badge">{bookmarks.length}</span>{/if}
      </button>
      <div class="menu-wrap">
        <button type="button" class="icon-btn" aria-label="More actions" aria-haspopup="menu" aria-expanded={openMenu === 'more'} bind:this={moreBtn}
          onclick={() => (openMenu = openMenu === 'more' ? null : 'more')}>⋯</button>
        {#if openMenu === 'more'}
          <div class="menu" role="menu" tabindex="-1" onkeydown={onMenuKeydown}>
            <button type="button" role="menuitem" onclick={() => { openMenu = null; onNewChat?.(); }}>New chat</button>
            <button type="button" role="menuitem" onclick={() => { openMenu = null; exportChat(); }}>Export chat</button>
            <button type="button" role="menuitem" disabled title="Clone session needs a live session route (not verified)">Clone session</button>
            <button type="button" role="menuitem" disabled title="Compact context needs a live session route (not verified)">Compact context</button>
            <button type="button" role="menuitem" disabled={!onOpenContextInspector} title={onOpenContextInspector ? 'Open context inspector' : 'Context inspector is in the composer'}>
              Context inspector
            </button>
            <button type="button" role="menuitem" disabled title="Activity presentation is set below">Activity: {pres === 'focused' ? 'Focused' : 'Tool cards'}</button>
            <button type="button" role="menuitem" onclick={() => { pres = pres === 'focused' ? 'card' : 'focused'; try { localStorage.setItem('pieweb:activity-presentation', pres); } catch {} }}>
              Switch activity to {pres === 'focused' ? 'tool cards' : 'focused'}
            </button>
            <button type="button" role="menuitem" disabled title="Pi panel is another worker's area">Pi panel</button>
            <button type="button" role="menuitem" disabled title="Settings is another worker's area">Settings</button>
          </div>
        {/if}
      </div>
    </div>
  </header>

  {#if searchOpen}
    <div class="search-bar" role="search">
      <input type="search" placeholder="Search transcript" aria-label="Search transcript" bind:value={searchQuery}
        onkeydown={(e) => { if (e.key === 'Enter') jumpSearch(e.shiftKey ? -1 : 1); }} />
      <span class="search-count">{searchMatches.length ? `${searchIndex + 1}/${searchMatches.length}` : '0 matches'}</span>
      <button type="button" aria-label="Previous match" onclick={() => jumpSearch(-1)}>↑</button>
      <button type="button" aria-label="Next match" onclick={() => jumpSearch(1)}>↓</button>
      <button type="button" aria-label="Close search" onclick={() => (searchOpen = false)}>✕</button>
    </div>
  {/if}

  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions: the click handler is event delegation for the fenced-code Copy buttons rendered inside markdown HTML; those buttons are real <button>s and keyboard-accessible -->
  <div class="transcript" bind:this={container} onscroll={onScroll} onclick={onTranscriptClick}>
    <div class="column">
      {#if loading}
        <div class="state-block" role="status">
          <span class="spinner" aria-hidden="true"></span>
          <p>Opening chat…</p>
        </div>
      {:else if error}
        <div class="error-banner" role="alert"><span aria-hidden="true">⚠</span> {error}</div>
      {:else if !session}
        <div class="state-block">
          <span class="product-mark" aria-hidden="true">π</span>
          <p class="ws-name">{workspaceName || 'No workspace'}</p>
          {#if cwd}<p class="cwd">{cwd}</p>{/if}
          <p class="muted">Open a session or start a new chat below.</p>
        </div>
      {:else}
        {#if session.forkedFrom}
          <div class="fork-banner">
            Forked from
            <button type="button" class="link-btn" onclick={() => onOpenSession?.(session.forkedFrom.id)}>
              {session.forkedFrom.title || session.forkedFrom.id}
            </button>
          </div>
        {/if}
        {#if session.error}
          <div class="error-banner" role="alert"><span aria-hidden="true">⚠</span> {session.error}</div>
        {/if}
        {#if messages.length === 0}
          <div class="state-block">
            <span class="product-mark" aria-hidden="true">π</span>
            <p class="ws-name">{session.workspaceName || workspaceName || 'Workspace'}</p>
            {#if session.cwd || cwd}<p class="cwd">{session.cwd || cwd}</p>{/if}
          </div>
        {/if}
        {#each units as unit, ui (unit.type + ':' + (unit.message?.id || unit.fromMessage || ui))}
          {#if unit.type === 'user'}
            <div class="user-turn" data-msg={unit.message.id} id="turn-{unit.message.id}">
              {#if editingId === unit.message.id}
                <div class="edit-box">
                  <textarea aria-label="Edit message" bind:value={editDraft} rows="3"></textarea>
                  <div class="edit-actions">
                    <button type="button" class="primary-btn" onclick={() => saveEdit(unit.message.id)}>Save</button>
                    <button type="button" onclick={() => (editingId = null)}>Cancel</button>
                  </div>
                </div>
              {:else}
                <div class="bubble">
                  {#if unit.message.images}
                    <div class="user-images">
                      {#each unit.message.images as img, i (i)}
                        <img src={typeof img === 'string' ? img : img.url} alt="Attached image {i + 1}">
                      {/each}
                    </div>
                  {/if}
                  <p class="user-text">{unit.message.text || ''}</p>
                </div>
                <div class="hover-actions">
                  <button type="button" class="icon-btn sm" aria-label="Edit message" onclick={() => { editingId = unit.message.id; editDraft = unit.message.text || ''; }}>✎ Edit</button>
                  <button type="button" class="icon-btn sm" aria-label="Copy message" onclick={() => copyText(unit.message.text || '', unit.message.id)}>
                    {copiedId === unit.message.id ? 'Copied' : '⧉ Copy'}
                  </button>
                  <button type="button" class="icon-btn sm" aria-label="Bookmark message" aria-pressed={bookmarks.includes(unit.message.id)} onclick={() => toggleBookmark(unit.message.id)}>
                    {bookmarks.includes(unit.message.id) ? '★' : '☆'} Bookmark
                  </button>
                </div>
              {/if}
            </div>
          {:else if unit.type === 'assistant'}
            <article class="assistant-turn" data-msg={unit.message.id}>
              <header class="turn-header">
                {#if unit.message.model}<span>{modelLabel(unit.message.model)}</span>{/if}
                {#if unit.message.createdAt}<span>{formatTime(unit.message.createdAt)}</span>{/if}
                {#if unit.message.tokensPerSec != null}
                  <span class="speed-pill">{unit.message.tokensPerSec} tok/s{#if unit.message.durationMs} · {(unit.message.durationMs / 1000).toFixed(1)}s{/if}{#if unit.message.estimated} · est.{/if}</span>
                {/if}
              </header>
              {#if unit.message.thinking && !(unit.message.tools && unit.message.tools.length)}
                <details class="thinking-card">
                  <summary><span aria-hidden="true">◉</span> Thinking</summary>
                  <pre>{unit.message.thinking}</pre>
                </details>
              {/if}
              {#if unit.message.text}
                <div class="md">{@html renderMarkdown(unit.message.text)}</div>
              {/if}
              {#if unit.message.error}
                <div class="error-banner" role="alert"><span aria-hidden="true">⚠</span> {unit.message.error}</div>
              {/if}
              <footer class="assistant-footer">
                <button type="button" class="icon-btn sm" aria-label="Copy response" onclick={() => copyText(unit.message.text || '', `a-${unit.message.id}`)}>
                  {copiedId === `a-${unit.message.id}` ? 'Copied' : '⧉ Copy'}
                </button>
                <button type="button" class="icon-btn sm" aria-label="Bookmark response" aria-pressed={bookmarks.includes(unit.message.id)} onclick={() => toggleBookmark(unit.message.id)}>
                  {bookmarks.includes(unit.message.id) ? '★' : '☆'} Bookmark
                </button>
              </footer>
            </article>
          {:else if unit.type === 'activity'}
            <ActivityGroup items={unit.items} presentation={pres} onOpenFile={onOpenFile} />
          {:else if unit.type === 'diffs'}
            {#each unit.diffs as d (d.path)}
              <DiffView diff={d} onOpenFile={onOpenFile} />
            {/each}
          {:else if unit.type === 'error'}
            <div class="error-banner" role="alert"><span aria-hidden="true">⚠</span> {unit.message.text || unit.message.error || 'An error occurred.'}</div>
          {/if}
        {/each}
        {#if streamingText}
          <article class="assistant-turn streaming-turn" data-msg="streaming" aria-live="polite">
            <div class="md">{@html renderMarkdown(streamingText)}</div>
            <span class="stream-caret" aria-hidden="true">▍</span>
          </article>
        {/if}
        {#if allDiffs.length >= 2 && !session.streaming}
          <ChangedFiles diffs={allDiffs} onOpenFile={onOpenFile} />
        {/if}
      {/if}
    </div>
  </div>

  {#if showPill}
    <button type="button" class="scroll-pill" aria-label="Scroll to bottom" onclick={() => scrollToBottom(true)}>↓</button>
  {/if}
</div>

<style>
  .chat { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--bg); position: relative; }
  .chat-header {
    height: 47px; flex: none; display: flex; align-items: center; justify-content: space-between;
    gap: 8px; padding: 8px 14px; background: var(--bg); border-bottom: 1px solid var(--border);
  }
  .head-left, .head-right { display: flex; align-items: center; gap: 4px; min-width: 0; }
  .head-left { flex: 1; }
  .icon-btn { min-width: 22px; height: 24px; padding: 0 6px; border-radius: 5px; color: var(--dim); font-size: 13px; position: relative; }
  .icon-btn:hover:not(:disabled) { background: var(--hover); color: var(--fg); }
  .icon-btn:disabled { opacity: .4; }
  .icon-btn.sm { font-size: 11px; height: 22px; }
  .session-title { font-size: 13px; font-weight: 600; color: var(--fg-bright); padding: 2px 6px; border-radius: 5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 320px; }
  .session-title:hover { background: var(--hover); }
  .title-input { font: inherit; font-weight: 600; background: var(--surface); color: var(--fg-bright); border: 1px solid var(--focus); border-radius: 5px; padding: 2px 6px; max-width: 320px; }
  .turn-pill { display: flex; align-items: center; border: 1px solid var(--border-strong); border-radius: 6px; margin-left: 6px; flex: none; }
  .turn-pill button { padding: 2px 6px; font-size: 11px; border-radius: 5px; }
  .turn-pill button:hover:not(:disabled) { background: var(--hover); }
  .turn-label { color: var(--muted); }
  .pill { font-size: 11px; padding: 3px 7px; border: 1px solid var(--border-strong); border-radius: 6px; color: var(--muted); max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .menu-wrap { position: relative; }
  .menu {
    position: absolute; right: 0; top: calc(100% + 6px); z-index: 20; min-width: 200px;
    background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 8px;
    padding: 5px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); display: flex; flex-direction: column;
    max-height: calc(100vh - 100px); overflow-y: auto;
  }
  .menu button { text-align: left; padding: 6px 8px; border-radius: 6px; font-size: 12.5px; }
  .menu button:hover:not(:disabled) { background: var(--hover); }
  .menu button:disabled { opacity: .5; cursor: default; }
  .count-badge { position: absolute; top: -2px; right: -2px; font-size: 9px; background: var(--accent); color: #fff; border-radius: 8px; padding: 0 4px; }
  .search-bar { display: flex; gap: 6px; align-items: center; padding: 6px 14px; border-bottom: 1px solid var(--border); background: var(--surface); flex: none; }
  .search-bar input { flex: 1; background: var(--bg); border: 1px solid var(--border-strong); border-radius: 6px; color: var(--fg); padding: 4px 8px; font: inherit; }
  .search-count { font-size: 11px; color: var(--muted); white-space: nowrap; }
  .search-bar button { padding: 2px 8px; border-radius: 5px; }
  .search-bar button:hover { background: var(--hover); }
  .transcript { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior-y: contain; padding: 18px 24px 24px; scroll-behavior: auto; }
  .column { max-width: 900px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
  .state-block { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 8px; padding: 48px 0; }
  .product-mark { font-size: 32px; color: var(--muted); }
  .ws-name { font-size: 16px; font-weight: 600; color: var(--fg-bright); margin: 0; }
  .cwd { font-family: Consolas, monospace; font-size: 12px; color: var(--dim); margin: 0; }
  .muted { color: var(--muted); margin: 0; }
  .spinner { display: inline-block; width: 20px; height: 20px; border: 2px solid var(--border-strong); border-top-color: var(--accent); border-radius: 50%; animation: spin 900ms linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .fork-banner { background: var(--surface-soft); border: 1px solid var(--border); border-radius: 7px; padding: 6px 10px; font-size: 12px; color: var(--muted); }
  .link-btn { color: var(--link); font-size: 12px; }
  .link-btn:hover { text-decoration: underline; }
  .error-banner { background: color-mix(in srgb, var(--error) 12%, transparent); border: 1px solid color-mix(in srgb, var(--error) 35%, transparent); border-radius: 7px; padding: 8px 12px; font-size: 12.5px; color: var(--error); display: flex; gap: 8px; }
  .user-turn { display: flex; flex-direction: column; align-items: flex-end; }
  .bubble { max-width: min(86%, 680px); background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 8px; padding: 6px 10px; }
  .user-text { margin: 0; color: var(--fg-bright); font-size: 13px; white-space: pre-wrap; overflow-wrap: break-word; }
  .user-images { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; }
  .user-images img { max-width: 160px; max-height: 110px; padding: 2px; border: 1px solid var(--border-strong); border-radius: 7px; }
  .hover-actions { display: flex; gap: 4px; opacity: 0; transition: opacity 120ms ease; margin-top: 2px; }
  .user-turn:hover .hover-actions, .user-turn:focus-within .hover-actions { opacity: 1; }
  .edit-box { width: min(86%, 680px); display: flex; flex-direction: column; gap: 6px; }
  .edit-box textarea { width: 100%; background: var(--surface); border: 1px solid var(--focus); border-radius: 7px; color: var(--fg); padding: 8px; font: inherit; resize: vertical; }
  .edit-actions { display: flex; gap: 8px; justify-content: flex-end; }
  .primary-btn { background: var(--accent); color: #fff; border-radius: 6px; padding: 4px 12px; }
  .assistant-turn { display: flex; flex-direction: column; gap: 10px; }
  .stream-caret { color: var(--accent); animation: caret-blink 1s steps(2) infinite; align-self: flex-start; }
  @keyframes caret-blink { 50% { opacity: 0; } }
  .turn-header { display: flex; gap: 8px; align-items: center; font-size: 10.5px; color: var(--dim); min-height: 14px; }
  .speed-pill { font-family: Consolas, monospace; font-size: 10px; border: 1px solid var(--border); border-radius: 10px; padding: 0 6px; }
  .thinking-card { border: 1px solid var(--border); border-radius: 7px; background: var(--surface-soft); font-size: 12px; color: var(--muted); }
  .thinking-card summary { cursor: pointer; padding: 5px 10px; display: flex; gap: 6px; align-items: center; }
  .thinking-card pre { margin: 0; padding: 8px 10px; font-family: Consolas, monospace; font-size: 12px; white-space: pre-wrap; max-height: 280px; overflow: auto; border-top: 1px solid var(--border); }
  .assistant-footer { display: flex; gap: 4px; justify-content: flex-end; opacity: 0; transition: opacity 120ms ease; }
  .assistant-turn:hover .assistant-footer, .assistant-turn:focus-within .assistant-footer { opacity: 1; }
  .scroll-pill {
    position: absolute; right: 24px; bottom: 14px; width: 34px; height: 34px; border-radius: 50%;
    background: var(--surface-elevated); border: 1px solid var(--border-strong);
    box-shadow: 0 12px 32px rgba(0, 0, 0, .5); font-size: 16px; z-index: 10;
  }
  .scroll-pill:hover { background: var(--hover); }
  /* Markdown (type scale follows the density setting) */
  .md :global(h1) { font-size: 1.35em; font-weight: 600; color: var(--fg-bright); }
  .md :global(h2) { font-size: 1.18em; font-weight: 600; color: var(--fg-bright); }
  .md :global(h3) { font-size: 1.05em; font-weight: 600; color: var(--fg-bright); }
  .md :global(p) { margin: 0 0 .65em; line-height: 1.55; }
  .md :global(p:last-child) { margin-bottom: 0; }
  .md :global(ul), .md :global(ol) { padding-left: 1.4em; margin: 0 0 .65em; }
  .md :global(li) { margin: .2em 0; }
  .md :global(a) { color: var(--link); }
  .md :global(blockquote) { border-left: 3px solid var(--border-strong); margin: 0 0 .65em; padding: 2px 12px; color: var(--muted); background: color-mix(in srgb, var(--fg) 3%, transparent); }
  .md :global(table) { border-collapse: collapse; margin: 0 0 .65em; }
  .md :global(th), .md :global(td) { border: 1px solid var(--border); padding: 6px 10px; text-align: left; }
  .md :global(th) { background: var(--surface-soft); }
  .md :global(code) { font-family: Consolas, monospace; font-size: 12px; background: var(--code-bg); padding: 1px 4px; border-radius: 4px; }
  .md :global(.code-shell) { background: var(--code-bg); border: 1px solid var(--border); border-radius: 7px; overflow: hidden; margin: 0 0 .65em; }
  .md :global(.code-head) { display: flex; justify-content: space-between; align-items: center; padding: 4px 10px; background: var(--surface-soft); border-bottom: 1px solid var(--border); }
  .md :global(.code-lang) { font-size: 11px; color: var(--muted); font-family: Consolas, monospace; }
  .md :global(.code-copy) { font-size: 11px; color: var(--muted); padding: 2px 8px; border-radius: 5px; }
  .md :global(.code-copy:hover) { background: var(--hover); color: var(--fg); }
  .md :global(.code-shell pre) { margin: 0; padding: 10px; overflow: auto; }
  .md :global(.code-shell code) { background: none; padding: 0; font-size: 12px; line-height: 1.48; }
  .md :global(hr) { border: none; border-top: 1px solid var(--border); margin: .8em 0; }
  @media (max-width: 700px) {
    .chat-header { flex-wrap: wrap; height: auto; min-height: 47px; }
    .session-title { max-width: 100%; }
    .model-pill { max-width: 150px; }
    .transcript { padding: 12px 16px 16px; }
  }
  @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } .hover-actions, .assistant-footer { transition: none; } .stream-caret { animation: none; } }
</style>
