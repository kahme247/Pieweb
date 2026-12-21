'use strict';
// Settings mutation support.
//
// Two namespaces share POST/PATCH /api/settings:
//
//  1. `pieweb.*` — web-only keys (theme, font size, …). No Pi SDK key
//     exists for these; they persist in the worker's web-settings.json
//     file (state.settings), the per-workspace/per-pane file.
//
//  2. Pi SDK keys — the 62 properties of the shipped settings schema
//     (schemas/settings.schema.json). SettingsManager (dist/core/
//     settings-manager.d.ts) has NO generic set(key, value): persistence
//     goes through typed setters (setTheme, setCompactionEnabled, …)
//     followed by flush(). applyOverrides() is in-memory ONLY — probed
//     against SDK 1.6.0: overrides show up in
//     getSettings() but flush() writes no file and a fresh manager reads
//     them back as unset. So a key is persistable ONLY when a typed
//     setter exists for it; keys without one stay honestly 501 (see
//     UNSUPPORTED_SDK_KEYS below for the exact per-key reason).
//
// Validation is driven by the shipped schema JSON (type / enum / const /
// minimum / maximum / minItems), never by a hand-written copy of it.
// Values are read back through the typed getters after flush(), so the
// response reports the effective stored value (e.g. editorPaddingX is
// clamped to 3 by the SDK even though the schema states no maximum).
const { loadSettingsSchema } = require('./live-session.cjs');

const WEB_KEY_RE = /^pieweb\.[A-Za-z][A-Za-z0-9]*$/;
// Same credential pattern the client uses (settings-schema.js).
const CREDENTIAL_RE = /(password|secret|token|api[-_ ]?key|credential|auth|private[-_ ]?key|bearer|session[-_ ]?key)/i;

function validateWebKey(key, value) {
  if (!WEB_KEY_RE.test(key)) return `unknown web setting key ${key}`;
  if (CREDENTIAL_RE.test(key)) return `credential-like setting key ${key} is not settable`;
  if (value === undefined) return `setting ${key} has no value`;
  try { JSON.stringify(value); } catch { return `setting ${key} value is not JSON-serializable`; }
  return null;
}

// ---- Schema-driven validation -------------------------------------------
function resolveRef(schema, node) {
  let cur = node;
  for (let i = 0; i < 5 && cur && typeof cur === 'object' && typeof cur.$ref === 'string'; i++) {
    const m = cur.$ref.match(/^#\/\$defs\/([^/]+)$/);
    if (!m || !schema.$defs || !schema.$defs[m[1]]) break;
    cur = schema.$defs[m[1]];
  }
  return cur;
}

// Schema node for a (possibly dotted) key, or null when the key is unknown.
// Dotted segments after a patternProperties node (modelThinkingLevels.<id>)
// resolve against that node's value schema.
function schemaForKey(schema, key) {
  if (!schema || !schema.properties) return null;
  const parts = String(key).split('.');
  let cur = { properties: schema.properties };
  for (const part of parts) {
    if (cur.properties && Object.prototype.hasOwnProperty.call(cur.properties, part)) {
      cur = cur.properties[part];
      continue;
    }
    if (cur.patternProperties) {
      const vals = Object.values(cur.patternProperties);
      if (vals.length) { cur = vals[0]; continue; }
    }
    return null;
  }
  return resolveRef(schema, cur);
}

function validateValue(node, value, schema, key) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node.anyOf)) {
    const errors = [];
    for (const branch of node.anyOf) {
      const e = validateValue(branch, value, schema, key);
      if (!e) return null;
      errors.push(e);
    }
    const allowed = node.anyOf.map((b) => {
      const r = resolveRef(schema, b);
      return r && r.const !== undefined ? JSON.stringify(r.const) : (r && r.type) || '?';
    }).join(', ');
    return `invalid value for ${key}: expected one of ${allowed}`;
  }
  if (Array.isArray(node.enum) && !node.enum.includes(value)) {
    return `invalid value for ${key}: expected one of ${node.enum.map((v) => JSON.stringify(v)).join(', ')}`;
  }
  if (node.const !== undefined && value !== node.const) {
    return `invalid value for ${key}: expected ${JSON.stringify(node.const)}`;
  }
  if (node.type) {
    const t = node.type;
    if (t === 'string' && typeof value !== 'string') return `invalid value for ${key}: expected a string`;
    if (t === 'boolean' && typeof value !== 'boolean') return `invalid value for ${key}: expected a boolean`;
    if (t === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) return `invalid value for ${key}: expected an integer`;
    if (t === 'number' && typeof value !== 'number') return `invalid value for ${key}: expected a number`;
    if (t === 'array') {
      if (!Array.isArray(value)) return `invalid value for ${key}: expected an array`;
      if (node.minItems !== undefined && value.length < node.minItems) return `invalid value for ${key}: expected at least ${node.minItems} items`;
      if (node.items) {
        for (let i = 0; i < value.length; i++) {
          const e = validateValue(node.items, value[i], schema, `${key}[${i}]`);
          if (e) return e;
        }
      }
    }
    if (t === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `invalid value for ${key}: expected an object`;
      if (node.properties) {
        for (const [sub, subVal] of Object.entries(value)) {
          if (Object.prototype.hasOwnProperty.call(node.properties, sub)) {
            const e = validateValue(node.properties[sub], subVal, schema, `${key}.${sub}`);
            if (e) return e;
          } else if (!node.patternProperties) {
            return `unknown setting ${key}.${sub}`;
          } else {
            const pat = Object.values(node.patternProperties)[0];
            const e = validateValue(pat, subVal, schema, `${key}.${sub}`);
            if (e) return e;
          }
        }
      }
    }
  }
  if (typeof value === 'number') {
    if (node.minimum !== undefined && value < node.minimum) return `invalid value for ${key}: below minimum ${node.minimum}`;
    if (node.maximum !== undefined && value > node.maximum) return `invalid value for ${key}: above maximum ${node.maximum}`;
  }
  return null;
}

