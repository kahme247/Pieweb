<script>
  import { tick } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { createDebounced, draftStorageKey } from '../lib/transcript.js';
  import { api, modelLabel, splitModel, sanitizeErrorMessage } from '../lib/api.js';
  import { clampPopoverLeft } from '../lib/menu-position.js';

  // Composer anatomy: workspace bar, box (attachments strip + input),
  // toolbar (attach, context ring, model pill, thinking, session tools,
  // history, voice, send / steer + stop) and popovers.
  //
  // The /api/autocomplete, /api/autocomplete/apply and
  // /api/editor-state calls are best-effort with local fallbacks and
  // never block typing, so a server without those routes still works.
  // POST /api/workspaces/:id/prompt, /abort, /model and /thinking
  // likewise tolerate 404s.
  // Drafts live in browser storage per workspace; no credentials
  // are ever stored.
  let {
    workspaceId = '', workspaceName = '', sessionId = '', paneSessionId = '', streaming = false, model = '', thinking = 'off',
    models = [], tools = [], templates = [], context = null, git = null,
    workspaces = [], onSwitchWorkspace = null,
    dictationEnabled = false, historyEnabled = true, sendWhileWorking = 'steer',
    statusText = '', onSend = null, onStop = null, onModelChange = null, onThinkingChange = null,
    onSent = null, returnedPrompt = null
  } = $props();

  const THINKING_LEVELS = [
    { id: 'off', desc: 'No extended thinking.' },
    { id: 'minimal', desc: 'Brief reasoning for simple tasks.' },
    { id: 'low', desc: 'Light reasoning.' },
    { id: 'medium', desc: 'Balanced reasoning and speed.' },
    { id: 'high', desc: 'Deep reasoning for hard problems.' },
    { id: 'xhigh', desc: 'Maximum reasoning effort.' }
  ];
  const BUILTIN_COMMANDS = [
    { value: '/compact', label: '/compact', description: 'Compact the conversation context.' },
    { value: '/context', label: '/context', description: 'Show context usage.' },
    { value: '/mcp', label: '/mcp', description: 'Manage MCP servers.' },
    { value: '/storage', label: '/storage', description: 'Manage storage.' },
    { value: '/reload', label: '/reload', description: 'Reload Pi configuration.' },
    { value: '/pi', label: '/pi', description: 'Pi commands.' },
    { value: '/home', label: '/home', description: 'Go to Home.' }
  ];

  let text = $state('');
  let attachments = $state([]);
  let attaching = $state(false);
  const attachmentLimit = 16 * 1024 * 1024;
  const imageBudget = 12 * 1024 * 1024; // Leave room for prompt text and JSON under the 16 MiB request cap.
  const attachmentId = () => `a${Date.now()}${Math.random()}`;
  let setAside = $state(null);
  let popover = $state(null); // templates | drafts | tools | context | thinking | worktrees | model | workspace
  let contextDialog = $state(null);
  $effect(() => { if (contextDialog && !contextDialog.open) contextDialog.showModal(); });
  let popoverTrigger = $state(null);
  // Popovers open upward from the composer and align their left edge to
  // their trigger (clamped inside the composer wrap so a wide popover
  // never runs past the pane edge — trigger-aligned popover shell).
  let popoverLeft = $state(null);
  const POPOVER_WIDTHS = { workspace: 320, templates: 320, drafts: 320, tools: 380, thinking: 290, worktrees: 320, model: 420 };
  let sending = $state(false);
  let error = $state('');
  let note = $state('');
  let voiceActive = $state(false);
  let dragOver = $state(false);
  let queued = $state([]);
  let textarea = $state(null);
  let fileInput = $state(null);

  let ac = $state({ open: false, trigger: '', query: '', items: [], selected: 0, fromArrow: false });
  let acAbort = null;
  let history = $state([]);
  let historyIdx = $state(-1);
  let savedTextBeforeHistory = $state('');

  let toolSearch = $state('');
  let modelSearch = $state('');
  // Tools start enabled; user toggles are tracked as a disabled set so a
  // tools list arriving later still defaults to enabled.
  let disabledTools = new SvelteSet();
  const enabledTools = $derived(
    new Set((tools || []).map((t) => t.name).filter(Boolean).filter((n) => !disabledTools.has(n)))
  );
  let presets = $state([]);
  let pinnedModels = $state([]);
  let newPresetName = $state('');

  const draftKey = $derived(draftStorageKey(workspaceId, sessionId));
  // Model pill: provider icon + short name, both derived from the model
  // metadata the session actually carries (splitModel). The icon is the
  // provider's initial — never a hardcoded provider mark. With no model
  // the pill shows the honest placeholder and no icon.
  const modelParts = $derived(splitModel(model));
  const modelDisplayName = $derived(modelParts.name || modelLabel(model) || 'Select model');
  const contextPct = $derived(context && context.total ? Math.round((context.used / context.total) * 100) : 0);
  const contextWarning = $derived(contextPct >= 80);
  const ringCirc = 2 * Math.PI * 6.5;

  function loadJSON(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
  }
  function saveJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  }

  // Draft: load per workspace/session; mirror to /api/editor-state after
  // 100ms idle. The mirror is fire-and-forget: a server without the
  // route must not surface errors, so failures are swallowed.
  let lastDraftKey = '';
  $effect(() => {
    if (draftKey === lastDraftKey) return;
    lastDraftKey = draftKey;
    const saved = loadJSON(draftKey, null);
    text = saved?.text || '';
    attachments = (saved?.attachments || []).filter((a) => a.kind === 'text' || a.path || a.dataUrl || a.url);
    history = loadJSON(`pieweb:history:${workspaceId}`, []);
    presets = loadJSON('pieweb:presets', []);
    pinnedModels = loadJSON('pieweb:pinned-models', []);
  });
  const mirrorEditorState = createDebounced(async (value) => {
    if (!workspaceId) return;
    try {
      await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/editor-state`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: value, sessionId: sessionId || undefined })
      });
    } catch { /* mirror failed — draft is safe in storage */ }
  }, 100);
  function persistDraft() {
    saveJSON(draftKey, { text, attachments: attachments.filter((a) => a.kind !== 'image') });
    mirrorEditorState.call(text);
  }

  function autoresize() {
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 220) + 'px';
  }
  function onInput() {
    autoresize();
    persistDraft();
    detectAutocomplete();
  }

  function baseUrl() {
    return `/api/workspaces/${encodeURIComponent(workspaceId)}${paneSessionId ? `/session-panes/${encodeURIComponent(paneSessionId)}` : ''}`;
  }
  async function bestEffortPost(path, body) {
    try {
      const res = await fetch(`${baseUrl()}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      return res.ok;
    } catch { return false; }
  }

  // A prompt the server refused/failed to deliver comes back via the
  // prompt_return SSE frame (PaneDocument forwards it as returnedPrompt)
  // or synchronously in the POST response ({delivered:false, returned:true}).
  // Either way the text + attachments must be restored, never lost.
  let lastReturnedId = '';
  function restoreReturned(entry, errText) {
    if (!entry) return;
    const returnedText = entry.text || '';
    const returnedAttachments = [
      ...(entry.images || []).map((u, i) => ({ id: `r-img-${i}`, kind: 'image', name: 'image', dataUrl: u, url: u })),
      ...(entry.files || []).filter((f) => f?.path).map((f) => ({ id: attachmentId(), kind: 'file', name: f.name || 'file', path: f.path }))
    ];
    if (text.trim() || attachments.length) {
      // Late return (e.g. a turn that failed after acceptance): the user
      // has typed a newer draft since sending — append the returned text
      // after it instead of clobbering it, so neither is lost.
      text = text ? `${text}\n\n${returnedText}` : returnedText;
      attachments = [...attachments, ...returnedAttachments];
    } else {
      text = returnedText;
      attachments = returnedAttachments;
    }
    // Defence in depth: the server sanitises error text
    // at the source, but the composer re-sanitises anything it displays so
    // a host path can never render here even if a raw SDK string arrives.
    error = errText ? sanitizeErrorMessage(errText) : 'The prompt was not delivered and was returned to the composer.';
    persistDraft();
    autoresize();
  }
  $effect(() => {
    if (returnedPrompt && returnedPrompt.id && returnedPrompt.id !== lastReturnedId) {
      lastReturnedId = returnedPrompt.id;
      restoreReturned(returnedPrompt.entry || returnedPrompt, returnedPrompt.error);
    }
  });

  async function send(mode) {
    const trimmed = sendText().trim();
    const hasImages = attachments.some((a) => a.kind === 'image');
    const files = attachments.filter((a) => a.kind === 'file' && a.path).map(({ name, path }) => ({ name, path }));
    if ((!trimmed && !hasImages && !files.length) || !workspaceId || sending || attaching) return;
    if ((hasImages || files.length) && trimmed.startsWith('!')) { error = 'Send attachments in a chat prompt, not a shell command.'; return; }
    if (ac.open && ac.items.length) { acceptAutocomplete(); return; }
    sending = true; error = '';
    const body = {
      text: trimmed,
      images: attachments.filter((a) => a.kind === 'image').map((a) => a.dataUrl || a.url),
      files,
      mode: mode || (streaming ? (sendWhileWorking === 'steer' ? 'steer' : 'followUp') : undefined)
    };
    try {
      let result = null;
      if (onSend) result = await onSend(body);
      else {
        const res = await fetch(`${baseUrl()}/prompt`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        result = data;
      }
      // Refused/failed send: the server removed the queue entry and returns
      // it (delivered:false, returned:true). Restore the text instead of
      // clearing it — clearing here is what silently lost prompts.
      if (result && result.delivered === false && result.returned) {
        error = result.error ? sanitizeErrorMessage(result.error) : 'The prompt was not delivered and was returned to the composer.';
        sending = false;
        return;
      }
      if (trimmed) {
        history = [trimmed, ...history.filter((h) => h !== trimmed)].slice(0, 50);
        saveJSON(`pieweb:history:${workspaceId}`, history);
      }
      if (streaming && sendWhileWorking === 'queue') queued = [...queued, trimmed || '(attachments)'];
      text = ''; attachments = []; historyIdx = -1;
      saveJSON(draftKey, { text: '', attachments: [] });
      autoresize();
      // The pane may need to react to a delivered prompt (Home leaves the
      // landing view for the transcript once its first prompt is sent).
      onSent?.();
    } catch (e) { error = sanitizeErrorMessage(e.message || e); }
    sending = false;
  }
  async function stop() {
    await bestEffortPost('/abort', {});
    onStop?.();
  }

  // --- Attachments -----------------------------------------------------------
  async function addFiles(list) {
    const files = Array.from(list || []);
    if (!files.length) return;
    if (!workspaceId) { error = 'Open a workspace before attaching files.'; return; }
    if (attaching || sending) { error = 'Wait for the current upload or send to finish.'; return; }
    attaching = true;
    error = '';
    const key = draftKey;
    const endpoint = baseUrl() + '/attachments';
    const errors = [];
    try {
      for (const file of files) {
        if (key !== draftKey) return;
        const name = file.name || 'attachment';
        const image = /^(image\/(png|jpeg|webp|gif))$/i.test(file.type);
        try {
          if (attachments.length >= 50) throw new Error('A draft supports up to 50 attachments.');
          if (!file.size) throw new Error('The file is empty.');
          if (file.size > attachmentLimit) throw new Error('Files must be 16 MiB or smaller.');
          const id = attachmentId();
          let attachment;
          if (image) {
            const used = attachments.reduce((sum, a) => sum + (a.kind === 'image' ? (a.dataUrl || a.url || '').length : 0), 0);
            if (used + Math.ceil(file.size / 3) * 4 + 64 > imageBudget) throw new Error('Images exceed the combined attachment limit.');
            const dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(new Error('Could not read image.'));
              reader.readAsDataURL(file);
            });
            attachment = { id, kind: 'image', name, dataUrl };
          } else {
            const res = await fetch(endpoint, {
              method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-pieweb-filename': encodeURIComponent(name) },
              body: file, signal: AbortSignal.timeout(30000),
            });
            if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Upload failed (HTTP ' + res.status + ').');
            const saved = await res.json();
            attachment = { id, kind: 'file', name, path: saved.path };
          }
          if (key !== draftKey) return;
          attachments = [...attachments, attachment];
          persistDraft();
        } catch (e) { errors.push(name + ': ' + sanitizeErrorMessage(e.message)); }
      }
    } finally {
      attaching = false;
      if (key === draftKey && errors.length) error = errors.join(' ');
    }
  }
  function onPaste(e) {
    const clipboard = e.clipboardData;
    const files = Array.from(clipboard?.files || []);
    if (!files.length) {
      for (const item of clipboard?.items || []) {
        const file = item.kind === 'file' ? item.getAsFile() : null;
        if (file) files.push(file);
      }
    }
    if (!files.length) return; // Let the browser paste plain text at the caret.
    e.preventDefault();
    closeAutocomplete();
    void addFiles(files);
  }
  function sendText() {
    return text.replace(/\[pasted text\]/g, () => {
      const chip = attachments.find((a) => a.kind === 'text');
      return chip ? chip.text : '';
    });
  }

  // --- Autocomplete ---------------------------------------------------
  function detectAutocomplete() {
    if (!textarea) return;
    const caret = textarea.selectionStart ?? text.length;
    const before = text.slice(0, caret);
    const m = before.match(/(?:^|\s)([@/!?])(\S*)$/);
    if (!m) { closeAutocomplete(); return; }
    const [trigger, query] = [m[1], m[2]];
    if (ac.open && ac.trigger === trigger && ac.query === query) return;
    ac = { open: true, trigger, query, items: [], selected: 0, fromArrow: false };
    fetchAutocomplete(trigger, query);
  }
  async function fetchAutocomplete(trigger, query) {
    acAbort?.abort();
    if (trigger !== '@' || !workspaceId) {
      ac.items = trigger === '/' ? filterItems(BUILTIN_COMMANDS, query) : [];
      return;
    }
    const request = new AbortController();
    acAbort = request;
    const timer = setTimeout(() => request.abort(), 1500);
    try {
      const params = new URLSearchParams({ trigger, query });
      const res = await fetch(`${baseUrl()}/autocomplete?${params}`, { signal: request.signal });
      if (!res.ok) return;
      const data = await res.json();
      if (acAbort === request && ac.open && ac.trigger === trigger && ac.query === query) ac.items = data.items || [];
    } catch { /* Suggestions never block typing. */ }
    finally { clearTimeout(timer); }
  }
  function filterItems(items, query) {
    const q = query.toLowerCase();
    return items.filter((it) => (it.label || it.value || '').toLowerCase().includes(q)).slice(0, 10);
  }
  function closeAutocomplete() {
    acAbort?.abort();
    if (ac.open) ac = { ...ac, open: false, items: [] };
  }
  function acceptAutocomplete() {
    const item = ac.items[ac.selected];
    if (!item) { closeAutocomplete(); return; }
    const replacement = item.value ?? item.label ?? '';
    const caret = textarea?.selectionStart ?? text.length;
    const before = text.slice(0, caret);
    const token = before.match(/(?<!\S)[@/!?]\S*$/);
    const start = token?.index ?? caret;
    text = text.slice(0, start) + replacement + ' ' + text.slice(caret);
    closeAutocomplete();
    persistDraft();
    tick().then(() => {
      textarea?.focus();
      textarea?.setSelectionRange(start + replacement.length + 1, start + replacement.length + 1);
      autoresize();
    });
  }
  function onComposerKeydown(e) {
    if (ac.open && e.key === 'Escape') { e.preventDefault(); closeAutocomplete(); return; }
    if (ac.open && ac.items.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); ac = { ...ac, selected: Math.min(ac.items.length - 1, ac.selected + 1), fromArrow: true }; return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); ac = { ...ac, selected: Math.max(0, ac.selected - 1), fromArrow: true }; return; }
      if (e.key === 'Enter') { e.preventDefault(); acceptAutocomplete(); return; }
      if (e.key === 'Tab') {
        if (ac.fromArrow) { e.preventDefault(); acceptAutocomplete(); }
        else closeAutocomplete();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); return; }
    if (e.key === 'ArrowUp' && !text && historyEnabled && history.length) {
      e.preventDefault();
      if (historyIdx === -1) savedTextBeforeHistory = text;
      historyIdx = Math.min(history.length - 1, historyIdx + 1);
      text = history[historyIdx];
      autoresize();
    }
    if (e.key === 'ArrowDown' && historyIdx >= 0) {
      e.preventDefault();
      historyIdx--;
      text = historyIdx < 0 ? savedTextBeforeHistory : history[historyIdx];
      autoresize();
    }
  }

  // --- Popovers ---------------------------------------------------------------
  function togglePopover(name, e) {
    if (popover === name) { popover = null; return; }
    popover = name;
    popoverTrigger = e?.currentTarget || null;
    const trigger = e?.currentTarget;
    const wrap = trigger?.closest?.('.composer-wrap');
    if (trigger && wrap) {
      const tr = trigger.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      popoverLeft = clampPopoverLeft({ triggerLeft: tr.left - wr.left, wrapWidth: wr.width, width: POPOVER_WIDTHS[name] || 320 });
    } else popoverLeft = null;
  }
  function closePopover() {
    if (contextDialog?.open) { contextDialog.close(); return; }
    popover = null;
    popoverTrigger?.focus?.();
  }
  // Focus the first control when a popover opens (menus focus their
  // first item; Escape returns focus to the trigger via closePopover).
  // A click into another pane closes this pane's popovers (one open at a
  // time across the deck — the deck broadcasts pieweb-pane-blur).
  $effect(() => {
    if (popover) {
      requestAnimationFrame(() => {
        const panel = document.querySelector('.composer-wrap .popover');
        (panel?.querySelector(':is(input, button, select, [tabindex]):not(:disabled)') || panel)?.focus();
      });
    }
  });
  $effect(() => {
    const onPaneBlur = () => { popover = null; };
    window.addEventListener('pieweb-pane-blur', onPaneBlur);
    return () => window.removeEventListener('pieweb-pane-blur', onPaneBlur);
  });
  // Arrow/Home/End cycle the popover's controls. Inside a text/search
  // field the keys keep their editing meaning — Tab still moves on.
  function onPopoverKeydown(e) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const tag = document.activeElement?.tagName;
    const type = document.activeElement?.getAttribute?.('type');
    if ((tag === 'INPUT' && (type === 'text' || type === 'search')) || tag === 'TEXTAREA') return;
    const items = [...e.currentTarget.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])')];
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    e.preventDefault();
    if (e.key === 'Home') items[0]?.focus();
    else if (e.key === 'End') items[items.length - 1]?.focus();
    else if (e.key === 'ArrowDown') items[(idx + 1) % items.length]?.focus();
    else items[(idx - 1 + items.length) % items.length]?.focus();
  }
  function allDrafts() {
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith('pieweb:draft:') && k !== draftKey) {
          const v = JSON.parse(localStorage.getItem(k) || '{}');
          if (v.text) out.push({ key: k, text: v.text });
        }
      }
    } catch {}
    return out;
  }
  function setAsideDraft() {
    setAside = { text, attachments };
    text = ''; attachments = [];
    saveJSON(draftKey, { text: '', attachments: [] });
    autoresize();
  }
  function restoreSetAside() {
    if (!setAside) return;
    text = setAside.text; attachments = setAside.attachments;
    setAside = null;
    persistDraft(); autoresize();
  }
  async function selectModel(m) {
    closePopover();
    error = '';
    const parts = m.provider ? m : splitModel(m.name);
    try {
      await api(`${baseUrl()}/model`, { method: 'POST', body: { id: parts.name, provider: parts.provider } });
      onModelChange?.(m);
    } catch (e) {
      error = `Could not select model: ${e.message}`;
    }
  }
  function selectThinking(level) {
    popover = null;
    onThinkingChange?.(level);
    bestEffortPost('/thinking', { level });
  }
  const filteredModels = $derived(
    models.filter((m) => !modelSearch || `${m.provider || ''} ${m.name || ''}`.toLowerCase().includes(modelSearch.toLowerCase()))
  );
  const modelGroups = $derived(
    filteredModels.reduce((acc, m) => {
      const p = (m.provider || 'Other').toUpperCase();
      (acc[p] ||= []).push(m);
      return acc;
    }, {})
  );
  const filteredTools = $derived(tools.filter((t) => !toolSearch || `${t.name || ''} ${t.description || ''}`.toLowerCase().includes(toolSearch.toLowerCase())));
