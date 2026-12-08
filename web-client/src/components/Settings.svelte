<script>
  // Settings page. Fetches /api/settings/schema on mount and falls back
  // to the built-in SETTINGS_GROUPS when the response is missing or has no layout.
  // Server contracts: GET /api/settings/schema returns
  // { definitions: { key: { type, default, label, description, enum, enumLabels,
  // min, max, step } }, layout: [{ id, label, settings: [keys|defs] }],
  // clientOnlyDefinitions: {...} }; GET /api/settings returns the values object
  // (or { settings }); POST /api/settings { key, value } posts a single key.
  // Credential-like fields are never rendered — see isCredentialLike().
  import { SETTINGS_GROUPS, flattenSettings, defaultValues, changedKeys, countSettings, searchSettings, isCredentialLike, isValidValue, applySettingsEffects, APPEARANCE_SETTING_KEYS, appearanceStorePatch, appearanceValuesFromStore, resolveSettingsGroup } from '../lib/settings-schema.js';
  import { settings } from '../lib/settings-store.svelte.js';

  let { workspaceId = '', onBack = () => {}, initialGroup = 'all' } = $props();

  // Nav icons are inline SVGs (16px outline, same convention as the
  // sidebar's search/home icons) — never text glyphs. Keyed by group id;
  // a server-schema group with an unknown id gets no icon rather than a
  // glyph. Paths are static constants, never user data.
  const GROUP_ICONS = {
    general: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M12.4 3.6 11 5M5 11l-1.4 1.4"/>',
    style: '<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" stroke="none"/>',
    sessions: '<path d="M2.5 4h11M2.5 8h11M2.5 12h7"/>',
    transcript: '<path d="M6 4h8M6 8h8M6 12h8"/><circle cx="2.5" cy="4" r="1" fill="currentColor" stroke="none"/><circle cx="2.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="2.5" cy="12" r="1" fill="currentColor" stroke="none"/>',
    composer: '<path d="M11 2.8l2.2 2.2L6 12.2H3.8V10L11 2.8z"/><path d="M9.5 4.3l2.2 2.2"/>',
    dictation: '<rect x="6" y="2" width="4" height="7" rx="2"/><path d="M4 7.5a4 4 0 0 0 8 0M8 11.5V14"/>',
    suggestions: '<path d="M8 2l1.2 3.8L13 7l-3.8 1.2L8 12l-1.2-3.8L3 7l3.8-1.2L8 2z"/>',
    tools: '<path d="M10.8 2.2a3.6 3.6 0 0 0-4.7 4.3L2.4 10.2l1.4 1.4 3.7-3.7a3.6 3.6 0 0 0 4.3-4.7L9.4 5.6 8.4 4.6l2.4-2.4z"/>',
    layout: '<rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/>'
  };
  let groups = $state(SETTINGS_GROUPS);
  let schemaState = $state('loading'); // loading | server | builtin
  let schemaError = $state('');
  let values = $state(defaultValues(SETTINGS_GROUPS));
  let saveError = $state('');
  let search = $state('');
  let selectedGroup = $state('all');
  // Land on the requested group before first paint (Home deep-links to
  // 'style'). A prop must not be read inside a $state() initializer
  // (Svelte warns: the capture would go stale if the parent changed it),
  // so the seed happens here; loadSchema re-validates it against the
  // layout the server actually returns.
  $effect.pre(() => { selectedGroup = resolveSettingsGroup(initialGroup, SETTINGS_GROUPS); });
  let changedOnly = $state(false);
  let collapsed = $state({});
  let confirmResetAll = $state(false);
  let confirmResetGroup = $state(null);
  let notifyPermission = $state(typeof Notification !== 'undefined' ? Notification.permission : 'unsupported');

  let base = $derived(`/api/workspaces/${encodeURIComponent(workspaceId)}`);
  const STORAGE_KEY = 'pieweb.settings';

  function normalizeSchema(d) {
    if (!d || !Array.isArray(d.layout) || d.layout.length === 0) return null;
    const defs = d.definitions || {};
    const clientDefs = d.clientOnlyDefinitions || {};
    const allDefs = { ...defs, ...clientDefs };
    const out = [];
    for (const section of d.layout) {
      const settings = [];
      for (const entry of section.settings || []) {
        const def = typeof entry === 'string' ? allDefs[entry] : entry;
        const key = typeof entry === 'string' ? entry : entry.key;
        if (!def || !key || isCredentialLike(key)) continue;
        settings.push({ key, title: def.label || def.title || key, description: def.description || '', type: def.type || 'text', default: def.default, enum: def.enum, enumLabels: def.enumLabels || def.enumDescriptions, min: def.min, max: def.max, step: def.step });
      }
      if (settings.length) out.push({ id: section.id || section.label, label: section.label || section.id, settings });
    }
    return out.length ? out : null;
  }

  async function loadSchema() {
    schemaState = 'loading'; schemaError = '';
    try {
      const res = await fetch(`${base}/settings/schema`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      const normalized = normalizeSchema(d);
      if (!normalized) throw new Error('schema has no layout');
      groups = normalized;
      schemaState = 'server';
    } catch (e) {
      schemaError = String(e.message || e);
      groups = SETTINGS_GROUPS;
      schemaState = 'builtin';
    }
    // The requested deep-link group may not exist in the loaded layout
    // (server schema renames a group) — fall back to 'all' rather than
    // showing an empty filter.
    selectedGroup = resolveSettingsGroup(selectedGroup, groups);
    // Values: server first, then browser storage, then defaults.
    let next = defaultValues(groups);
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (stored && typeof stored === 'object') next = { ...next, ...stored };
    } catch { /* ignore corrupt storage */ }
    try {
      const res = await fetch(`${base}/settings`);
      if (res.ok) {
        const d = await res.json();
        const serverValues = d && typeof d === 'object' ? (d.settings || d) : {};
        next = { ...next, ...serverValues };
      }
    } catch { /* tolerate 404 — local values stand */ }
    values = next;
    // Appearance keys are a view onto the client settings store, which is
    // the live source of truth (it applies data-theme / --base-font /
    // --chat-width / data-contrast / data-reduce-motion and propagates to
    // the deck and every pane via the storage event). The store wins over
    // the local/server record so this page always shows the live values.
    values = { ...values, ...appearanceValuesFromStore(settings.snapshot()) };
    applySettingsEffects(values);
  }
  $effect(() => { if (workspaceId) loadSchema(); });

  // Write the page's appearance values back through the store so a change
  // here moves the live app exactly like the old sidebar block did: the
  // store applies in this document, persists to `pieweb.settings.v1`, and
  // the storage event reaches the deck and every other pane. Only changed
  // keys are sent, so unrelated store state is never touched.
  function syncAppearanceToStore() {
    const patch = appearanceStorePatch(values);
    const current = settings.snapshot();
    const diff = {};
    for (const [k, v] of Object.entries(patch)) if (current[k] !== v) diff[k] = v;
    if (Object.keys(diff).length) settings.update(diff);
  }

  let changed = $derived(changedKeys(values, groups));
  let total = $derived(countSettings(groups));
  let matches = $derived(searchSettings(groups, search));
  let visible = $derived(matches.filter((s) => {
    if (selectedGroup !== 'all' && s.groupId !== selectedGroup) return false;
    if (changedOnly && !changed.includes(s.key)) return false;
    return true;
  }));
  let visibleGroups = $derived(groups.map((g) => ({ ...g, settings: visible.filter((s) => s.groupId === g.id) })).filter((g) => g.settings.length > 0));
  let testEnabled = $derived(notifyPermission === 'granted' && (values['pieweb.notificationSound'] !== 'never' || values['pieweb.desktopNotifications']));

  async function setValue(def, value) {
    if (!isValidValue(def, value)) return;
    values = { ...values, [def.key]: value };
    if (APPEARANCE_SETTING_KEYS.includes(def.key)) syncAppearanceToStore();
    applySettingsEffects(values);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(values)); } catch { /* storage unavailable */ }
    saveError = '';
    try {
      const res = await fetch(`${base}/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: def.key, value }) });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `HTTP ${res.status}`); }
    } catch (e) { saveError = `Server warning: ${e.message || e}. Local value kept.`; }
  }
  function resetKey(def) { setValue(def, def.default); }
  function resetGroup(g) {
    const next = { ...values };
    for (const s of g.settings) next[s.key] = s.default;
    values = next; syncAppearanceToStore(); applySettingsEffects(values);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(values)); } catch {}
    confirmResetGroup = null;
  }
  function resetAll() {
    values = defaultValues(groups);
    syncAppearanceToStore();
    applySettingsEffects(values);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(values)); } catch {}
    confirmResetAll = false;
  }
  async function allowNotifications() {
    if (typeof Notification === 'undefined') return;
    try { notifyPermission = await Notification.requestPermission(); } catch { /* denied */ }
  }
  function testNotifications() {
    if (notifyPermission !== 'granted') return;
    try { new Notification('Pieweb test notification', { body: 'Notifications are working.' }); } catch { /* blocked */ }
  }
  function listText(def) { return Array.isArray(values[def.key]) ? values[def.key].join('\n') : ''; }
  function commitList(def, text) {
    const entries = text.split('\n').map((s) => s.trim()).filter(Boolean);
    if (new Set(entries).size !== entries.length) return; // duplicates rejected
    setValue(def, entries);
  }
</script>

<div class="settings-page">
  <header class="page-head">
    <button class="back" onclick={onBack} aria-label="Back">←</button>
    <h1>Settings</h1>
    <span class="pill">{total} settings</span>
    {#if changed.length}<span class="pill changed">{changed.length} changed</span>{/if}
    {#if schemaState === 'loading'}<span class="pill">schema…</span>
    {:else if schemaState === 'server'}<span class="pill ok">server schema</span>
    {:else}<button class="pill warn" title={schemaError} onclick={loadSchema}>built-in layout · retry</button>{/if}
    <span class="actions">
      <button class:active={changedOnly} aria-pressed={changedOnly} onclick={() => (changedOnly = !changedOnly)}>Changed ({changed.length})</button>
      {#if confirmResetAll}
        <span class="confirm">Reset every setting?
          <button class="danger" onclick={resetAll} disabled={changed.length === 0}>Reset all</button>
          <button onclick={() => (confirmResetAll = false)}>Cancel</button>
        </span>
      {:else}
        <button onclick={() => (confirmResetAll = true)} disabled={changed.length === 0}>Reset all</button>
      {/if}
    </span>
  </header>

  {#if saveError}<p class="error pad" role="alert">{saveError}</p>{/if}

  <div class="notify-card">
    <div><strong>Browser notifications</strong><p class="muted">Permission: {notifyPermission} · Sound: {values['pieweb.notificationSound'] || '—'}</p></div>
    <span class="notify-actions">
      <button onclick={allowNotifications} disabled={notifyPermission === 'granted'}>Allow browser notifications</button>
      <button onclick={testNotifications} disabled={!testEnabled}>Test notifications</button>
    </span>
  </div>

  <div class="search-wrap">
    <input bind:value={search} placeholder="Search settings…" aria-label="Search settings" />
    {#if search}<button class="clear" aria-label="Clear search" onclick={() => (search = '')}>✕</button>{/if}
    <p class="muted">{search ? (matches.length ? `${matches.length} matches` : `No settings match ${search}`) : ''}</p>
  </div>

  <div class="body">
    <nav class="nav" aria-label="Settings groups">
      <button class:active={selectedGroup === 'all'} title="All settings" onclick={() => (selectedGroup = 'all')}><span class="nav-label">All settings</span> <span class="count">{total}</span></button>
      {#each groups as g (g.id)}
        <button class:active={selectedGroup === g.id} title={g.label} onclick={() => (selectedGroup = g.id)}>
          {#if GROUP_ICONS[g.id]}<svg class="nav-ico" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">{@html GROUP_ICONS[g.id]}</svg>{/if}<span class="nav-label">{g.label}</span>
          <span class="count">{g.settings.length}</span>
          {#if g.settings.some((s) => changed.includes(s.key))}<span class="changed-dot" aria-label="Has changes"></span>{/if}
        </button>
      {/each}
      <div class="nav-foot">
        <button onclick={() => (collapsed = {})}>Expand all</button>
        <button onclick={() => (collapsed = Object.fromEntries(groups.map((g) => [g.id, true])))}>Collapse all</button>
      </div>
    </nav>

    <div class="content">
      {#if visibleGroups.length === 0}
        <p class="muted pad">No settings match the current filter.</p>
      {:else}
        {#each visibleGroups as g (g.id)}
          <section>
            <div class="group-head">
              <h2>{g.label}</h2>
              <span class="muted">{g.settings.length} · {g.settings.filter((s) => changed.includes(s.key)).length} changed</span>
              {#if confirmResetGroup === g.id}
                <span class="confirm">Reset {g.settings.filter((s) => changed.includes(s.key)).length} changed?
                  <button class="danger" onclick={() => resetGroup(g)}>Reset section</button>
                  <button onclick={() => (confirmResetGroup = null)}>Cancel</button>
                </span>
              {:else}
                <button onclick={() => (confirmResetGroup = g.id)} disabled={!g.settings.some((s) => changed.includes(s.key))}>Reset section</button>
              {/if}
              <button aria-expanded={!collapsed[g.id]} onclick={() => (collapsed = { ...collapsed, [g.id]: !collapsed[g.id] })}>{collapsed[g.id] ? 'Expand' : 'Collapse'}</button>
            </div>
            {#if !collapsed[g.id]}
              <div class="card">
                {#each g.settings as s (s.key)}
                  <div class="row" class:modified={changed.includes(s.key)}>
                    <div class="row-text">
                      <p class="row-title">{#if changed.includes(s.key)}<span class="dot" aria-label="Modified"></span>{/if}{s.title}</p>
                      {#if s.description}<p class="row-desc">{s.description}</p>{/if}
                      <p class="row-key">{s.key}</p>
                    </div>
                    <div class="control">
                      {#if s.type === 'boolean'}
                        <!-- Booleans are switches, not checkboxes. -->
                        <label class="switch"><span class="sr-only">{s.title}</span><input type="checkbox" checked={Boolean(values[s.key])} onchange={(e) => setValue(s, e.currentTarget.checked)} /><span class="track" aria-hidden="true"></span></label>
                      {:else if s.type === 'select'}
                        <select value={values[s.key]} onchange={(e) => setValue(s, e.currentTarget.value)} aria-label={s.title}>
                          {#each s.enum || [] as opt (opt)}<option value={opt}>{s.enumLabels?.[opt] || opt}</option>{/each}
                        </select>
                      {:else if s.type === 'number'}
                        <input type="number" value={values[s.key]} min={s.min} max={s.max} step={s.step} aria-label={s.title}
                          onchange={(e) => { const v = Number(e.currentTarget.value); if (isValidValue(s, v)) setValue(s, v); else e.currentTarget.value = values[s.key]; }} />
                      {:else if s.type === 'list'}
                        <textarea value={listText(s)} aria-label={s.title} rows="3" placeholder="One entry per line"
                          onchange={(e) => commitList(s, e.currentTarget.value)}></textarea>
                      {:else if s.type === 'json'}
                        <textarea value={typeof values[s.key] === 'string' ? values[s.key] : JSON.stringify(values[s.key] ?? s.default, null, 2)} aria-label={s.title} rows="3"
                          onchange={(e) => { try { setValue(s, JSON.parse(e.currentTarget.value)); } catch { /* invalid JSON rejected before commit */ } }}></textarea>
                      {:else}
                        <input type="text" value={values[s.key] ?? ''} placeholder={s.placeholder || ''} aria-label={s.title}
                          onchange={(e) => setValue(s, e.currentTarget.value)} />
                      {/if}
                      {#if changed.includes(s.key)}<button class="reset" onclick={() => resetKey(s)}>Reset</button>{/if}
                    </div>
                  </div>
                {/each}
              </div>
            {/if}
          </section>
        {/each}
      {/if}
    </div>
  </div>
</div>

<style>
  .settings-page { flex: 1; display: flex; flex-direction: column; overflow-y: auto; background: var(--bg); }
  .page-head { min-height: 46px; display: flex; align-items: center; gap: 8px; padding: 6px 18px; border-bottom: 1px solid var(--border); flex: none; flex-wrap: wrap; }
  .page-head h1 { font-size: 15px; margin: 0; color: var(--fg-bright); }
  .back { padding: 4px 8px; border-radius: 6px; }
  .back:hover { background: var(--hover); }
  .pill { font-size: 12px; border: 1px solid var(--border-strong); border-radius: 10px; padding: 2px 8px; color: var(--muted); }
  .pill.changed { color: var(--accent); border-color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
  .pill.ok { color: var(--success); border-color: var(--success); }
  .pill.warn { color: var(--warning); border-color: var(--warning); }
  .actions { margin-left: auto; display: flex; gap: 8px; align-items: center; }
  .actions button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 4px 10px; }
  .actions button:hover:not(:disabled) { background: var(--hover); }
  .actions button.active { background: var(--hover); }
  .actions button:disabled { opacity: .4; }
  .confirm { display: flex; gap: 6px; align-items: center; font-size: 12px; }
  .danger { color: var(--error); border-color: var(--error) !important; }
  .pad { padding: 8px 18px; }
  .error { color: var(--error); font-size: 12px; margin: 0; }
  .notify-card { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 12px 18px 0; padding: 10px 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
  .notify-card p { margin: 2px 0 0; }
  .notify-actions { display: flex; gap: 8px; }
  .notify-actions button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 5px 10px; }
  .notify-actions button:hover:not(:disabled) { background: var(--hover); }
  .notify-actions button:disabled { opacity: .4; }
  .search-wrap { width: 780px; max-width: calc(100% - 36px); margin: 0 auto; padding: 10px 18px; position: relative; }
  .search-wrap input { width: 100%; background: var(--surface); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 8px; padding: 6px 10px; font-size: 13px; }
  .search-wrap .clear { position: absolute; right: 26px; top: 16px; color: var(--muted); }
  .search-wrap p { margin: 4px 0 0; }
  .muted { color: var(--muted); font-size: 12px; }
  .body { display: flex; gap: 0; flex: 1; min-height: 0; }
  .nav { width: 210px; flex: none; padding: 0 8px 12px 18px; display: flex; flex-direction: column; gap: 2px; }
  .nav > button { display: flex; gap: 8px; align-items: center; font-size: 13px; padding: 6px 8px; border-radius: 6px; text-align: left; }
  .nav > button:hover { background: var(--hover); }
  .nav > button.active { background: var(--selected); color: var(--fg-bright); }
  .nav-ico { flex: none; color: var(--muted); }
  .nav > button.active .nav-ico { color: var(--fg-bright); }
  /* Long labels (Dictation & Notifications) truncate instead of wrapping
     to a second line in the 210px nav. */
  .nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .nav .count { color: var(--muted); font-size: 12px; flex: none; }
  .changed-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); flex: none; }
  .nav-foot { display: flex; gap: 8px; margin-top: 12px; }
  .nav-foot button { color: var(--link); font-size: 12px; }
  .content { flex: 1; min-width: 0; overflow-y: auto; padding: 0 18px 24px; }
  .content section { width: 780px; max-width: 100%; margin: 0 auto 20px; }
  .group-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
  .group-head h2 { font-size: 13px; margin: 0; color: var(--fg-bright); }
  .group-head button { border: 1px solid var(--border-strong); border-radius: 6px; padding: 3px 8px; font-size: 12px; }
  .group-head button:hover:not(:disabled) { background: var(--hover); }
  .group-head button:disabled { opacity: .4; }
  .card { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); overflow: hidden; }
  .row { display: flex; gap: 16px; padding: 11px 14px; border-bottom: 1px solid var(--border); align-items: flex-start; }
  .row:last-child { border-bottom: none; }
  /* Modified marker as an inset shadow, not a border: a 2px border-left
     shifted the row's text 2px right of every unmodified row. */
  .row.modified { box-shadow: inset 2px 0 0 var(--accent); }
  .row-text { flex: 1; min-width: 0; max-width: 46ch; }
  .row-title { margin: 0; font-size: 13px; color: var(--fg-bright); display: flex; gap: 6px; align-items: center; }
  .row-title .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); flex: none; }
  .row-desc { margin: 2px 0 0; font-size: 12px; color: var(--muted); }
  .row-key { margin: 2px 0 0; font-size: 11px; color: var(--dim); font-family: Consolas, monospace; }
  .control { display: flex; gap: 8px; align-items: center; flex: none; }
  .control select, .control input[type='text'], .control input[type='number'], .control textarea { background: var(--surface-soft); color: var(--fg); border: 1px solid var(--border-strong); border-radius: 6px; padding: 5px 8px; font: inherit; }
  .control textarea { width: 220px; }
  /* Boolean switch: 34×20 track, 16px knob, accent when on.
     The native checkbox stays in the DOM (keyboard + screen reader) and
     is visually replaced by the track. */
  .switch { position: relative; display: inline-flex; width: 34px; height: 20px; flex: none; cursor: pointer; }
  .switch input { position: absolute; inset: 0; width: 34px; height: 20px; margin: 0; opacity: 0; cursor: pointer; }
  .switch .track { width: 34px; height: 20px; border-radius: 10px; background: var(--border-strong); transition: background 120ms ease; position: relative; flex: none; }
  .switch .track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform 120ms ease; }
  .switch input:checked + .track { background: var(--accent); }
  .switch input:checked + .track::after { transform: translateX(14px); }
  .switch input:focus-visible + .track { outline: 2px solid var(--focus); outline-offset: 2px; }
  .reset { color: var(--link); font-size: 12px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  @media (max-width: 700px) {
    .body { flex-direction: column; }
    .nav { width: 100%; flex-direction: row; overflow-x: auto; padding: 0 12px 8px; -webkit-mask-image: linear-gradient(90deg, transparent, #000 16px, #000 calc(100% - 16px), transparent); mask-image: linear-gradient(90deg, transparent, #000 16px, #000 calc(100% - 16px), transparent); }
    .nav > button { white-space: nowrap; }
    .nav-foot { display: none; }
    .content { padding: 0 16px 16px; }
  }
</style>
