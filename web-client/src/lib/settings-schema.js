// Built-in settings layout. Rendered when /api/settings/schema is
// missing or has no layout, so no setting becomes unreachable on an older server.
// Keys are pieweb.* web keys; VS Code-only / editor / language-server keys are
// filtered out of the web surface and never appear here. Credential-like keys
// must never be rendered — see isCredentialLike().
//
// Appearance lives in ONE place: the client settings store
// (settings-store.svelte.js, localStorage `pieweb.settings.v1`) is the live
// source of truth — it applies data-theme / data-contrast / --base-font /
// --chat-width / data-reduce-motion and propagates to every document via the
// storage event. The five appearance keys below are a VIEW onto that store:
// Settings.svelte seeds them from the store on load and writes every change
// back through it (see appearanceStorePatch / appearanceValuesFromStore), so
// a change here moves the live app exactly like the old sidebar block did.
// applySettingsEffects writes the SAME attributes in the SAME vocabulary,
// so the local document and the store never disagree.
import { chatWidthPx } from './settings.js';

export const SETTINGS_GROUPS = [
  {
    id: 'general',
    label: 'General',
    settings: [
      { key: 'pieweb.language', title: 'Language', description: 'Interface language.', type: 'select', default: 'en', enum: ['en'], enumLabels: { en: 'English' } },
      { key: 'pieweb.confirmBeforeClose', title: 'Confirm before closing a pane', description: 'Ask before a pane with unsaved work is closed.', type: 'boolean', default: true }
    ]
  },
  {
    id: 'style',
    label: 'Style & Appearance',
    settings: [
      { key: 'pieweb.theme', title: 'Theme', description: 'Colour theme for the app.', type: 'select', default: 'dark', enum: ['dark', 'light'], enumLabels: { dark: 'Dark', light: 'Light' } },
      { key: 'pieweb.fontSize', title: 'Base font size', description: 'UI base font size in pixels.', type: 'number', default: 13, min: 12, max: 15, step: 1 },
      { key: 'pieweb.chatWidth', title: 'Chat width', description: 'Width of the transcript column.', type: 'select', default: 'standard', enum: ['standard', 'relaxed', 'full'], enumLabels: { standard: 'Standard (900px)', relaxed: 'Relaxed (1400px)', full: 'Full width' } },
      { key: 'pieweb.highContrast', title: 'High contrast mode', description: 'Stronger borders and near-black surfaces.', type: 'boolean', default: false },
      { key: 'pieweb.increaseChatContrast', title: 'Increase chat contrast', description: 'Strengthen tool and thinking card borders.', type: 'boolean', default: false },
      { key: 'pieweb.reduceMotion', title: 'Reduce motion', description: 'Reduce animation and transition motion.', type: 'boolean', default: false },
      { key: 'pieweb.smoothScrolling', title: 'Smooth scrolling', description: 'Animate scrolling in the transcript.', type: 'boolean', default: true }
    ]
  },
  {
    id: 'sessions',
    label: 'Sessions & Rail',
    settings: [
      { key: 'pieweb.sidebarPosition', title: 'Sidebar position', description: 'Which side the workspace rail sits on.', type: 'select', default: 'left', enum: ['left', 'right'], enumLabels: { left: 'Left', right: 'Right' } },
      { key: 'pieweb.sidebarWidth', title: 'Sidebar width', description: 'Rail width in pixels.', type: 'number', default: 260, min: 230, max: 420, step: 10 },
      { key: 'pieweb.messageHistory', title: 'Message history', description: 'Enable history recall in the composer.', type: 'boolean', default: true }
    ]
  },
  {
    id: 'transcript',
    label: 'Transcript & Tools',
    settings: [
      { key: 'pieweb.activityPresentation', title: 'Activity presentation', description: 'How tool work between messages is grouped.', type: 'select', default: 'focused', enum: ['focused', 'card'], enumLabels: { focused: 'Focused activity', card: 'Tool group card' } },
      { key: 'pieweb.userBubbleTint', title: 'Tint user bubbles', description: 'Mix the accent colour into user message bubbles.', type: 'boolean', default: false }
    ]
  },
  {
    id: 'composer',
    label: 'Composer & Input',
    settings: [
      { key: 'pieweb.sendWhileWorking', title: 'Send while working', description: 'What happens when you send while a turn is running.', type: 'select', default: 'queue', enum: ['queue', 'steer'], enumLabels: { queue: 'Queue the message', steer: 'Steer the running turn' } },
      { key: 'pieweb.composerPlaceholder', title: 'Composer placeholder', description: 'Hint text shown in the empty composer.', type: 'text', default: 'Ask anything', placeholder: 'Ask anything' }
    ]
  },
  {
    id: 'dictation',
    label: 'Dictation & Notifications',
    settings: [
      { key: 'pieweb.dictationEnabled', title: 'Dictation', description: 'Enable voice dictation in the composer.', type: 'boolean', default: false },
      { key: 'pieweb.notificationSound', title: 'Notification sound', description: 'When notification sounds play.', type: 'select', default: 'all', enum: ['all', 'important', 'never'], enumLabels: { all: 'All events', important: 'Important only', never: 'Never' } },
      { key: 'pieweb.desktopNotifications', title: 'Desktop notifications', description: 'Show browser notifications for agent events.', type: 'boolean', default: false }
    ]
  },
  {
    id: 'suggestions',
    label: 'Suggestions',
    clientOnly: true,
    settings: [
      { key: 'pieweb.suggestionsEnabled', title: 'Prompt suggestions', description: 'Show suggested next prompts.', type: 'boolean', default: true }
    ]
  },
  {
    id: 'tools',
    label: 'Tools',
    clientOnly: true,
    settings: [
      { key: 'pieweb.enabledTools', title: 'Enabled tools', description: 'One tool name per line. Blank and duplicate entries are rejected.', type: 'list', default: [] }
    ]
  },
  {
    id: 'layout',
    label: 'Layout',
    clientOnly: true,
    settings: [
      { key: 'pieweb.paneColumns', title: 'Pane columns', description: 'Preferred deck columns when several panes are open.', type: 'select', default: 'auto', enum: ['auto', '1', '2', '3'], enumLabels: { auto: 'Automatic', 1: '1 column', 2: '2 columns', 3: '3 columns' } }
    ]
  }
];