// ---- SDK setter table ----------------------------------------------------
// One entry per persistable SDK key. `apply` calls the typed setter;
// `read` reports the effective value through the matching typed getter
// (probed 2026-11-25: every setter below survives flush() + a fresh
// SettingsManager.create() read-back against a temp agent dir).
// Dotted keys map to a sub-setting (e.g. terminal.showImages).
// Whole-object keys (compaction, retry, terminal, images, markdown,
// notices, warnings, modelThinkingLevels) expand into their supported subkeys.
const SDK_SETTERS = {
  defaultProvider: { apply: (m, v) => m.setDefaultProvider(v), read: (m) => m.getDefaultProvider() },
  defaultModel: { apply: (m, v) => m.setDefaultModel(v), read: (m) => m.getDefaultModel() },
  defaultThinkingLevel: { apply: (m, v) => m.setDefaultThinkingLevel(v), read: (m) => m.getDefaultThinkingLevel() },
  transport: { apply: (m, v) => m.setTransport(v), read: (m) => m.getTransport() },
  sessionShareDestination: { apply: (m, v) => m.setSessionShareDestination(v), read: (m) => m.getSessionShareDestination() },
  steeringMode: { apply: (m, v) => m.setSteeringMode(v), read: (m) => m.getSteeringMode() },
  followUpMode: { apply: (m, v) => m.setFollowUpMode(v), read: (m) => m.getFollowUpMode() },
  theme: { apply: (m, v) => m.setTheme(v), read: (m) => m.getTheme() },
  hideThinkingBlock: { apply: (m, v) => m.setHideThinkingBlock(v), read: (m) => m.getHideThinkingBlock() },
  shellPath: { apply: (m, v) => m.setShellPath(v), read: (m) => m.getShellPath() },
  quietStartup: { apply: (m, v) => m.setQuietStartup(v), read: (m) => m.getQuietStartup() },
  defaultProjectTrust: { apply: (m, v) => m.setDefaultProjectTrust(v), read: (m) => m.getDefaultProjectTrust() },
  shellCommandPrefix: { apply: (m, v) => m.setShellCommandPrefix(v), read: (m) => m.getShellCommandPrefix() },
  npmCommand: { apply: (m, v) => m.setNpmCommand(v), read: (m) => m.getNpmCommand() },
  collapseChangelog: { apply: (m, v) => m.setCollapseChangelog(v), read: (m) => m.getCollapseChangelog() },
  enableAnalytics: { apply: (m, v) => m.setEnableAnalytics(v), read: (m) => m.getEnableAnalytics() },
  packages: { apply: (m, v) => m.setPackages(v), read: (m) => m.getPackages() },
  extensions: { apply: (m, v) => m.setExtensionPaths(v), read: (m) => m.getExtensionPaths() },
  skills: { apply: (m, v) => m.setSkillPaths(v), read: (m) => m.getSkillPaths() },
  prompts: { apply: (m, v) => m.setPromptTemplatePaths(v), read: (m) => m.getPromptTemplatePaths() },
  themes: { apply: (m, v) => m.setThemePaths(v), read: (m) => m.getThemePaths() },
  enableSkillCommands: { apply: (m, v) => m.setEnableSkillCommands(v), read: (m) => m.getEnableSkillCommands() },
  enabledModels: { apply: (m, v) => m.setEnabledModels(v), read: (m) => m.getEnabledModels() },
  doubleEscapeAction: { apply: (m, v) => m.setDoubleEscapeAction(v), read: (m) => m.getDoubleEscapeAction() },
  treeFilterMode: { apply: (m, v) => m.setTreeFilterMode(v), read: (m) => m.getTreeFilterMode() },
  editorPaddingX: { apply: (m, v) => m.setEditorPaddingX(v), read: (m) => m.getEditorPaddingX() },
  outputPad: { apply: (m, v) => m.setOutputPad(v), read: (m) => m.getOutputPad() },
  autocompleteMaxVisible: { apply: (m, v) => m.setAutocompleteMaxVisible(v), read: (m) => m.getAutocompleteMaxVisible() },
  showHardwareCursor: { apply: (m, v) => m.setShowHardwareCursor(v), read: (m) => m.getShowHardwareCursor() },
  httpIdleTimeoutMs: { apply: (m, v) => m.setHttpIdleTimeoutMs(v), read: (m) => m.getHttpIdleTimeoutMs() },
  cacheWarming: { apply: (m, v) => m.setCacheWarmingMode(v), read: (m) => m.getCacheWarmingMode() },
  tuiMode: { apply: (m, v) => m.setTuiMode(v), read: (m) => m.getTuiMode() },
  fullscreenExitOutput: { apply: (m, v) => m.setFullscreenExitOutput(v), read: (m) => m.getFullscreenExitOutput() },
  fullscreenScrollbar: { apply: (m, v) => m.setFullscreenScrollbar(v), read: (m) => m.getFullscreenScrollbar() },
  fullscreenCopyOnSelect: { apply: (m, v) => m.setFullscreenCopyOnSelect(v), read: (m) => m.getFullscreenCopyOnSelect() },
  fullscreenWheelScrollLines: { apply: (m, v) => m.setFullscreenWheelScrollLines(v), read: (m) => m.getFullscreenWheelScrollLines() },
  'compaction.enabled': { apply: (m, v) => m.setCompactionEnabled(v), read: (m) => m.getCompactionEnabled() },
  'retry.enabled': { apply: (m, v) => m.setRetryEnabled(v), read: (m) => m.getRetryEnabled() },
  'terminal.showImages': { apply: (m, v) => m.setShowImages(v), read: (m) => m.getShowImages() },
  'terminal.imageWidthCells': { apply: (m, v) => m.setImageWidthCells(v), read: (m) => m.getImageWidthCells() },
  'terminal.clearOnShrink': { apply: (m, v) => m.setClearOnShrink(v), read: (m) => m.getClearOnShrink() },
  'terminal.showTerminalProgress': { apply: (m, v) => m.setShowTerminalProgress(v), read: (m) => m.getShowTerminalProgress() },
  'images.autoResize': { apply: (m, v) => m.setImageAutoResize(v), read: (m) => m.getImageAutoResize() },
  'images.blockImages': { apply: (m, v) => m.setBlockImages(v), read: (m) => m.getBlockImages() },
  'markdown.mermaid': { apply: (m, v) => m.setMermaidRenderingMode(v), read: (m) => m.getMermaidRenderingMode() },
  warnings: { apply: (m, v) => m.setWarnings(v), read: (m) => m.getWarnings() },
  'notices.cacheMisses': { apply: (m, v) => m.setNotice('cacheMisses', v), read: (m) => m.getNotices().cacheMisses },
  'notices.cacheWarming': { apply: (m, v) => m.setNotice('cacheWarming', v), read: (m) => m.getNotices().cacheWarming },
  'notices.compactionCosts': { apply: (m, v) => m.setNotice('compactionCosts', v), read: (m) => m.getNotices().compactionCosts },
  'notices.reasoningDrops': { apply: (m, v) => m.setNotice('reasoningDrops', v), read: (m) => m.getNotices().reasoningDrops },
};

