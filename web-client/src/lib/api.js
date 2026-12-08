// Error sanitiser — client-side defence in depth. The server is the
// primary layer (web-server/sanitize-error.cjs strips host paths at the
// source); this ESM port applies the same rules to
// any error text the client displays, so a raw SDK string that ever reaches
// the browser still cannot render a host path. Keep the two in sync:
// absolute host paths (2+ segments) -> file basename or "[path]"; single-
// segment commands (/login, /model) and relative paths are left alone.
const URL_PLACEHOLDER = '\u0000URL\u0000';
const HOST_ROOTS = new Set([
  'home', 'Users', 'tmp', 'var', 'opt', 'usr', 'etc', 'root', 'workspace',
  'srv', 'mnt', 'media', 'private', 'data', 'app', 'code', 'work',
]);
function basenameOrPlaceholder(p) {
  const base = p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  if (base.includes('.') && !base.startsWith('.')) return base;
  return '[path]';
}
function looksLikeHostPath(m) {
  const first = m.split('/').filter(Boolean)[0] || '';
  if (HOST_ROOTS.has(first)) return true;
  if (m.includes('node_modules')) return true;
  const base = m.replace(/\/+$/, '').split('/').pop() || '';
  return base.includes('.') && !base.startsWith('.');
}
export function sanitizeErrorMessage(input) {
  let text;
  if (input == null) text = 'unknown error';
  else if (typeof input === 'string') text = input;
  else if (input instanceof Error) text = input.message || String(input);
  else text = String(input);
  if (!text) text = 'unknown error';
  const urls = [];
  text = text.replace(/https?:\/\/[^\s'"<>]+/g, (m) => {
    urls.push(m);
    return `${URL_PLACEHOLDER}${urls.length - 1}\u0000`;
  });
  text = text.replace(/file:\/\/[^\s'"<>]+/gi, (url) => basenameOrPlaceholder(url.slice(7).split(/[?#]/, 1)[0]));
  text = text.replace(/(?:[A-Za-z]:\\|\\\\)[^\s'"<>:|]+/g, (m) => basenameOrPlaceholder(m));
  text = text.replace(/~(?:\/[A-Za-z0-9._~%+\-@]+){1,}(?::\d+){0,2}/g, (m) => basenameOrPlaceholder(m));
  text = text.replace(
    /(?:\/[A-Za-z0-9._~%+\-@]+){2,}(?::\d+){0,2}\/?/g,
    (m) => (looksLikeHostPath(m) ? basenameOrPlaceholder(m) : m),
  );
  text = text.replace(new RegExp(`${URL_PLACEHOLDER}(\\d+)\u0000`, 'g'), (_, i) => urls[Number(i)] || '');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text || 'unknown error';
}

// JSON client for the supervisor/worker API. No credentials ever in URLs.
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
  if (!res.ok) throw new Error(sanitizeErrorMessage((data && data.error) || `HTTP ${res.status}`));
  return data;
}
export const getWorkspaces = () => api('/api/workspaces');
// Workspace settings: GET /api/workspaces/:id/settings returns
// { settings } — web keys such as pieweb.dictationEnabled live there.
export const getWorkspaceSettings = (workspaceId) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/settings`);
// Split a model into { provider, name } from the metadata the session
// actually carries — object {provider, id/name} or a "provider/name"
// string. The provider part is what the model pill's icon is derived
// from (first letter, uppercase); never a hardcoded provider or icon.
export function splitModel(model) {
  if (!model) return { provider: '', name: '' };
  if (typeof model === 'object') {
    return {
      provider: model.provider || '',
      name: model.name || model.id || model.model || ''
    };
  }
  if (typeof model === 'string') {
    const i = model.indexOf('/');
    if (i > 0) return { provider: model.slice(0, i), name: model.slice(i + 1) };
    return { provider: '', name: model };
  }
  return { provider: '', name: String(model) };
}
// Model label for display: the server sends model as {provider, id}
// (or a plain string from older payloads). Never render the object raw.
export function modelLabel(model) {
  if (!model) return '';
  if (typeof model === 'string') return model;
  if (typeof model === 'object') {
    const name = model.name || model.id || model.model || '';
    const provider = model.provider || '';
    // The no-model placeholder is {provider:'unknown', id:'unknown'} —
    // render it as a single "unknown", not "unknown/unknown".
    if (provider === 'unknown' && (name === 'unknown' || !name)) return 'unknown';
    if (provider && name) return `${provider}/${name}`;
    return name || provider || '';
  }
  return String(model);
}
export const addWorkspace = (path) => api('/api/workspaces', { method: 'POST', body: { path } });
export const getState = (workspaceId, sessionId) =>
  api(sessionId ? `/api/workspaces/${workspaceId}/session-panes/${sessionId}/state` : `/api/workspaces/${workspaceId}/state`);
// Session-pane claim/release: opening a session pane
// claims the session through the supervisor's ready route (a session the
// workspace worker holds — e.g. a fresh fork — is transferred to the
// pane; a session another pane owns 409s), and closing/replacing a pane
// releases its worker so it does not linger stale for the supervisor's
// life. Both are best-effort from the caller's side: the supervisor also
// claims on the proxy/SSE paths and releases on worker exit.
export const readySessionPane = (workspaceId, sessionId, pane) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-panes/${encodeURIComponent(sessionId)}/ready${pane ? `?pane=${encodeURIComponent(pane)}` : ''}`);
export const releaseSessionPane = (workspaceId, sessionId) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/session-panes/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
// Read-only transcript restore: GET /api/sessions/:id/transcript
// on the workspace worker. Returns { sessionId, live, uiMessages,
// thinkingLevel, model } — uiMessages only, no duplicated SDK shapes.
export const getTranscript = (workspaceId, sessionId) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/transcript`);
// Best-effort prompt/abort posts. The supervisor answers /prompt with
// 202; /abort has no route yet, so callers must tolerate a 404.
export const postPrompt = (workspaceId, body) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/prompt`, { method: 'POST', body });
export const postAbort = (workspaceId) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/abort`, { method: 'POST', body: {} });
// Session fork / rename (server routes, proxied to the workspace worker).
export const forkSession = (workspaceId, sessionId, entryId) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/fork`, {
    method: 'POST', body: entryId ? { entryId } : {},
  });
export const renameSession = (workspaceId, sessionId, name) =>
  api(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH', body: { name },
  });
