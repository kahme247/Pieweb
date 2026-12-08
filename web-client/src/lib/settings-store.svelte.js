// Reactive settings store for the client-only appearance settings.
// Browser-persisted client-only keys (theme, contrast, density, sidebar
// geometry). Applied to documentElement as data-theme / data-contrast and
// CSS custom properties so both the deck document and each pane document
// (a separate document per iframe) pick them up from localStorage.
import { DEFAULT_SETTINGS, SETTINGS_KEY, normalizeSettings, chatWidthPx } from './settings.js';

export class SettingsStore {
  theme = $state(DEFAULT_SETTINGS.theme);
  contrast = $state(DEFAULT_SETTINGS.contrast);
  fontSize = $state(DEFAULT_SETTINGS.fontSize);
  chatWidth = $state(DEFAULT_SETTINGS.chatWidth);
  sidebarWidth = $state(DEFAULT_SETTINGS.sidebarWidth);
  sidebarCollapsed = $state(DEFAULT_SETTINGS.sidebarCollapsed);
  reduceMotion = $state(DEFAULT_SETTINGS.reduceMotion);
  smoothScrolling = $state(DEFAULT_SETTINGS.smoothScrolling);

  constructor() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) Object.assign(this, normalizeSettings(JSON.parse(raw)));
    } catch { /* corrupted storage: keep defaults */ }
    this.apply();
    // Live propagation: the deck and each pane iframe are separate
    // documents sharing one localStorage. A write in the deck fires a
    // storage event in every other document — re-read and apply so a
    // theme/font/chat-width change reaches panes without a reload.
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        if (e.key === SETTINGS_KEY) this.reload();
      });
    }
  }

  reload() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) Object.assign(this, normalizeSettings(JSON.parse(raw)));
    } catch { /* corrupted storage: keep current values */ }
    this.apply();
  }

  update(patch) {
    Object.assign(this, normalizeSettings({ ...this.snapshot(), ...patch }));
    this.save();
    this.apply();
  }

  snapshot() {
    return {
      theme: this.theme, contrast: this.contrast, fontSize: this.fontSize,
      chatWidth: this.chatWidth, sidebarWidth: this.sidebarWidth,
      sidebarCollapsed: this.sidebarCollapsed, reduceMotion: this.reduceMotion,
      smoothScrolling: this.smoothScrolling
    };
  }

  save() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.snapshot())); } catch { /* storage unavailable */ }
  }

  apply() {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.dataset.theme = this.theme;
    root.dataset.contrast = this.contrast;
    root.dataset.reduceMotion = String(this.reduceMotion);
    root.style.setProperty('--base-font', `${this.fontSize}px`);
    root.style.setProperty('--chat-width', chatWidthPx(this.chatWidth));
  }
}

export const settings = new SettingsStore();