// modelThinkingLevels is a map "provider/modelId" -> level; it has
// per-entry setters (setModelThinkingLevel / removeModelThinkingLevel),
// so it is planned separately from the flat table above.
function planModelThinkingLevels(key, value, schema) {
  if (key === 'modelThinkingLevels') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { error: 'invalid value for modelThinkingLevels: expected an object mapping "provider/modelId" to a thinking level' };
    }
    const apps = [];
    for (const [modelKey, level] of Object.entries(value)) {
      const e = validateValue(schemaForKey(schema, `modelThinkingLevels.${modelKey}`), level, schema, `modelThinkingLevels.${modelKey}`);
      if (e) return { error: e };
      apps.push({ key: `modelThinkingLevels.${modelKey}`, value: level, apply: (m) => m.setModelThinkingLevel(modelKey.split('/')[0], modelKey.split('/').slice(1).join('/') || modelKey, level), read: (m) => m.getAllModelThinkingLevels() });
    }
    return { applications: apps };
  }
  const m = key.match(/^modelThinkingLevels\.(.+)$/);
  if (m) {
    const modelKey = m[1];
    if (value === null) {
      return { applications: [{ key, value: null, apply: (mm) => mm.removeModelThinkingLevel(modelKey.split('/')[0], modelKey.split('/').slice(1).join('/') || modelKey), read: (mm) => mm.getAllModelThinkingLevels() }] };
    }
    const e = validateValue(schemaForKey(schema, key), value, schema, key);
    if (e) return { error: e };
    return { applications: [{ key, value, apply: (mm) => mm.setModelThinkingLevel(modelKey.split('/')[0], modelKey.split('/').slice(1).join('/') || modelKey, value), read: (mm) => mm.getAllModelThinkingLevels() }] };
  }
  return null;
}