// Credential-like fields must never be displayed.
const CREDENTIAL_RE = /(password|secret|token|api[-_ ]?key|credential|auth|private[-_ ]?key|bearer|session[-_ ]?key)/i;
export function isCredentialLike(key) {
  return CREDENTIAL_RE.test(String(key || ''));
}

export function flattenSettings(groups) {
  return (groups || []).flatMap((g) => (g.settings || []).map((s) => ({ ...s, groupId: g.id, groupLabel: g.label })));
}

export function defaultValues(groups) {
  const out = {};
  for (const s of flattenSettings(groups)) out[s.key] = s.default;
  return out;
}

export function changedKeys(values, groups) {
  const defaults = defaultValues(groups);
  return Object.keys(values).filter((k) => k in defaults && JSON.stringify(values[k]) !== JSON.stringify(defaults[k]));
}

export function countSettings(groups) {
  return flattenSettings(groups).length;
}

// Search matches title, description, and raw key, case-insensitively.
export function searchSettings(groups, query) {
  const q = String(query || '').trim().toLowerCase();
  const all = flattenSettings(groups);
  if (!q) return all;
  return all.filter((s) => `${s.title} ${s.description || ''} ${s.key}`.toLowerCase().includes(q));
}

// Appearance bridge: the five pieweb.* keys that are a view onto the client
// settings store (settings-store.svelte.js). The store is the live source of
// truth; these helpers translate between the two vocabularies so Settings and
// the store never diverge. Chat width: schema standard/relaxed/full ↔ store
// '900'/'1400'/'full'. Contrast: schema boolean ↔ store 'high'/'normal'.
// `pieweb.disableAnimations` is the retired name for reduce motion — it is
// no longer rendered, but a stored true still maps to reduceMotion here.
export const APPEARANCE_SETTING_KEYS = [
  'pieweb.theme', 'pieweb.fontSize', 'pieweb.chatWidth', 'pieweb.highContrast', 'pieweb.reduceMotion'
];

const CHAT_WIDTH_TO_STORE = { standard: '900', relaxed: '1400', full: 'full' };
const CHAT_WIDTH_FROM_STORE = { 900: 'standard', 1400: 'relaxed', full: 'full' };

