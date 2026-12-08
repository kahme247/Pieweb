'use strict';
// Shared error sanitiser.
//
// Host filesystem paths must never reach the user in error text — the SDK
// embeds them in otherwise useful messages, e.g. the no-API-key error:
//
//   No API key found for the selected model.
//
//   Use /login to log into a provider via OAuth or API key. See:
//     /home/<user>/projects/pieweb/node_modules/@earendil-works/pi-coding-agent/docs/providers.md
//     /home/<user>/projects/pieweb/node_modules/@earendil-works/pi-coding-agent/docs/models.md
//
// sanitizeErrorMessage() strips every absolute host path while keeping the
// message's meaning: the first line, the /login guidance, and the doc file
// names (providers.md / models.md) survive; the directories that locate
// them on this host do not.
//
// Rules:
// - Absolute Unix paths with 2+ segments (/home/<user>/…, /tmp/…, …) are
//   replaced by their file basename when it looks like a file (contains a
//   dot, e.g. providers.md, pi-loader.cjs), else by "[path]" — so a bare
//   home directory (/home/<user>) never leaks even the username.
// - Single-segment slash commands (/login, /model) are NOT paths and are
//   left alone; relative paths (docs/providers.md) are left alone.
// - Windows drive paths (C:\…) and ~/… paths get the same treatment.
// - http(s) URLs are preserved verbatim (they are not host paths);
//   file:// URLs are treated as the path they name.
// - Nothing is added: no credential, token, or invented guidance.
const URL_PLACEHOLDER = '\u0000URL\u0000';

function basenameOrPlaceholder(p) {
  const base = p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  // A file-like basename (has a dot, not just a leading dot) is safe to
  // keep: "providers.md" names a doc, not a location on this host.
  if (base.includes('.') && !base.startsWith('.')) return base;
  return '[path]';
}

const HOST_ROOTS = new Set([
  'home', 'Users', 'tmp', 'var', 'opt', 'usr', 'etc', 'root', 'workspace',
  'srv', 'mnt', 'media', 'private', 'data', 'app', 'code', 'work',
]);

function looksLikeHostPath(m) {
  const first = m.split('/').filter(Boolean)[0] || '';
  if (HOST_ROOTS.has(first)) return true;
  if (m.includes('node_modules')) return true;
  // A 2+-segment path ending in a file name (has an extension) is a host
  // path even under an unfamiliar root; a route like /api/prompt (no root,
  // no extension) is not, and is left alone.
  const base = m.replace(/\/+$/, '').split('/').pop() || '';
  return base.includes('.') && !base.startsWith('.');
}

function sanitizeErrorMessage(input) {
  let text;
  if (input == null) text = 'unknown error';
  else if (typeof input === 'string') text = input;
  else if (input instanceof Error) text = input.message || String(input);
  else text = String(input);
  if (!text) text = 'unknown error';

  // Preserve http(s) URLs verbatim while path-stripping runs.
  const urls = [];
  text = text.replace(/https?:\/\/[^\s'"<>]+/g, (m) => {
    urls.push(m);
    return `${URL_PLACEHOLDER}${urls.length - 1}\u0000`;
  });
  // file:///home/… is a path, not a URL to preserve: drop the scheme.
  text = text.replace(/file:\/\/[^\s'"<>]+/gi, (url) => basenameOrPlaceholder(url.slice(7).split(/[?#]/, 1)[0]));

  // Windows drive / UNC paths: C:\Users\…\file.txt, \\host\share\file.
  text = text.replace(
    /(?:[A-Za-z]:\\|\\\\)[^\s'"<>:|]+/g,
    (m) => basenameOrPlaceholder(m),
  );
  // ~/… paths (home-relative, no leading slash needed to leak the user).
  text = text.replace(
    /~(?:\/[A-Za-z0-9._~%+\-@]+){1,}(?::\d+){0,2}/g,
    (m) => basenameOrPlaceholder(m),
  );
  // Absolute Unix paths with 2+ segments. The {2,} is load-bearing:
  // "/login" and "/model" are single-segment commands, not paths.
  // Trailing :line[:col] (stack traces) is consumed so it does not dangle.
  // looksLikeHostPath() guards the replace so API routes (/api/prompt)
  // are left alone — only host-rooted, node_modules, or file-ending
  // paths are stripped.
  text = text.replace(
    /(?:\/[A-Za-z0-9._~%+\-@]+){2,}(?::\d+){0,2}\/?/g,
    (m) => (looksLikeHostPath(m) ? basenameOrPlaceholder(m) : m),
  );

  // Restore preserved URLs.
  text = text.replace(new RegExp(`${URL_PLACEHOLDER}(\\d+)\u0000`, 'g'), (_, i) => urls[Number(i)] || '');
  // Tidy up: collapse 3+ blank lines, trim. Never truncate here — callers
  // that need a size cap (redactError) apply it after sanitising.
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text || 'unknown error';
}

module.exports = { sanitizeErrorMessage };
