<script>
  import Home from './Home.svelte';
  import Transcript from './Transcript.svelte';
  import Composer from './Composer.svelte';
  import PiPanel from './PiPanel.svelte';
  import Packages from './Packages.svelte';
  import Extensions from './Extensions.svelte';
  import Terminal from './Terminal.svelte';
  import Settings from './Settings.svelte';
  import { getState, getTranscript, getWorkspaces, getWorkspaceSettings, renameSession, readySessionPane } from '../lib/api.js';
  import { createFrameBatcher, reconcileStreamingText } from '../lib/transcript.js';
  import { isFreshHome } from '../lib/home.js';
  import { workspaceFolderName } from '../lib/workspace.js';

  let { workspaceId, paneIndex } = $props();
  // Display name for this workspace: the workspace's FOLDER name
  // (basename of its directory path — never a custom registry name and
  // never the raw UUID in the UI).
  let workspaceName = $state('');
  // Full workspace list for the composer's switcher popover, each entry
  // enriched with its folder name.
  let workspaces = $state([]);
  $effect(() => {
    (async () => {
      try {
        const list = await getWorkspaces();
        workspaces = list.map((w) => ({ ...w, folderName: workspaceFolderName(w) }));
        workspaceName = workspaces.find((w) => w.id === workspaceId)?.folderName || '';
      } catch { workspaceName = ''; }
    })();
  });
  // Dictation (mic) is a server-side workspace setting
  // (pieweb.dictationEnabled, default false — the mic stays hidden
  // while it is disabled). Read it whenever the pane returns to chat so
  // a change made in Settings takes effect without a reload.
  let dictationEnabled = $state(false);
  $effect(() => {
    if (view !== 'chat') return;
    (async () => {
      try {
        const d = await getWorkspaceSettings(workspaceId);
        dictationEnabled = d?.settings?.['pieweb.dictationEnabled'] === true;
      } catch { dictationEnabled = false; }
    })();
  });
  // Switch this pane to another workspace in place (fresh session): in
  // the deck, ask the parent to replace this pane's key; standalone,
  // navigate the pane document itself.
  function switchWorkspace(id) {
    if (!id || id === workspaceId) return;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'pieweb-switch-workspace', pane: paneIndex, workspaceId: id }, location.origin);
        return;
      }
    } catch { /* fall through to navigation */ }
    location.href = `/?workspace=${encodeURIComponent(id)}&pane=${paneIndex}`;
  }
  function openSavedSession(id) {
    if (window.parent !== window) {
      window.parent.postMessage({ type: 'pieweb-open-session', workspaceId, pane: paneIndex, sessionId: id }, location.origin);
    } else {
      const url = new URL(location.href);
      url.searchParams.set('session', id);
      location.assign(url);
    }
  }
  // Full-page views requested from the deck sidebar (Pi / Packages / Settings).
  let view = $state('chat');
  // Which Settings group to land on when view === 'settings': 'all' for a
  // plain Settings open (sidebar More menu), 'style' when Home's setup
  // panel deep-links to Style & Appearance. Reset on every open-view
  // request so a stale deep link never leaks into the next Settings open.
  let settingsGroup = $state('all');
  // Bump on every open-view request so re-selecting the current page
  // remounts it (its components fetch on mount): without this, asking
  // for the page you are already on shows stale data — e.g. the
  // Extensions page kept "still loaded by this session" after a new
  // session had actually started without the extension.
  let viewNonce = $state(0);
  // Explicit Home navigation (sidebar Home / workspace Home): the pane
  // shows Home even when the live session already has messages. Cleared
  // when a session opens or a prompt is sent from Home's composer.
  let homeRequested = $state(false);
  // Home is also the landing view for a fresh workspace pane: no session
  // open and no messages yet. Once the live session has messages the
  // pane is a chat; the empty transcript stays for
  // a session pane opened by id with no messages.
  let showHome = $derived(homeRequested || isFreshHome(sessionId, session));
  // Report whether this pane is showing Home to the deck, so the
  // sidebar can highlight its Home row while the focused pane is Home.
  // Runs on mount and whenever the home-ness changes (view switch,
  // session load, prompt sent from Home). A full-page view (Pi, Packages
  // …) is never Home, even for a fresh pane.
  $effect(() => {
    const home = view === 'chat' && showHome;
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'pieweb-pane-view', pane: paneIndex, home }, location.origin);
      }
    } catch { /* not in an iframe; the deck has no sidebar to update */ }
  });
  // Pane documents receive deck events via postMessage; they never open their own EventSource.
  let session = $state(null);
  let loading = $state(true);
  let loadError = $state('');
  let sessionId = $state(new URLSearchParams(location.search).get('session') || '');
  // A prompt the server refused/failed to deliver (prompt_return frame).
  // Forwarded to the Composer so the text is restored, never lost.
  let returnedPrompt = $state(null);

  // Live streaming text for the in-flight assistant message: live
  // output is appended without stealing scroll. The server
  // broadcasts message_update frames with textDelta (worker.cjs
  // onSessionEvent); the snapshot remains the source of truth at turn
  // end — every snapshot arrival reconciles the overlay against it
  // (reconcileStreamingText), so the text renders exactly once and a
  // reconnect never duplicates or loses it. Deltas are batched to one
  // flush per animation frame via createFrameBatcher.
  let streamText = $state('');
  let streamBatcher = null;
  function ensureStreamBatcher() {
    if (!streamBatcher) {
      streamBatcher = createFrameBatcher((batch) => { streamText += batch.join(''); });
    }
    return streamBatcher;
  }
  function resetStream() {
    streamBatcher?.dispose();
    streamBatcher = null;
    streamText = '';
  }

  // When this pane's state was last (re)loaded — focus reloads are
  // throttled so clicking around the pane does not refetch on every
  // focus gain.
  let lastLoadAt = 0;

  async function load() {
    if (!workspaceId) { loading = false; return; }
    loading = true; loadError = '';
    lastLoadAt = Date.now();
    // Opening a session leaves Home; a fresh workspace mount keeps the
    // derived fresh-home state (homeRequested only ever set explicitly).
    if (sessionId) homeRequested = false;
    // A (re)load is for a new session (or a fresh mount): any streaming
    // text belongs to the previous session and must not carry over.
    resetStream();
    try {
      // A session pane claims its session through the ready
      // route before reading state, so a session the workspace worker
      // adopted (e.g. a fresh fork) is transferred to this pane worker
      // instead of being dual-owned — and a session another pane owns
      // 409s here instead of rendering that pane's stale copy.
      if (sessionId) {
        try {
          await readySessionPane(workspaceId, sessionId, `${workspaceId}~${sessionId}`);
        } catch (e) {
          if (/already owned/i.test(String(e.message || e))) {
            loadError = 'This session is already open in another pane.';
            session = null; loading = false; return;
          }
          // A ready failure that is not a conflict (worker starting
          // slowly, transient 503) must not block the pane: getState
          // below claims through the proxy path as well.
        }
      }
      const state = await getState(workspaceId, sessionId || undefined);
      // /api/state returns cwd/agentDir/workerStatus and no
      // session yet; rendering tolerates the missing session (Home view).
      session = state?.session || null;
      // Transcript restore: the snapshot may carry no messages
      // yet (live session still starting) — fetch the read-only transcript
      // route for this session so a reopened pane gets its transcript.
      // Also covers a state shape with no session field at all: with a
      // sessionId in the URL we can still restore from the transcript
      // route instead of stranding on Home.
      if (sessionId && !(session?.messages && session.messages.length)) {
        try {
          const t = await getTranscript(workspaceId, sessionId);
          if (t && Array.isArray(t.uiMessages) && t.uiMessages.length) {
            session = session
              ? { ...session, messages: t.uiMessages }
              : { id: sessionId, cwd: state?.cwd || '', title: '', model: t.model || null, thinkingLevel: t.thinkingLevel || null, messages: t.uiMessages };
          }
        } catch { /* keep the snapshot as-is; the SSE frame may still arrive */ }
      }
      // A snapshot fetched here (reconnect / reopen mid-turn) may already
      // contain streamed text — reconcile the overlay the same way the
      // SSE path does, so it never duplicates the transcript.
      if (session?.messages) streamText = reconcileStreamingText(session.messages, streamText);
    } catch (e) {
      loadError = String(e.message || e);
      session = null;
    }
    loading = false;
  }
  $effect(() => {
    void workspaceId;
    void sessionId;
    load();
  });
  // Re-read state when this pane regains focus (deck focus or
  // window focus in a standalone pane doc). The worker reloads its
  // session file on /api/state when another worker appended to it, so a
  // pane that sat in the background while the session moved on comes
  // back fresh. Throttled, and never mid-turn.
  function reloadOnFocus() {
    if (!sessionId || Date.now() - lastLoadAt < 3000) return;
    if (session?.streaming) return;
    load();
  }
  $effect(() => {
    // Tell the deck we mounted: if a session_changed frame was forwarded
    // before this listener existed (an SSE race), the deck replays
    // the last session frame for this pane instead of stranding us on Home.
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'pieweb-pane-ready', pane: paneIndex }, location.origin);
      }
    } catch { /* not in an iframe; nothing to replay */ }
    // Clicks inside this pane never reach the deck document (the iframe
    // swallows them), so report them: the deck closes its floating menus
    // and tells the other panes to close theirs.
    const onPointerDown = () => {
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'pieweb-pane-pointerdown', pane: paneIndex }, location.origin);
        }
      } catch { /* not in an iframe */ }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('focus', reloadOnFocus);
    const onMsg = (e) => {
      if (e.data && e.data.type === 'pieweb-pane-blur') {
        window.dispatchEvent(new CustomEvent('pieweb-pane-blur'));
        return;
      }
      if (e.data && e.data.type === 'pieweb-pane-focused') {
        reloadOnFocus();
        return;
      }
      if (e.data && e.data.type === 'pieweb-open-view') {
        const v = e.data.view;
        if (v === 'home') { homeRequested = true; view = 'chat'; return; }
        if (['chat', 'pi', 'packages', 'extensions', 'terminal', 'settings'].includes(v)) { if (v === 'settings') settingsGroup = 'all'; viewNonce++; view = v; }
        return;
      }
      if (!e.data || e.data.type !== 'pieweb-event') return;
      const ev = e.data.event;
      if (!ev) return;
      // A new turn starts: the previous turn's deltas (if any lingered
      // past a missed agent_end) belong to the old turn — drop them.
      if (ev.type === 'agent_start') {
        resetStream();
        if (session && !session.streaming) session = { ...session, streaming: true };
        return;
      }
      // Live token streaming (worker.cjs message_update frame):
      // { type:'message_update', textDelta, eventType }. Only text_delta
      // events carry text; tool/thinking events arrive with an empty
      // textDelta and are ignored here — they surface in the snapshot.
      // Deltas are batched to one state flush per animation frame.
      if (ev.type === 'message_update') {
        if (typeof ev.textDelta === 'string' && ev.textDelta) {
          ensureStreamBatcher().push(ev.textDelta);
          // The agent_start frame can be missed (pane mounted mid-turn);
          // a delta is proof the turn is running, so show Stop/steer.
          if (session && !session.streaming) session = { ...session, streaming: true };
        }
        return;
      }
      // Turn over (or aborted): flush any batched deltas first so none
      // is lost, then drop the local streaming flag — the session_changed
      // the worker broadcasts immediately after this frame carries the
      // final snapshot, which reconciles (and normally absorbs) the
      // overlay. The overlay itself is kept until that snapshot arrives,
      // so a dropped snapshot can never lose the streamed text.
      if (ev.type === 'agent_end' || ev.type === 'agent_settled') {
        streamBatcher?.flush();
        if (session && session.streaming) session = { ...session, streaming: false };
        return;
      }
      // Session snapshots arrive as session_changed / session_updated frames.
      if ((ev.type === 'session_changed' || ev.type === 'session_updated') && ev.session) {
        session = ev.session;
        loading = false;
        // Flush batched deltas FIRST: reconciling against a snapshot
        // while deltas are still pending would absorb the flushed part
        // and then re-append the pending part as a duplicate overlay.
        streamBatcher?.flush();
        // The snapshot is the source of truth: absorb the overlay when
        // it contains the streamed text, keep it when the stream is
        // ahead of the snapshot (reconnect mid-turn), drop it when the
        // snapshot is for a different turn (see reconcileStreamingText).
        streamText = reconcileStreamingText(ev.session.messages, streamText);
      }
      if (ev.type === 'session_changed' && ev.session == null && ev.sessionId) {
        sessionId = ev.sessionId;
        load();
      }
      if (ev.type === 'prompt_return' && ev.entry) {
        returnedPrompt = { id: ev.entry.id || `pr-${Date.now()}`, entry: ev.entry, error: ev.error || '' };
      }
    };
    window.addEventListener('message', onMsg);
    return () => {
      window.removeEventListener('message', onMsg);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('focus', reloadOnFocus);
      streamBatcher?.dispose(); streamBatcher = null;
      // This pane document is going away (pane closed, replaced,
      // or the tab navigated) — release its session-pane worker so it
      // does not linger stale for the supervisor's life. Best-effort
      // keepalive fetch: the deck also releases on close/replace, and
      // the DELETE is idempotent, so a double release is harmless.
      if (sessionId) {
        try {
          fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-panes/${encodeURIComponent(sessionId)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
        } catch { /* navigation already tore the page down */ }
      }
    };
  });