export function appearanceStorePatch(values) {
  const v = values && typeof values === 'object' ? values : {};
  const patch = {};
  if (v['pieweb.theme'] === 'dark' || v['pieweb.theme'] === 'light') patch.theme = v['pieweb.theme'];
  const fontSize = Number(v['pieweb.fontSize']);
  if (Number.isFinite(fontSize)) patch.fontSize = Math.min(15, Math.max(12, Math.round(fontSize)));
  if (CHAT_WIDTH_TO_STORE[v['pieweb.chatWidth']]) patch.chatWidth = CHAT_WIDTH_TO_STORE[v['pieweb.chatWidth']];
  if (typeof v['pieweb.highContrast'] === 'boolean') patch.contrast = v['pieweb.highContrast'] ? 'high' : 'normal';
  const reduceMotion = v['pieweb.reduceMotion'] ?? v['pieweb.disableAnimations'];
  if (typeof reduceMotion === 'boolean') patch.reduceMotion = reduceMotion;
  return patch;
}

export function appearanceValuesFromStore(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  return {
    'pieweb.theme': s.theme === 'light' ? 'light' : 'dark',
    'pieweb.fontSize': Number.isFinite(Number(s.fontSize)) ? Math.min(15, Math.max(12, Math.round(Number(s.fontSize)))) : 13,
    'pieweb.chatWidth': CHAT_WIDTH_FROM_STORE[s.chatWidth] || 'standard',
    'pieweb.highContrast': s.contrast === 'high',
    'pieweb.reduceMotion': s.reduceMotion === true
  };
}

// Deep-link target for opening Settings at one group (e.g. Home's
// "Style & Appearance" button asks for 'style'). Unknown ids fall back
// to 'all' so a server schema that renames a group never strands the
// page on an empty filter.
export function resolveSettingsGroup(requested, groups) {
  if (!requested || requested === 'all') return 'all';
  return (groups || []).some((g) => g.id === requested) ? requested : 'all';
}

// Apply document-level effects for theme, fonts, contrast, and motion.
// Writes the SAME attributes in the SAME vocabulary as the settings store's
// apply() (data-theme, --base-font, --chat-width, data-contrast 'high' /
// 'normal', data-reduce-motion), so a Settings change and a store change can
// never fight over the live appearance. Previously this set root font-size
// (which nothing reads — the body font comes from --base-font) and ignored
// chat width entirely, so Settings-page appearance changes did not move the
// live app the way the sidebar block did.
export function applySettingsEffects(values) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const theme = values['pieweb.theme'];
  if (theme === 'dark' || theme === 'light') root.setAttribute('data-theme', theme);
  const fontSize = Number(values['pieweb.fontSize']);
  if (Number.isFinite(fontSize)) root.style.setProperty('--base-font', `${Math.min(15, Math.max(12, Math.round(fontSize)))}px`);
  const chatWidth = CHAT_WIDTH_TO_STORE[values['pieweb.chatWidth']];
  if (chatWidth) root.style.setProperty('--chat-width', chatWidthPx(chatWidth));
  root.setAttribute('data-contrast', values['pieweb.highContrast'] ? 'high' : 'normal');
  root.setAttribute('data-chat-contrast', values['pieweb.increaseChatContrast'] ? 'high' : 'standard');
  const reduceMotion = values['pieweb.reduceMotion'] ?? values['pieweb.disableAnimations'];
  if (typeof reduceMotion === 'boolean') root.setAttribute('data-reduce-motion', String(reduceMotion));
  // The old #pieweb-anim-off style injection is gone: theme.css already
  // zeroes animation/transition durations under [data-reduce-motion='true'].
  const legacy = document.getElementById('pieweb-anim-off');
  if (legacy) legacy.remove();
}

// Validate a value against a definition before committing.
export function isValidValue(def, value) {
  if (!def) return false;
  if (def.type === 'boolean') return typeof value === 'boolean';
  if (def.type === 'select') return (def.enum || []).includes(value);
  if (def.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    if (def.min !== undefined && value < def.min) return false;
    if (def.max !== undefined && value > def.max) return false;
    return true;
  }
  if (def.type === 'text') return typeof value === 'string';
  if (def.type === 'list') {
    if (!Array.isArray(value)) return false;
    const seen = new Set();
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim() || seen.has(item.trim())) return false;
      seen.add(item.trim());
    }
    return true;
  }
  if (def.type === 'json') {
    try { JSON.parse(typeof value === 'string' ? value : JSON.stringify(value)); return true; }
    catch { return false; }
  }
  return true;
}