</script>

<svelte:window
  onkeydown={(e) => { if (e.key === 'Escape' && popover && popover !== 'context') closePopover(); }}
  onclick={(e) => { if (popover && !e.target.closest?.('.popover') && !e.target.closest?.('.context-modal') && !e.target.closest?.('[data-popover-trigger]')) popover = null; }}
/>

<div class="composer-wrap">
  {#if queued.length}
    <div class="status-row" role="status">Queued ({queued.length}): {queued[queued.length - 1]}</div>
  {:else if streaming}
    <div class="status-row" role="status">Running…{#if statusText} <span class="speed-pill">{statusText}</span>{/if}</div>
  {/if}
  {#if attaching}<p class="note" role="status">Attaching files…</p>{/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if note}<p class="note" role="status">{note}</p>{/if}

  <div class="composer-container">
    <div class="workspace-bar">
      {#if workspaceId}
        <!-- Workspace pill: the current workspace's FOLDER name (basename of
             its path, supplied as workspaceName by the pane) with a chevron;
             opens the real workspace switcher. -->
        <button type="button" class="ws-pill" data-popover-trigger aria-haspopup="true" aria-expanded={popover === 'workspace'}
          title={workspaceId} onclick={(e) => togglePopover('workspace', e)}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4h4l1 1h7v7H2z" /></svg>
          <span class="ws-name">{workspaceName || workspaceId}</span><svg class="disclosure-chevron" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
        </button>
      {/if}
      {#if git?.branch}
        <button type="button" class="ws-pill" data-popover-trigger aria-haspopup="true" aria-expanded={popover === 'worktrees'}
          title={git.path || ''} onclick={(e) => togglePopover('worktrees', e)}>⑂ {git.branch}</button>
      {/if}
      <div class="workspace-actions">
        {#if text || attachments.length}<button type="button" class="bar-btn" onclick={setAsideDraft}>Set aside</button>{/if}
        {#if setAside}<button type="button" class="bar-btn" onclick={restoreSetAside}>Restore set-aside</button>{/if}
        <button type="button" class="bar-btn bar-icon" data-popover-trigger aria-label="Templates" title="Templates" aria-haspopup="true" aria-expanded={popover === 'templates'} onclick={(e) => togglePopover('templates', e)}><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 2h4l7 7-4 4-7-7V2Zm2 2h.1" /></svg></button>
        <button type="button" class="bar-btn bar-icon" data-popover-trigger aria-label="Drafts" title="Drafts" aria-haspopup="true" aria-expanded={popover === 'drafts'} onclick={(e) => togglePopover('drafts', e)}><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 7a5.5 5.5 0 1 1 .6 3.7M2.5 3.5V7H6M8 5.5V8l2 1.5" /></svg></button>
      </div>
    </div>

    <div class="composer-box" class:drag-over={dragOver} role="group" aria-label="Composer input — drop files to attach"
      ondragover={(e) => { e.preventDefault(); dragOver = true; }}
      ondragleave={() => (dragOver = false)}
      ondrop={(e) => { e.preventDefault(); dragOver = false; addFiles(e.dataTransfer?.files); }}>
      {#if attachments.length}
        <div class="attachments-strip">
          {#each attachments as a (a.id)}
            {#if a.kind === 'image'}
              <span class="img-thumb">
                <img src={a.dataUrl || a.url} alt={a.name}>
                <button type="button" class="remove-badge" aria-label="Remove {a.name}" onclick={() => { attachments = attachments.filter((x) => x.id !== a.id); persistDraft(); }}>✕</button>
              </span>
            {:else}
              <span class="file-chip">
                {#if a.kind === 'text'}<span aria-hidden="true">✎</span>{/if}
                <span class="chip-name">{a.name}</span>
                <button type="button" class="remove-badge" aria-label="Remove {a.name}" onclick={() => { attachments = attachments.filter((x) => x.id !== a.id); persistDraft(); }}>✕</button>
              </span>
            {/if}
          {/each}
        </div>
      {/if}
      <textarea
        bind:this={textarea} bind:value={text} placeholder="Ask anything" aria-label="Message" rows="1"
        oninput={onInput} onkeydown={onComposerKeydown} onpaste={onPaste}
      ></textarea>
      {#if ac.open && ac.items.length}
        <div class="autocomplete" role="listbox" aria-label="Suggestions">
          {#each ac.items as item, i (item.value || item.label)}
            <button type="button" role="option" aria-selected={i === ac.selected} class:selected={i === ac.selected}
              onclick={() => { ac = { ...ac, selected: i }; acceptAutocomplete(); }}
              onmouseenter={() => (ac = { ...ac, selected: i })}>
              <span class="ac-label">{item.label || item.value}</span>
              {#if item.description}<span class="ac-desc">{item.description}</span>{/if}
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <div class="toolbar">
      <div class="toolbar-left">
        <button type="button" class="tool-btn" aria-label="Attach files" onclick={() => fileInput?.click()}>+</button>
        <input type="file" multiple bind:this={fileInput} hidden onchange={(e) => { addFiles(e.currentTarget.files); e.currentTarget.value = ''; }}>
        <button type="button" class="ring-btn" data-popover-trigger aria-haspopup="true" aria-expanded={popover === 'context'}
          aria-label="Context: {context ? `${context.used} of ${context.total} tokens (${contextPct}%)` : 'Context unknown'} — Click for Context Inspector"
          title="{context ? `${context.used} / ${context.total} tokens (${contextPct}%)` : 'Context unknown'} — Click for Context Inspector"
          onclick={(e) => togglePopover('context', e)}>
          <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="9" cy="9" r="6.5" fill="none" stroke="var(--border-strong)" stroke-width="2" />
            <circle cx="9" cy="9" r="6.5" fill="none" stroke={contextWarning ? 'var(--warning)' : 'var(--accent)'} stroke-width="2"
              stroke-dasharray={ringCirc} stroke-dashoffset={ringCirc * (1 - contextPct / 100)} transform="rotate(-90 9 9)" stroke-linecap="round" />
          </svg>
        </button>
        <button type="button" class="model-pill" data-popover-trigger aria-haspopup="true" aria-expanded={popover === 'model'}
          title={modelLabel(model) || 'Select model'}
          disabled={!sessionId && !workspaceId} onclick={(e) => togglePopover('model', e)}>
          {#if modelParts.provider}<span class="model-icon" aria-hidden="true">{modelParts.provider[0].toUpperCase()}</span>{/if}
          <span class="model-name">{modelDisplayName}</span><svg class="disclosure-chevron" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
        </button>
        <button type="button" class="thinking-btn" data-popover-trigger aria-haspopup="true" aria-expanded={popover === 'thinking'}
          onclick={(e) => togglePopover('thinking', e)}>
          {thinking ? thinking[0].toUpperCase() + thinking.slice(1) : 'Off'}
        </button>
        <button type="button" class="tool-btn" data-popover-trigger aria-label="Session tools" aria-haspopup="true" aria-expanded={popover === 'tools'}
          onclick={(e) => togglePopover('tools', e)}>⋯</button>
        {#if historyEnabled && history.length}
          <button type="button" class="tool-btn" aria-label="Previous prompt (history)" onclick={() => { historyIdx = 0; text = history[0]; autoresize(); }}>⌃</button>
        {/if}
      </div>
      <div class="toolbar-right">
        {#if dictationEnabled}
          <button type="button" class="tool-btn voice" class:active={voiceActive} aria-label="Voice dictation" aria-pressed={voiceActive}
            onclick={() => { voiceActive = !voiceActive; if (voiceActive) note = 'Voice dictation is not wired to a live transcription route in this build.'; else note = ''; }}>
            ◉
          </button>
        {/if}
        {#if streaming}
          {#if sendWhileWorking === 'steer'}
            <button type="button" class="steer-btn" aria-label="Steer the running turn" disabled={attaching || (!text.trim() && !attachments.length)} onclick={() => send('steer')}>↑</button>
          {/if}
          <button type="button" class="stop-btn" aria-label="Stop the running turn" onclick={stop}>■</button>
        {:else}
          <button type="button" class="send" aria-label="Send" disabled={(!text.trim() && !attachments.length) || sending || attaching || !workspaceId} onclick={() => send()}>↑</button>
        {/if}
      </div>
    </div>
  </div>

  {#if popover === 'workspace'}
    <div class="popover" role="dialog" tabindex="-1" aria-label="Switch workspace" style={popoverLeft != null ? `left:${popoverLeft}px` : undefined} onkeydown={onPopoverKeydown}>
      <h3>Workspaces</h3>
      {#if workspaces.length}
        {#each workspaces as w (w.id)}
          <button type="button" class="pop-item ws-row" onclick={() => { popover = null; if (w.id !== workspaceId) onSwitchWorkspace?.(w.id); }}>
            <span class="ws-row-name">{w.folderName || w.name || w.id}</span>
            {#if w.path}<span class="pop-desc ellipsis">{w.path}</span>{/if}
            {#if w.id === workspaceId}<span aria-hidden="true">✓</span>{/if}
          </button>
        {/each}
      {:else}
        <p class="empty">No workspaces registered.</p>
      {/if}
    </div>
  {/if}

  {#if popover === 'templates'}
    <div class="popover" role="dialog" tabindex="-1" aria-label="Prompt templates" style={popoverLeft != null ? `left:${popoverLeft}px` : undefined} onkeydown={onPopoverKeydown}>
      <h3>Prompt templates</h3>
      {#if templates.length}
        {#each templates as t (t.name)}
          <button type="button" class="pop-item" onclick={() => { text = `${text}${text ? '\n' : ''}${t.text || ''}`; popover = null; persistDraft(); autoresize(); }}>
            <span>{t.name}</span><span class="pop-action">Insert</span>
          </button>
        {/each}
      {:else}
        <p class="empty">No prompt files found.</p>
      {/if}
      <div class="pop-foot">
        <button type="button" disabled title="Creating prompt files needs the live files route (not verified)">New file</button>
        <button type="button" disabled title="Refresh needs the live files route (not verified)">Refresh</button>
      </div>
    </div>
  {/if}

  {#if popover === 'drafts'}
    <div class="popover" role="dialog" tabindex="-1" aria-label="Drafts and history" style={popoverLeft != null ? `left:${popoverLeft}px` : undefined} onkeydown={onPopoverKeydown}>
      <h3>Drafts &amp; history</h3>
      {#if setAside}
        <button type="button" class="pop-item" onclick={() => { restoreSetAside(); popover = null; }}>
          <span>Set-aside draft</span><span class="pop-action">Restore</span>
        </button>
      {/if}
      {#each allDrafts() as d (d.key)}
        <div class="pop-row">
          <button type="button" class="pop-item flex-1" onclick={() => { text = d.text; popover = null; persistDraft(); autoresize(); }}>
            <span class="ellipsis">{d.text}</span>
          </button>
          <button type="button" class="pop-action" aria-label="Delete draft" onclick={() => { try { localStorage.removeItem(d.key); } catch {} popover = null; }}>✕</button>
        </div>
      {:else}
        {#if !setAside}<p class="empty">No drafts saved.</p>{/if}
      {/each}
    </div>
  {/if}

  {#if popover === 'tools'}
    <div class="popover wide" role="dialog" tabindex="-1" aria-label="Session tools" style={popoverLeft != null ? `left:${popoverLeft}px` : undefined} onkeydown={onPopoverKeydown}>
      <h3>Session tools</h3>
      <input type="search" class="pop-search" placeholder="Search tools…" aria-label="Search tools" bind:value={toolSearch}>
      <p class="pop-count">Session Tools ({filteredTools.filter((t) => enabledTools.has(t.name)).length}/{filteredTools.length})</p>
      {#if filteredTools.length}
        {#each filteredTools as t (t.name)}
          <label class="pop-item tool-row">
            <span class="tool-info"><span class="tool-name">{t.name}</span>{#if t.description}<span class="tool-desc">{t.description}</span>{/if}</span>
            <input type="checkbox" checked={enabledTools.has(t.name)} onchange={(e) => {
              if (e.currentTarget.checked) disabledTools.delete(t.name); else disabledTools.add(t.name);
            }}>
          </label>
        {/each}
      {:else}
        <p class="empty">No tools available.</p>
      {/if}
    </div>
  {/if}

  {#if popover === 'thinking'}
    <div class="popover thinking" role="dialog" tabindex="-1" aria-label="Thinking level" style={popoverLeft != null ? `left:${popoverLeft}px` : undefined} onkeydown={onPopoverKeydown}>
      <h3>Thinking level</h3>
      {#each THINKING_LEVELS as level (level.id)}
        <button type="button" class="pop-item" class:selected={thinking === level.id} onclick={() => selectThinking(level.id)}>
          <span>{level.id[0].toUpperCase() + level.id.slice(1)}</span>
          <span class="pop-desc">{level.desc}</span>
          {#if thinking === level.id}<span aria-hidden="true">✓</span>{/if}
        </button>
      {/each}
    </div>
  {/if}

  {#if popover === 'worktrees'}
    <div class="popover" role="dialog" tabindex="-1" aria-label="Worktrees" style={popoverLeft != null ? `left:${popoverLeft}px` : undefined} onkeydown={onPopoverKeydown}>
      <h3>Worktrees</h3>
      {#if git?.isRepo === false}
        <p class="empty">Not a git repository.</p>
        <button type="button" class="pop-item" onclick={async () => { await bestEffortPost('/git/init', {}); note = 'Git init requested (best-effort; route not verified).'; popover = null; }}>Initialise git repository</button>
      {:else}
        <p class="pop-line">Current branch: <strong>{git?.branch || 'unknown'}</strong></p>
        {#if git?.path}<p class="pop-line muted">Path: {git.path}</p>{/if}
        <p class="empty">Branch creation and selection need the live git routes (not verified).</p>
      {/if}
    </div>
  {/if}

  {#if popover === 'model'}
    <div class="popover model-picker" role="dialog" tabindex="-1" aria-label="Model picker" style={popoverLeft != null ? `left:${popoverLeft}px` : undefined} onkeydown={onPopoverKeydown}>
      <div class="model-search"><svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5" /><line x1="10.6" y1="10.6" x2="14" y2="14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg><input type="search" placeholder="Search models…" aria-label="Search models" bind:value={modelSearch}></div>
      <h3>Presets</h3>
      {#if presets.length}
        {#each presets as p, i (p.name)}
          <div class="pop-row">
            <button type="button" class="pop-item flex-1" onclick={() => { selectModel({ name: p.model, provider: p.provider }); if (p.thinking) selectThinking(p.thinking); }}>
              <span>{p.name}</span><span class="pop-desc">{p.thinking || ''}</span>
            </button>
            <button type="button" class="pop-action" aria-label="Delete preset {p.name}" onclick={() => { presets = presets.filter((_, j) => j !== i); saveJSON('pieweb:presets', presets); }}>✕</button>
          </div>
        {/each}
      {:else}
        <p class="empty">No presets saved</p>
      {/if}
      <div class="preset-new">
        <input type="text" placeholder="Preset name" aria-label="Preset name" bind:value={newPresetName}>
        <button type="button" disabled={!newPresetName.trim() || !model} onclick={() => {
          presets = [...presets, { name: newPresetName.trim(), model, provider: '', thinking }];
          saveJSON('pieweb:presets', presets); newPresetName = '';
        }}>Save</button>
      </div>
      {#if !modelSearch && pinnedModels.length}
        <h3>Pinned</h3>
        {#each pinnedModels as pm (pm.name)}
          <div class="pop-row">
            <button type="button" class="pop-item flex-1" onclick={() => selectModel(pm)}>
              <span>{pm.name}</span><span class="pop-desc">{pm.context || ''}</span>
            </button>
            <button type="button" class="pop-action" aria-label="Unpin {pm.name}" onclick={() => { pinnedModels = pinnedModels.filter((m) => m.name !== pm.name); saveJSON('pieweb:pinned-models', pinnedModels); }}>✕</button>
          </div>
        {/each}
      {/if}
      {#if filteredModels.length}
        {#each Object.entries(modelGroups) as [provider, list] (provider)}
          <h3 class="provider-head">{provider}</h3>
          {#each list as m (m.name)}
            <div class="pop-row model-row">
              <button type="button" class="pop-item flex-1" onclick={() => selectModel(m)}>
                <span class="model-icon" aria-hidden="true">{(m.provider || '?')[0].toUpperCase()}</span>
                <span>{m.name}</span>
                {#if m.context}<span class="pop-desc mono">{m.context}</span>{/if}
                {#if m.imageCapable}<span aria-label="Accepts images" title="Accepts images">▦</span>{/if}
                {#if modelParts.provider === m.provider && modelParts.name === m.name}<span aria-hidden="true">✓</span>{/if}
              </button>
              <button type="button" class="pop-action pin" aria-label="Pin {m.name}" onclick={() => {
                if (!pinnedModels.some((x) => x.name === m.name)) { pinnedModels = [...pinnedModels, m]; saveJSON('pieweb:pinned-models', pinnedModels); }
              }}>⌖</button>
            </div>
          {/each}
        {/each}
      {:else}
        <p class="empty">No models available</p>
      {/if}
    </div>
  {/if}

  {#if popover === 'context'}
    <dialog class="context-modal" bind:this={contextDialog} aria-label="Context inspector"
      onclose={() => { if (popover === 'context') { popover = null; popoverTrigger?.focus?.(); } }}
      onpointerdown={(e) => { if (e.target === e.currentTarget) closePopover(); }}>
      <div class="context-sheet">
        <div class="context-head">
          <h3>Context inspector</h3>
          <button type="button" class="mini-btn" onclick={closePopover}>Refresh</button>
          <button type="button" class="mini-btn" aria-label="Close context inspector" onclick={closePopover}>✕</button>
        </div>
        {#if context}
          <p class="context-big">{contextPct}% of context used</p>
          <p class="muted">{context.used} of {context.total} tokens</p>
          <p class="muted">{context.messageCount ?? 0} messages · {context.imageCount ?? 0} images · {context.toolCount ?? 0} tool calls</p>
          {#if context.budget}
            <div class="budget">
              {#each context.budget as b (b.label)}
                <div class="budget-row">
                  <span>{b.label}</span>
                  <span class="budget-bar"><span style="width: {b.percent || 0}%"></span></span>
                  <span class="mono">{b.tokens} tokens</span>
                </div>
              {/each}
            </div>
          {/if}
          {#if context.entries}
            <h4>This session</h4>
            {#each context.entries as e, i (i)}
              <div class="ctx-entry"><span class="ctx-role">{e.role}</span><span class="ellipsis">{e.excerpt}</span><span class="mono">{e.tokens} tokens</span></div>
            {/each}
          {/if}
          <button type="button" class="mini-btn" disabled title="Compact context needs a live session route (not verified)">Compact context</button>
        {:else}
          <p class="empty">Context data not available yet — open a session to load it.</p>
        {/if}
      </div>
    </dialog>
  {/if}
</div>

<style>
  .composer-wrap { margin-top: auto; padding: 6px 20px 8px; flex: none; position: relative; }
  .composer-container { display: flex; flex-direction: column; gap: 6px; }
  .status-row { font-size: 12px; color: var(--muted); padding: 2px 4px; }
  .speed-pill { font-family: Consolas, monospace; font-size: 10px; border: 1px solid var(--border); border-radius: 10px; padding: 0 6px; }
  .error { color: var(--error); font-size: 12px; margin: 0 0 4px; }
  .note { color: var(--muted); font-size: 12px; margin: 0 0 4px; }
  .workspace-bar { display: flex; align-items: center; gap: 6px; min-height: 27px; flex-wrap: wrap; }
  .workspace-actions { margin-left: auto; display: flex; align-items: center; gap: 2px; }
  .ws-pill { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; border-radius: 5px; padding: 2px 6px; color: var(--muted); max-width: 200px; background: none; }
  .ws-pill:hover { background: var(--hover); color: var(--fg); }
  .ws-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ws-row { align-items: baseline; }
  .ws-row-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-btn { font-size: 12px; color: var(--muted); padding: 2px 8px; border-radius: 5px; }
  .bar-btn:hover:not(:disabled) { background: var(--hover); color: var(--fg); }
  .bar-icon { width: 26px; height: 26px; padding: 0; display: grid; place-items: center; }
  .composer-box {
    background: var(--surface); border: 1px solid var(--border-strong); border-radius: 11px;
    padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; position: relative;
    transition: border-color 120ms ease;
  }
  .composer-box:focus-within { border-color: var(--focus); }
  .composer-box.drag-over { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--surface)); }
  .attachments-strip { display: flex; gap: 6px; flex-wrap: wrap; }
  .img-thumb { position: relative; width: 48px; height: 48px; }
  .img-thumb img { width: 48px; height: 48px; object-fit: cover; border-radius: 6px; border: 1px solid var(--border-strong); }
  .remove-badge { position: absolute; top: -6px; right: -6px; width: 15px; height: 15px; font-size: 9px; background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 50%; display: flex; align-items: center; justify-content: center; }
  .file-chip { display: flex; align-items: center; gap: 4px; padding: 3px 7px; border: 1px solid var(--border); border-radius: 6px; font-size: 11.5px; position: relative; }
  .file-chip .remove-badge { position: static; margin-left: 2px; }
  .chip-name { max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  textarea {
    width: 100%; background: none; border: none; color: var(--fg); resize: none; font: inherit;
    min-height: 38px; max-height: 220px; outline: none; line-height: 1.5; padding: 2px;
  }
  .autocomplete {
    position: absolute; bottom: calc(100% + 6px); left: 0; right: 0; z-index: 20;
    background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 9px;
    padding: 5px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); max-height: min(240px, calc(100vh - 190px)); overflow-y: auto;
  }
  .autocomplete button { display: flex; gap: 8px; width: 100%; text-align: left; padding: 6px 8px; border-radius: 6px; font-size: 12.5px; align-items: baseline; }
  .autocomplete button.selected { background: var(--hover); }
  .ac-label { font-family: Consolas, monospace; }
  .ac-desc { color: var(--muted); font-size: 12px; }
  .toolbar { display: flex; justify-content: space-between; align-items: center; min-height: 28px; gap: 8px; }
  .toolbar-left, .toolbar-right { display: flex; align-items: center; gap: 2px; min-width: 0; }
  .tool-btn { width: 24px; height: 24px; border-radius: 5px; color: var(--muted); font-size: 14px; display: flex; align-items: center; justify-content: center; flex: none; }
  .tool-btn:hover { background: var(--hover); color: var(--fg); }
  .tool-btn.voice.active { color: var(--error); background: color-mix(in srgb, var(--error) 15%, transparent); }
  .ring-btn { width: 24px; height: 24px; border-radius: 5px; display: flex; align-items: center; justify-content: center; flex: none; }
  .ring-btn:hover { background: var(--hover); }
  .model-pill { display: flex; gap: 4px; align-items: center; height: 24px; padding: 4px 7px; border-radius: 6px; font-size: 12.5px; max-width: 240px; }
  .model-pill:hover:not(:disabled) { background: var(--hover); }
  .model-pill:disabled { opacity: .5; }
  .model-name { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .thinking-btn { padding: 4px 7px; border-radius: 6px; font-size: 12.5px; color: var(--muted); }
  .thinking-btn:hover { background: var(--hover); color: var(--fg); }
  .send, .steer-btn, .stop-btn { width: 28px; height: 28px; border-radius: 7px; background: var(--active); color: var(--fg-bright); font-size: 14px; display: flex; align-items: center; justify-content: center; }
  .send:hover:not(:disabled) { background: var(--accent); }
  .send:disabled { opacity: .4; }
  .steer-btn { background: var(--accent); color: #fff; }
  .stop-btn { background: color-mix(in srgb, var(--error) 25%, transparent); color: var(--error); font-size: 12px; margin-left: 4px; }
  .popover {
    position: absolute; bottom: 100%; left: 20px; z-index: 30; width: 320px; max-width: calc(100% - 40px);
    background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 9px;
    /* Upward-opening popovers must fit the pane above the composer: in a
       short pane (e.g. a 6-pane deck, ~418px) a 400px popover would clip
       past the viewport top. Cap by the viewport so it scrolls instead. */
    padding: 5px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); margin-bottom: 6px; max-height: min(400px, calc(100vh - 190px)); overflow-y: auto;
  }
  .popover.wide { width: 380px; }
  /* The model picker is 420px with a 460px cap — wider than
     the 380px session-tools popover, so it gets its own width. */
  .popover.model-picker { width: 420px; max-height: min(460px, calc(100vh - 190px)); }
  /* The thinking popover is 290px with 6px padding. */
  .popover.thinking { width: 290px; padding: 6px; }
  .popover h3 { font-size: 11px; font-weight: 600; color: var(--dim); margin: 6px 8px 4px; }
  .provider-head { text-transform: uppercase; }
  .pop-item { display: flex; gap: 8px; align-items: baseline; width: 100%; text-align: left; padding: 6px 8px; border-radius: 6px; font-size: 12.5px; }
  .pop-item:hover { background: var(--hover); }
  .pop-item.selected { background: var(--selected); }
  .pop-item.flex-1 { flex: 1; min-width: 0; }
  .pop-row { display: flex; align-items: center; gap: 4px; }
  .pop-action { font-size: 11px; color: var(--muted); padding: 4px 8px; border-radius: 5px; flex: none; }
  .pop-action:hover { background: var(--hover); color: var(--fg); }
  .pop-desc { color: var(--muted); font-size: 11px; }
  .pop-search, .model-search input, .preset-new input {
    width: 100%; background: var(--bg); border: 1px solid var(--border-strong); border-radius: 6px;
    color: var(--fg); padding: 6px 8px; font: inherit; font-size: 12.5px;
  }
  .model-search { display: flex; gap: 6px; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--border); }
  .model-search svg { flex: none; color: var(--muted); }
  .model-search input { border: none; padding: 0; background: none; }
  .pop-count { font-size: 11px; font-weight: 600; color: var(--dim); margin: 6px 8px; }
  .pop-foot { display: flex; gap: 8px; padding: 6px 8px; }
  .pop-foot button { font-size: 12px; color: var(--muted); }
  .pop-foot button:disabled { opacity: .5; }
  .pop-line { font-size: 12.5px; margin: 4px 8px; }
  .empty { color: var(--muted); font-size: 12.5px; margin: 8px; }
  .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .muted { color: var(--muted); }
  .mono { font-family: Consolas, monospace; font-size: 11px; }
  .tool-row { align-items: center; cursor: pointer; }
  .tool-info { display: flex; flex-direction: column; flex: 1; min-width: 0; }
  .tool-name { font-family: Consolas, monospace; font-size: 12px; }
  .tool-desc { color: var(--muted); font-size: 11.5px; }
  .model-icon { width: 18px; height: 18px; border: 1px solid var(--border-strong); border-radius: 4px; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; flex: none; }
  .model-row .pin { opacity: 0; }
  .model-row:hover .pin, .model-row:focus-within .pin { opacity: 1; }
  .preset-new { display: flex; gap: 6px; padding: 4px 8px 8px; }
  .preset-new button { font-size: 12px; border: 1px solid var(--border-strong); border-radius: 6px; padding: 4px 10px; }
  .preset-new button:disabled { opacity: .5; }
  .mini-btn { font-size: 12px; border: 1px solid var(--border-strong); border-radius: 6px; padding: 4px 10px; }
  .mini-btn:hover:not(:disabled) { background: var(--hover); }
  .mini-btn:disabled { opacity: .5; }
  .context-modal { margin: 48px auto 0; width: min(920px, calc(100% - 32px)); max-width: none; border: 0; padding: 0; background: transparent; color: var(--fg); }
  .context-modal::backdrop { background: rgba(0, 0, 0, .5); }
  .context-sheet { background: var(--surface-elevated); border: 1px solid var(--border-strong); border-radius: 11px; width: 920px; max-width: 100%; max-height: 80vh; overflow-y: auto; padding: 16px 20px; }
  .context-head { display: flex; gap: 8px; align-items: center; }
  .context-head h3 { flex: 1; margin: 0; font-size: 14px; }
  .context-big { font-size: 16px; font-weight: 600; color: var(--fg-bright); margin: 12px 0 4px; }
  .budget { display: flex; flex-direction: column; gap: 6px; margin: 12px 0; }
  .budget-row { display: grid; grid-template-columns: 140px 1fr 100px; gap: 8px; align-items: center; font-size: 12px; }
  .budget-bar { height: 6px; background: var(--border); border-radius: 3px; overflow: hidden; }
  .budget-bar span { display: block; height: 100%; background: var(--accent); }
  .ctx-entry { display: flex; gap: 8px; font-size: 12px; padding: 4px 0; border-top: 1px solid var(--border); }
  .ctx-role { color: var(--muted); flex: none; width: 64px; }
  @media (max-width: 700px) {
    .composer-wrap { padding: 6px 16px 8px; }
    .toolbar { flex-wrap: wrap; }
    .context-sheet { padding: 12px; }
    .budget-row { grid-template-columns: 100px 1fr 80px; }
  }
</style>