// Keys that exist in the shipped schema but have NO persisting typed
// setter in SettingsManager 1.10.0 (d.ts audited 2026-12-21): only
// getters exist, or applyOverrides() covers them in memory but never
// persists (see header). These stay 501 with the exact reason.
const UNSUPPORTED_SDK_KEYS = {
  '$schema': 'schema reference only, not a settable setting',
  lastChangelogVersion: 'managed by Pi itself (setLastChangelogVersion is update metadata, not a user setting)',
  extensionChangelogVersions: 'managed by Pi itself (per-extension update metadata)',
  trackingId: 'generated by Pi when analytics is first enabled; not user-settable',
  deviceId: 'generated by Pi (getOrCreateDeviceId); not user-settable',
  sessionDir: 'no SettingsManager setter; changing session storage location is not supported at runtime',
  httpProxy: 'no SettingsManager setter or getter in 1.10.0',
  selfUpdateCommand: 'no SettingsManager setter in 1.10.0',
  queueMode: 'legacy setting migrated to steeringMode; no setter',
  showCacheMissNotices: 'legacy setting migrated to notices.*; no setter in 1.10.0 (use notices.cacheMisses)',
  radiusIntroShown: 'managed by Pi itself (startup animation flag; setRadiusIntroShown takes no value)',
  websockets: 'legacy setting migrated to transport; no setter',
  defaultTools: 'no SettingsManager setter in 1.10.0 (getter only)',
  thinkingBudgets: 'no SettingsManager setter in 1.10.0 (getter only)',
  codemode: 'no SettingsManager setter or getter in 1.10.0',
  externalEditor: 'no SettingsManager setter in 1.10.0 (getter only)',
  websocketConnectTimeoutMs: 'no SettingsManager setter in 1.10.0 (getter only)',
  'compaction.reserveTokens': 'no SettingsManager setter in 1.10.0 (resolved by getCompactionSettings only)',
  'compaction.keepRecentTokens': 'no SettingsManager setter in 1.10.0 (resolved by getCompactionSettings only)',
  'compaction.modelOverrides': 'no SettingsManager setter in 1.10.0',
  'branchSummary.reserveTokens': 'no SettingsManager setter in 1.10.0 (getter only)',
  'branchSummary.skipPrompt': 'no SettingsManager setter in 1.10.0 (getter only)',
  'retry.maxRetries': 'no SettingsManager setter in 1.10.0 (getter only)',
  'retry.baseDelayMs': 'no SettingsManager setter in 1.10.0 (getter only)',
  'retry.maxAgentDelayMs': 'no SettingsManager setter in 1.10.0 (getter only)',
  'retry.provider': 'no SettingsManager setter in 1.10.0 (getter only)',
  'retry.maxDelayMs': 'no SettingsManager setter in 1.10.0 (getter only)',
  'terminal.hyperlinks': 'no SettingsManager setter in 1.10.0',
  'terminal.images': 'no SettingsManager setter in 1.10.0',
  'terminal.trueColor': 'no SettingsManager setter in 1.10.0',
  'markdown.codeBlockIndent': 'no SettingsManager setter in 1.10.0 (getter only)',
};

