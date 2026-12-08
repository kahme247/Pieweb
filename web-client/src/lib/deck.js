// Pure pane-order / URL logic. No DOM, no Svelte.
// Pane key: workspaceId, or workspaceId~sessionId (same workspace, different sessions allowed).
export const MAX_VISIBLE_PANES = 6;

export function parsePaneKeys(search) {
  const params = new URLSearchParams(search || '');
  const panes = params.get('panes');
  // A URL may repeat a key or list more than the deck holds: duplicate keys
  // crash the keyed {#each} (svelte each_key_duplicate blanks the deck) and
  // more than MAX_VISIBLE_PANES bypasses the cap addPane() enforces, so
  // dedupe (first occurrence wins) and cap here — the single parse path.
  const dedupeCap = (keys) => [...new Set(keys.filter(Boolean))].slice(0, MAX_VISIBLE_PANES);
  if (panes) return dedupeCap(panes.split(',').map((s) => decodeURIComponent(s)));
  const ws = params.get('workspace');
  const beside = params.get('beside');
  if (ws) return dedupeCap(beside ? [ws, beside] : [ws]);
  return [];
}

export function serializePaneKeys(keys, focus, stacked = false) {
  const params = new URLSearchParams();
  if (keys.length) params.set('panes', keys.map((k) => encodeURIComponent(k)).join(','));
  if (focus) params.set('focus', focus);
  if (keys.length && stacked) params.set('layout', 'stacked');
  const s = params.toString();
  return s ? `?${s}` : '';
}

export function columnsFor(count) {
  if (count <= 1) return 1;
  if (count <= 4) return 2;
  return 3;
}

export function addPane(keys, key) {
  if (keys.includes(key)) return keys;
  if (keys.length >= MAX_VISIBLE_PANES) return null; // rejected: cap reached
  return [...keys, key];
}

export function closePane(keys, key) {
  if (keys.length <= 1) return keys;
  return keys.filter((k) => k !== key);
}

export function movePane(keys, key, dir) {
  const i = keys.indexOf(key);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= keys.length) return keys;
  const next = [...keys];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

export function reorderPane(keys, from, to) {
  if (from < 0 || from >= keys.length || to < 0 || to >= keys.length) return keys;
  const next = [...keys];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function workspaceOf(key) { return key.split('~')[0]; }
export function sessionOf(key) {
  const i = key.indexOf('~');
  return i >= 0 ? key.slice(i + 1) : null;
}

export function paneKey(workspaceId, sessionId) {
  return sessionId ? `${workspaceId}~${sessionId}` : workspaceId;
}

// Sidebar width clamp: 230–420px, default 260px.
export const SIDEBAR_MIN = 230;
export const SIDEBAR_MAX = 420;
export const SIDEBAR_DEFAULT = 260;
export function clampSidebarWidth(w) {
  const n = Number(w);
  if (!Number.isFinite(n)) return SIDEBAR_DEFAULT;
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(n)));
}

// Missing-pane detection: URL panes naming unregistered workspaces.
export function missingPanes(keys, registeredIds) {
  const reg = new Set(registeredIds || []);
  return keys.filter((k) => !reg.has(workspaceOf(k)));
}

// Focus transfer when the focused pane closes: focus goes to a neighbor.
export function focusAfterClose(keys, closedKey, focusKey) {
  if (focusKey !== closedKey) return focusKey;
  const remaining = keys.filter((k) => k !== closedKey);
  if (!remaining.length) return null;
  const i = keys.indexOf(closedKey);
  // Left neighbor first, else the new first pane.
  return remaining[Math.max(0, i - 1)];
}

// Sidebar Home highlight: is the focused pane showing Home?
// The pane document reports its home-ness to the deck ('pieweb-pane-view');
// a pane that has not reported yet is assumed Home only when it is a
// fresh workspace pane (no session in its key) — a fresh pane lands on
// Home (isFreshHome), a session pane lands on its transcript.
export function homeActiveForPane(focusKey, homeByPane) {
  if (!focusKey) return false;
  if (homeByPane && Object.prototype.hasOwnProperty.call(homeByPane, focusKey)) return !!homeByPane[focusKey];
  return !focusKey.includes('~');
}

// Relative time for the Home Continue card.
export function relativeTime(ts, now = Date.now()) {
  const t = Number(ts);
  if (!Number.isFinite(t)) return '';
  const diff = Math.max(0, now - t);
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(t).toLocaleDateString();
}

// Last-two-parent-segments line for the active workspace row.
export function parentSegments(path) {
  if (!path) return '';
  const parts = String(path).replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.slice(-2).join(' / ');
}
