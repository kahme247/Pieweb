<script>
  import piIcon from '../pi-icon.svg?url&no-inline';
  import Composer from './Composer.svelte';
  import { api } from '../lib/api.js';
  import { relativeTime } from '../lib/deck.js';
  import { LAST_SESSION_KEY, SESSION_PREFS_KEY } from '../lib/settings.js';
  import { providerCardVisible } from '../lib/home.js';

  // Home: centered hero, provider-connect card when no active
  // models are detected, "Set up pieweb" opening configuration, Sessions
  // list, Continue shortcut, and the same
  // composer/model/thinking/context controls as chat.
  let {
    workspaceId = '', workspaceName = '', paneIndex = 0, sessionId = '',
    returnedPrompt = null, onSetup = () => {}, onOpenPi = () => {},
    onPromptSent = () => {}, onOpenSession = () => {}, liveSession = null, model = '', thinking = 'off',
    models = [], tools = [], context = null,
    workspaces = [], onSwitchWorkspace = null, dictationEnabled = false
  } = $props();

  let state = $state(null);
  let stateError = $state('');
  let sessions = $state([]);
  let sessionsError = $state('');
  let sessionsLoading = $state(false);
  let archivedOpen = $state(false);
  let setupOpen = $state(false);
  let sessionsOpen = $state(true);
  let sortRecent = $state(true);
  let reloading = $state(false);
  let reloadMsg = $state('');
  let reloadError = $state('');

  let lastSession = $state(null);
  let sessionPrefs = $state({});
  function readSessionPrefs() {
    try { lastSession = JSON.parse(localStorage.getItem(LAST_SESSION_KEY) || 'null'); } catch { lastSession = null; }
    try { sessionPrefs = JSON.parse(localStorage.getItem(SESSION_PREFS_KEY) || '{}') || {}; } catch { sessionPrefs = {}; }
  }
  readSessionPrefs();

  async function refreshState() {
    try { state = await api(`/api/workspaces/${encodeURIComponent(workspaceId)}/state`); }
    catch (e) { stateError = String(e.message || e); }
  }
  async function refreshSessions() {
    sessionsLoading = true;
    try {
      const data = await api(`/api/workspaces/${encodeURIComponent(workspaceId)}/saved-sessions`);
      const list = Array.isArray(data) ? data : (data.sessions || data.savedSessions || data.saved || []);
      sessions = [...list];
    } catch (e) { sessionsError = String(e.message || e); }
    sessionsLoading = false;
  }

  $effect(() => {
    if (!workspaceId) return;
    refreshState();
    refreshSessions();
  });

  // "Reload Pi Config" — the same backend call as the Pi panel:
  // POST /api/workspaces/:id/reload reloads the live session's Pi config.
  // On success the state is re-read, so the card disappears if a provider
  // is now configured; the result is shown either way, never silently.
  async function reloadPiConfig() {
    if (!workspaceId || reloading) return;
    reloading = true; reloadMsg = ''; reloadError = '';
    try {
      await api(`/api/workspaces/${encodeURIComponent(workspaceId)}/reload`, { method: 'POST', body: {} });
      reloadMsg = 'Pi config reloaded.';
      await refreshState();
    } catch (e) { reloadError = String(e.message || e); }
    reloading = false;
  }

  function openSession(sid) {
    const session = sessions.find((s) => sessionIdOf(s) === sid);
    try { localStorage.setItem(LAST_SESSION_KEY, JSON.stringify({ workspaceId, sessionId: sid, title: session ? sessionTitle(session) : sid, at: Date.now() })); } catch {}
    onOpenSession(sid);
  }
  function sessionTitle(s) { return s.title || s.name || s.firstMessage?.trim().split('\n', 1)[0] || s.id || s.sessionId || ''; }
  function sessionIdOf(s) { return s.id || s.sessionId || ''; }
  function sessionTime(s) {
    const ts = s.updatedAt ?? s.modified ?? s.mtime ?? s.timestamp;
    return Number(ts) || Date.parse(ts) || 0;
  }

  let showProviderCard = $derived(providerCardVisible(liveSession || state));
  const prefsFor = (s) => sessionPrefs[workspaceId + '~' + sessionIdOf(s)] || {};
  const isArchived = (s) => prefsFor(s).archived ?? !!s.archived;
  const isPinned = (s) => prefsFor(s).pinned ?? !!s.pinned;
  let visibleSessions = $derived(sessions.filter((s) => !isArchived(s)));
  let archivedSessions = $derived(sessions.filter(isArchived));
  let recentSessions = $derived([...visibleSessions].sort((a, b) => sessionTime(b) - sessionTime(a)));
  let sortedVisible = $derived(
    sortRecent
      ? recentSessions
      : [...visibleSessions].sort((a, b) => Number(isPinned(b)) - Number(isPinned(a)))
  );
  let continueSession = $derived(
    lastSession && lastSession.workspaceId === workspaceId && visibleSessions.some((s) => sessionIdOf(s) === lastSession.sessionId)
      ? lastSession
      : recentSessions.length ? { sessionId: sessionIdOf(recentSessions[0]), title: sessionTitle(recentSessions[0]) } : null
  );