// Plan one SDK key+value: validate against the schema, then resolve to
// setter applications. Returns { applications } or { error, status }.
function planSdkSetting(schema, key, value) {
  if (value === null || value === undefined) {
    if (key.startsWith('modelThinkingLevels.')) return planModelThinkingLevels(key, value, schema);
    return { error: `invalid value for ${key}: null clears are not supported for Pi settings`, status: 400 };
  }
  const node = schemaForKey(schema, key);
  if (!node) return { error: `unknown setting key ${key}`, status: 400 };
  // Whole-object parents expand into supported subkeys.
  if (value && typeof value === 'object' && !Array.isArray(value) && !key.startsWith('modelThinkingLevels')) {
    const top = key.split('.')[0];
    if (['compaction', 'retry', 'terminal', 'images', 'markdown', 'notices'].includes(top) && !key.includes('.')) {
      const apps = [];
      for (const [sub, subVal] of Object.entries(value)) {
        const r = planSdkSetting(schema, `${key}.${sub}`, subVal);
        if (r.error) return r;
        apps.push(...r.applications);
      }
      if (!apps.length) return { error: `invalid value for ${key}: empty object`, status: 400 };
      return { applications: apps };
    }
    if (key === 'warnings') {
      const e = validateValue(node, value, schema, key);
      if (e) return { error: e, status: 400 };
      return { applications: [{ key, value, apply: (m) => SDK_SETTERS.warnings.apply(m, value), read: SDK_SETTERS.warnings.read }] };
    }
  }
  const mtl = planModelThinkingLevels(key, value, schema);
  if (mtl) return mtl.error ? { error: mtl.error, status: 400 } : mtl;
  const entry = SDK_SETTERS[key];
  if (!entry) {
    const reason = UNSUPPORTED_SDK_KEYS[key];
    if (reason) return { error: `not implemented: setting ${key} cannot be persisted — ${reason}`, status: 501 };
    return { error: `not implemented: setting ${key} has no persisting SettingsManager setter in SDK 1.10.0`, status: 501 };
  }
  const e = validateValue(node, value, schema, key);
  if (e) return { error: e, status: 400 };
  // Extra shape checks the schema cannot express.
  if (key === 'skills' && !Array.isArray(value)) {
    return { error: 'invalid value for skills: the deprecated object form has no SettingsManager setter; pass an array of paths', status: 400 };
  }
  if (key === 'httpIdleTimeoutMs' && typeof value === 'string') {
    return { error: 'invalid value for httpIdleTimeoutMs: the "disabled" string form has no SettingsManager setter; pass a number (0 disables)', status: 400 };
  }
  if (key === 'packages') {
    for (const item of value) {
      if (typeof item !== 'string' && (!item || typeof item !== 'object' || typeof item.source !== 'string')) {
        return { error: 'invalid value for packages: each entry must be a string or an object with a string source', status: 400 };
      }
    }
  }
  return { applications: [{ key, value, apply: (m) => entry.apply(m, value), read: entry.read }] };
}

function loadSchemaOrNull() {
  const loaded = loadSettingsSchema();
  return loaded.schema || null;
}

module.exports = {
  WEB_KEY_RE, CREDENTIAL_RE, validateWebKey,
  schemaForKey, validateValue, resolveRef,
  SDK_SETTERS, UNSUPPORTED_SDK_KEYS, planSdkSetting, planModelThinkingLevels,
  loadSchemaOrNull,
};