</script>

<div class="pane-doc">
  {#if view === 'pi' || view === 'packages' || view === 'extensions' || view === 'terminal' || view === 'settings'}
    {#key viewNonce}
    {#if view === 'pi'}
      <PiPanel {workspaceId} {sessionId} onBack={() => (view = 'chat')} onNavigate={(v) => (view = v)}
        onSessionSaved={() => { if (window.parent !== window) window.parent.postMessage({ type: 'pieweb-sessions-saved', workspaceId }, location.origin); }} onOpenSession={openSavedSession} />
    {:else if view === 'packages'}
      <Packages {workspaceId} {sessionId} onBack={() => (view = 'chat')} />
    {:else if view === 'extensions'}
      <Extensions {workspaceId} {sessionId} onBack={() => (view = 'chat')} />
    {:else if view === 'terminal'}
      <Terminal workspaceId={workspaceId} sessionId={sessionId} onBack={() => (view = 'chat')} />
    {:else if view === 'settings'}
      <Settings workspaceId={workspaceId} initialGroup={settingsGroup} onBack={() => (view = 'chat')} />
    {/if}
    {/key}
  {:else if loading}
    <Transcript {loading} workspaceName={workspaceName || workspaceId} />
    <Composer workspaceId={workspaceId} workspaceName={workspaceName || workspaceId} sessionId={sessionId} paneSessionId={sessionId} {returnedPrompt}
      {workspaces} onSwitchWorkspace={switchWorkspace} {dictationEnabled} />
  {:else if showHome}
    <Home workspaceId={workspaceId} workspaceName={workspaceName || workspaceId} paneIndex={paneIndex} sessionId={sessionId} {returnedPrompt} onOpenSession={openSavedSession}
      onSetup={(group) => { settingsGroup = group === 'style' ? 'style' : 'all'; view = 'settings'; }} onOpenPi={() => (view = 'pi')} onPromptSent={() => { homeRequested = false; }}
      liveSession={session} model={session?.model || ''} thinking={session?.thinkingLevel || session?.thinking || 'off'}
      models={session?.models || []} tools={session?.tools || []} context={session?.context || null}
      {workspaces} onSwitchWorkspace={switchWorkspace} {dictationEnabled} />
    {#if loadError}<p class="load-error" role="alert">{loadError}</p>{/if}
  {:else if session}
    <Transcript
      {session} streamingText={streamText} workspaceName={workspaceName || session.workspaceName || workspaceId} cwd={session.cwd || ''}
      onRename={async (title) => {
        const prev = session.title;
        session = { ...session, title };
        if (!session.id) return;
        try {
          await renameSession(workspaceId, session.id, title);
          // The sidebar keeps its own session list and never sees this
          // rename (the worker broadcast goes out on the workspace worker's
          // stream, which the deck is not subscribed to while only the
          // session pane is open) — tell the deck so the sidebar title
          // updates without a reload (the sidebar kept the old title
          // after a transcript rename).
          try {
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ type: 'pieweb-session-renamed', pane: paneIndex, workspaceId, sessionId: session.id, name: title }, location.origin);
            }
          } catch { /* not in an iframe; nothing to notify */ }
        }
        catch (e) { session = { ...session, title: prev }; loadError = `Could not rename session: ${e.message || e}`; }
      }}
      onNewChat={() => { resetStream(); session = { ...session, messages: [], title: 'New chat' }; }}
      onOpenSession={openSavedSession}
    />
    <Composer
      workspaceId={workspaceId} workspaceName={workspaceName || workspaceId} sessionId={session.id || sessionId} paneSessionId={sessionId}
      streaming={session.streaming || false}
      model={session.model || ''} thinking={session.thinkingLevel || session.thinking || 'off'}
      models={session.models || []} tools={session.tools || []}
      context={session.context || null}
      {workspaces} onSwitchWorkspace={switchWorkspace} {dictationEnabled}
      {returnedPrompt}
    />
  {:else}
    <Home workspaceId={workspaceId} workspaceName={workspaceName || workspaceId} paneIndex={paneIndex} sessionId={sessionId} {returnedPrompt} onOpenSession={openSavedSession} onSetup={(group) => { settingsGroup = group === 'style' ? 'style' : 'all'; view = 'settings'; }} onOpenPi={() => (view = 'pi')} onPromptSent={() => { homeRequested = false; }}
      {workspaces} onSwitchWorkspace={switchWorkspace} {dictationEnabled} />
    {#if loadError}<p class="load-error" role="alert">{loadError}</p>{/if}
  {/if}
</div>

<style>
  .pane-doc { height: 100%; display: flex; flex-direction: column; background: var(--bg); }
  .load-error { color: var(--error); font-size: 12px; padding: 0 24px 12px; margin: 0; }
</style>
