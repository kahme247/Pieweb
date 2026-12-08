'use strict';
// Disabled built-in extensions (SDK 1.6.0).
//
// MECHANISM (verified against the bundled SDK):
// DefaultResourceLoader accepts `disabledBuiltinExtensions?: string[]`
// (dist/core/resource-loader.d.ts:87-88: "Built-in extensions not to load,
// by name (such as `mcp`), even when settings or `-e` enable them") and
// filters `builtin:<name>` paths out of the extension set before loading
// (dist/core/resource-loader.js:426-427). The probe confirmed it live:
// a loader built with disabledBuiltinExtensions: ['mcp'] reports
// getExtensions() == [builtin:codemode, builtin:tool-search] only, and a
// session built on it has no mcp extension; disabling codemode +
// tool-search removes the `codemode` / `tool_search` tools from
// getAllTools(). There is NO SDK API to disable a loaded extension at
// runtime and NO API to disable a non-builtin (inline / path) extension
// at all — the CLI's only builtin-disable is its `--no-mcp` flag, which
// feeds the same loader option. So the toggle applies at session-creation
// time: the worker passes the persisted list to createDefaultLiveSession
// on every start/replace, and a change takes effect on the next session
// start (new chat), never mid-turn.
//
// PERSISTENCE: this file, `wepi-disabled-extensions.json` under the Pi
// agent dir, next to the durable prompt queue (wepi-prompt-queue.json,
// same atomic-write + 0600 discipline). The SDK never reads it — it is a
// Pieweb-owned file, read by the worker only. A stale file of the same
// name may already exist in a real agent dir (e.g. 2 bytes, `[]`); this
// module treats any unreadable/corrupt content as [].
// Only the three builtin names Pieweb wires (codemode, tool-search,
// mcp) are ever persisted; anything else is dropped on load.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const KNOWN_BUILTINS = ['codemode', 'mcp', 'tool-search'];
// Display order matches the Extensions page: codemode, mcp,
// tool-search (the loader itself reports codemode, tool-search, mcp).
const BUILTIN_ORDER = ['codemode', 'mcp', 'tool-search'];

function disabledExtensionsFile(agentDir) {
  if (!agentDir || typeof agentDir !== 'string') throw new Error('agentDir is required');
  return path.join(agentDir, 'wepi-disabled-extensions.json');
}

function sanitizeDisabled(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const name of raw) {
    if (typeof name === 'string' && KNOWN_BUILTINS.includes(name) && !out.includes(name)) out.push(name);
  }
  return out.sort((a, b) => BUILTIN_ORDER.indexOf(a) - BUILTIN_ORDER.indexOf(b));
}

function readDisabledExtensions(agentDir) {
  try {
    return sanitizeDisabled(JSON.parse(fs.readFileSync(disabledExtensionsFile(agentDir), 'utf8')));
  } catch { return []; }
}

// Atomic write (tmp + rename, 0600) like queue.cjs. Returns the sanitised
// list actually stored.
function writeDisabledExtensions(agentDir, names) {
  const clean = sanitizeDisabled(names);
  const file = disabledExtensionsFile(agentDir);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return clean;
}

module.exports = {
  KNOWN_BUILTINS,
  BUILTIN_ORDER,
  disabledExtensionsFile,
  readDisabledExtensions,
  writeDisabledExtensions,
  sanitizeDisabled,
};