</script>

<svelte:window onstorage={readSessionPrefs} onmessage={(e) => { if (e.origin === location.origin && e.source === window.parent && e.data?.type === 'pieweb-sessions-saved') refreshSessions(); }} />

<div class="home">
  <div class="home-scroll">
    <div class="home-inner">
      <div class="hero">
        <h1><span class="hero-mark"><svg width="30" height="30" viewBox="0 0 48 48" aria-hidden="true"><use href={piIcon + '#pi'} width="48" height="48" /></svg></span>pieweb</h1>
        <span class="hero-version">v0.1.0</span>
      </div>

      {#if stateError}<p class="error" role="alert">{stateError}</p>{/if}
      {#if workspaceId && !state}
        <p class="loading" role="status">Opening chat…</p>
      {/if}

      {#if showProviderCard}
        <section class="provider-card" aria-label="Connect a model provider">
          <h2>
            <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 9.5a3 3 0 0 0 4.24 0l1.77-1.77a3 3 0 0 0-4.24-4.24l-.88.88M9.5 6.5a3 3 0 0 0-4.24 0L3.49 8.27a3 3 0 0 0 4.24 4.24l.88-.88" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
            Connect a model provider to get started
          </h2>
          <p>No active models were detected. Run <code>/login</code> in the Pi CLI or configure a local provider using the same Pi agent directory as Pieweb, then reload Pi config.</p>
          <div class="provider-actions">
            <button class="primary" onclick={onOpenPi}>Configure Providers</button>
            <button onclick={reloadPiConfig} disabled={reloading}>{reloading ? 'Reloading…' : 'Reload Pi Config'}</button>
          </div>
          {#if reloading}<p class="muted" role="status">Reloading Pi config…</p>{/if}
          {#if reloadMsg}<p class="ok" role="status">{reloadMsg}</p>{/if}
          {#if reloadError}<p class="error" role="alert">{reloadError}</p>{/if}
        </section>
      {/if}

      {#if continueSession}
        <button class="continue-row" onclick={() => openSession(continueSession.sessionId)}>
          <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7a5.5 5.5 0 1 1 .6 3.7M2.5 3.5V7H6M8 5.5V8l2 1.5" /></svg>
          <span>Continue</span><span class="continue-name" title={continueSession.title || continueSession.sessionId}>{continueSession.title || continueSession.sessionId}</span>
        </button>
      {/if}

      <button class="setup" onclick={() => (setupOpen = !setupOpen)} aria-expanded={setupOpen}>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M2 8h12M2 12h12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /><circle cx="6" cy="4" r="1.8" fill="var(--surface)" stroke="currentColor" stroke-width="1.2" /><circle cx="10" cy="8" r="1.8" fill="var(--surface)" stroke="currentColor" stroke-width="1.2" /><circle cx="5" cy="12" r="1.8" fill="var(--surface)" stroke="currentColor" stroke-width="1.2" /></svg> Set up pieweb <svg class="disclosure-chevron" class:chevron-right={!setupOpen} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
      </button>
      {#if setupOpen}
        <div class="setup-panel">
          <p class="muted">Appearance — theme, font size, chat width, contrast and motion — lives in Settings.</p>
          <button class="setup" onclick={() => onSetup('style')}>Style &amp; Appearance</button>
          <button class="setup" onclick={() => onSetup()}>Open full Settings</button>
        </div>
      {/if}

      {#if workspaceId}
        <section class="sessions" aria-label="Sessions">
          <div class="sessions-head">
            <button class="sessions-toggle" onclick={() => (sessionsOpen = !sessionsOpen)} aria-expanded={sessionsOpen}>
              <svg class="disclosure-chevron" class:chevron-right={!sessionsOpen} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg> Sessions
            </button>
            <button class="sort-btn" aria-label={sortRecent ? 'Sort pinned first' : 'Sort most recent first'} title={sortRecent ? 'Sorted: most recent first' : 'Sorted: pinned first'} onclick={() => (sortRecent = !sortRecent)}><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12V3M2.5 5.5 5 3l2.5 2.5M11 4v9m-2.5-2.5L11 13l2.5-2.5" /></svg></button>
          </div>
          {#if sessionsOpen}
            {#if sessionsLoading}<p class="muted">Loading sessions…</p>
            {:else if sessionsError}<p class="error" role="alert">{sessionsError}</p>
            {:else if sessions.length === 0}<p class="muted">No sessions yet. Type a prompt below to start.</p>
            {:else}
              <ul class="sess-list">
                {#each sortedVisible as s (sessionIdOf(s))}
                  <li>
                    <button class="sess-row" title={sessionTitle(s)} class:recent={continueSession?.sessionId === sessionIdOf(s)} onclick={() => openSession(sessionIdOf(s))}>
                      <span class="sess-dot" aria-hidden="true"></span><span class="sess-title">{sessionTitle(s)}</span>
                      {#if sessionTime(s)}<span class="sess-time">{relativeTime(sessionTime(s))}</span>{/if}
                    </button>
                  </li>
                {/each}
              </ul>
              {#if archivedSessions.length}
                <button class="archived-toggle" onclick={() => (archivedOpen = !archivedOpen)}>
                  {archivedOpen ? 'Hide archived' : `Archived (${archivedSessions.length})`}
                </button>
                {#if archivedOpen}
                  <ul class="sess-list">
                    {#each archivedSessions as s (sessionIdOf(s))}
                      <li>
                        <button class="sess-row" title={sessionTitle(s)} class:recent={continueSession?.sessionId === sessionIdOf(s)} onclick={() => openSession(sessionIdOf(s))}>
                          <span class="sess-dot" aria-hidden="true"></span><span class="sess-title">{sessionTitle(s)}</span>
                          {#if sessionTime(s)}<span class="sess-time">{relativeTime(sessionTime(s))}</span>{/if}
                        </button>
                      </li>
                    {/each}
                  </ul>
                {/if}
              {/if}
            {/if}
          {/if}
        </section>
      {/if}

    </div>
  </div>

  <Composer workspaceId={workspaceId} workspaceName={workspaceName || workspaceId} sessionId={sessionId} paneSessionId={sessionId} {returnedPrompt} {model} {thinking} {models} {tools} {context} {workspaces} {onSwitchWorkspace} {dictationEnabled} onSent={onPromptSent} />
</div>

<style>
  .home { flex: 1; display: flex; flex-direction: column; padding: 0 14px; min-height: 0; }
  .home-scroll { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow-y: auto; overscroll-behavior-y: contain; }
  .home-inner { flex: none; margin: 0 auto; width: 100%; max-width: 480px; display: flex; flex-direction: column; gap: 26px; padding: clamp(28px, 11vh, 138px) 0 20px; }
  .hero { display: flex; flex-direction: column; align-items: center; gap: 15px; color: var(--fg-bright); margin-bottom: 14px; }
  .hero h1 { margin: 0; display: flex; align-items: center; gap: 12px; font-size: 30px; font-weight: 650; line-height: 1.2; }
  .hero-mark { color: var(--muted); display: flex; }
  .hero-version { color: var(--muted); font-size: 12px; }
  .loading { color: var(--muted); text-align: center; }
  .error { color: var(--error); font-size: 12px; margin: 0; }
  .ok { color: var(--success); font-size: 12px; margin: 0; }
  .muted { color: var(--muted); }
  .provider-card { background: var(--surface); border: 1px solid var(--border-strong); border-radius: 8px; padding: 16px 18px; display: flex; flex-direction: column; gap: 10px; }
  .provider-card h2 { margin: 0; font-size: 14px; font-weight: 600; color: var(--fg-bright); display: flex; align-items: center; gap: 8px; }
  .provider-card h2 svg { flex: none; color: var(--muted); }
  .provider-card p { margin: 0; font-size: 13px; line-height: 1.5; color: var(--fg); }
  .provider-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .provider-actions button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px 14px; font-size: 13px; background: var(--surface-elevated); }
  .provider-actions button:hover:not(:disabled) { background: var(--hover); }
  .provider-actions button:disabled { opacity: .5; }
  .provider-actions button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .provider-actions button.primary:hover { filter: brightness(1.1); }
  .continue-row { display: flex; align-items: center; gap: 7px; width: 100%; min-height: 32px; text-align: left; padding: 4px 10px; border-radius: 5px; color: var(--muted); }
  .continue-row svg { flex: none; }
  .continue-row:hover { background: var(--hover); }
  .continue-name { font-size: 13px; font-weight: 600; color: var(--fg-bright); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .setup { align-self: center; background: var(--surface); border-radius: 6px; min-height: 35px; padding: 6px 14px; display: flex; gap: 8px; align-items: center; }
  .setup svg { flex: none; }
  .setup:hover { background: var(--hover); }
  .setup-panel { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
  .setup-panel p { margin: 0; font-size: 12px; }
  .setup-panel .setup { align-self: flex-start; }
  .sessions { display: flex; flex-direction: column; gap: 4px; border-top: 1px solid var(--border); padding-top: 5px; }
  .sessions-head { display: flex; justify-content: space-between; align-items: center; }
  .sessions-toggle { display: flex; gap: 6px; align-items: center; font-size: 12px; color: var(--muted); padding: 3px 4px; border-radius: 6px; }
  .sessions-toggle:hover { background: var(--hover); }
  .sort-btn { display: flex; align-items: center; color: var(--muted); padding: 4px 8px; border-radius: 6px; }
  .sort-btn:hover { background: var(--hover); color: var(--fg); }
  .sess-list { list-style: none; margin: 0; padding: 0; }
  .sess-row { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; min-height: 32px; padding: 5px 8px; font-size: 13px; border-radius: 5px; }
  .sess-row.recent { background: color-mix(in srgb, var(--selected) 43%, var(--bg)); color: var(--fg-bright); }
  .sess-row:hover { background: var(--hover); }
  .sess-dot { width: 4px; height: 4px; border-radius: 50%; background: var(--muted); flex: none; }
  .sess-row.recent .sess-dot { background: var(--accent); }
  .sess-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sess-time { color: var(--muted); font-size: 11px; flex: none; font-variant-numeric: tabular-nums; }
  .archived-toggle { color: var(--muted); font-size: 12px; padding: 6px 8px; text-align: left; border-radius: 6px; align-self: flex-start; }
  .archived-toggle:hover { background: var(--hover); color: var(--fg); }
  .home :global(.composer-wrap) { padding-inline: 4px; }
  @media (max-width: 700px) {
    .home { padding: 0 12px; }
    .home-inner { gap: 18px; }
    .hero { margin-bottom: 0; }
    .continue-row, .setup, .sess-row { min-height: 44px; }
  }
</style>
