// Pure settings helpers, including the client-only appearance keys.
// Kept free of Svelte runes so node --test can cover them; the reactive
// wrapper lives in settings-store.svelte.js.
export const THEMES = ['dark', 'light'];
export const CHAT_WIDTHS = ['900', '1400', 'full'];
export const SETTINGS_KEY = 'pieweb.settings.v1';
export const SESSION_PREFS_KEY = 'pieweb.session-prefs.v1';
export const LAST_SESSION_KEY = 'pieweb.last-session.v1';

export const DEFAULT_SETTINGS = Object.freeze({
  theme: 'dark',
  contrast: 'normal', // 'normal' | 'high'
  fontSize: 13, // 12–15
  chatWidth: '900', // '900' | '1400' | 'full'
  sidebarWidth: 260,
  sidebarCollapsed: false,
  reduceMotion: false,
  smoothScrolling: true
});

export function clampFontSize(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return DEFAULT_SETTINGS.fontSize;
  return Math.min(15, Math.max(12, Math.round(v)));
}

export function chatWidthPx(width) {
  if (width === '1400') return '1400px';
  if (width === 'full') return '100%';
  return '900px';
}

export function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    theme: THEMES.includes(r.theme) ? r.theme : DEFAULT_SETTINGS.theme,
    contrast: r.contrast === 'high' ? 'high' : 'normal',
    fontSize: clampFontSize(r.fontSize),
    chatWidth: CHAT_WIDTHS.includes(r.chatWidth) ? r.chatWidth : DEFAULT_SETTINGS.chatWidth,
    sidebarWidth: (() => {
      const n = Number(r.sidebarWidth);
      return Number.isFinite(n) ? Math.min(420, Math.max(230, Math.round(n))) : DEFAULT_SETTINGS.sidebarWidth;
    })(),
    sidebarCollapsed: r.sidebarCollapsed === true,
    reduceMotion: r.reduceMotion === true,
    smoothScrolling: r.smoothScrolling !== false
  };
}

export function parseSettings(text) {
  try { return normalizeSettings(JSON.parse(text)); }
  catch { return { ...DEFAULT_SETTINGS }; }
}
