// Workspace folder names — the composer workspace pill shows the current
// workspace's FOLDER name (the basename of its directory path), never a
// display name from elsewhere and never a hardcoded string. The registry
// `name` field defaults to the basename but can be a custom name, so the
// pill derives from `path` and only falls back to `name` / `id` when no
// path is available.
export function basenameOfPath(p) {
  if (typeof p !== 'string' || !p) return '';
  const trimmed = p.replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

export function workspaceFolderName(ws) {
  if (!ws || typeof ws !== 'object') return '';
  return basenameOfPath(ws.path) || (typeof ws.name === 'string' ? ws.name : '') || ws.id || '';
}
