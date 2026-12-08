import test from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS_GROUPS, flattenSettings, defaultValues, changedKeys, countSettings, searchSettings, isCredentialLike, isValidValue, applySettingsEffects, APPEARANCE_SETTING_KEYS, appearanceStorePatch, appearanceValuesFromStore, resolveSettingsGroup } from './settings-schema.js';

test('built-in groups: six server groups + three client-only', () => {
  const labels = SETTINGS_GROUPS.map((g) => g.label);
  for (const label of ['General', 'Style & Appearance', 'Sessions & Rail', 'Transcript & Tools', 'Composer & Input', 'Dictation & Notifications']) {
    assert.ok(labels.includes(label), label);
  }
  const clientOnly = SETTINGS_GROUPS.filter((g) => g.clientOnly).map((g) => g.label);
  assert.deepEqual(clientOnly, ['Suggestions', 'Tools', 'Layout']);
  assert.ok(countSettings(SETTINGS_GROUPS) > 0);
});

test('no built-in setting is credential-like', () => {
  for (const s of flattenSettings(SETTINGS_GROUPS)) assert.equal(isCredentialLike(s.key), false, s.key);
});

test('isCredentialLike catches credential fields', () => {
  assert.equal(isCredentialLike('pieweb.apiKey'), true);
  assert.equal(isCredentialLike('pi.authToken'), true);
  assert.equal(isCredentialLike('provider.password'), true);
  assert.equal(isCredentialLike('pieweb.theme'), false);
});

test('defaults, changed keys, search', () => {
  const defaults = defaultValues(SETTINGS_GROUPS);
  assert.equal(defaults['pieweb.theme'], 'dark');
  assert.deepEqual(changedKeys({ ...defaults, 'pieweb.theme': 'light' }, SETTINGS_GROUPS), ['pieweb.theme']);
  assert.deepEqual(changedKeys(defaults, SETTINGS_GROUPS), []);
  const hits = searchSettings(SETTINGS_GROUPS, 'THEME');
  assert.ok(hits.some((s) => s.key === 'pieweb.theme'));
  const byKey = searchSettings(SETTINGS_GROUPS, 'pieweb.fontSize');
  assert.equal(byKey.length, 1);
  assert.equal(searchSettings(SETTINGS_GROUPS, 'zzz-no-match').length, 0);
});

test('isValidValue honours type and bounds', () => {
  const num = { key: 'x', type: 'number', min: 12, max: 15 };
  assert.equal(isValidValue(num, 13), true);
  assert.equal(isValidValue(num, 11), false);
  assert.equal(isValidValue(num, '13'), false);
  assert.equal(isValidValue({ type: 'select', enum: ['a', 'b'] }, 'c'), false);
  assert.equal(isValidValue({ type: 'list' }, ['a', 'a']), false);
  assert.equal(isValidValue({ type: 'list' }, ['a', '']), false);
  assert.equal(isValidValue({ type: 'list' }, ['a', 'b']), true);
  assert.equal(isValidValue({ type: 'json' }, '{bad'), false);
  assert.equal(isValidValue({ type: 'boolean' }, true), true);
});

test('all five appearance controls live in Style & Appearance; disableAnimations is retired', () => {
  const style = SETTINGS_GROUPS.find((g) => g.id === 'style');
  assert.ok(style, 'style group');
  const keys = style.settings.map((s) => s.key);
  assert.deepEqual(APPEARANCE_SETTING_KEYS, ['pieweb.theme', 'pieweb.fontSize', 'pieweb.chatWidth', 'pieweb.highContrast', 'pieweb.reduceMotion']);
  for (const key of APPEARANCE_SETTING_KEYS) assert.ok(keys.includes(key), key);
  assert.ok(!flattenSettings(SETTINGS_GROUPS).some((s) => s.key === 'pieweb.disableAnimations'), 'disableAnimations gone from schema');
  // Theme moved out of General so the appearance controls sit together.
  const general = SETTINGS_GROUPS.find((g) => g.id === 'general');
  assert.ok(!general.settings.some((s) => s.key === 'pieweb.theme'));
  // Contrast is the highContrast boolean (sidebar had a Normal/High select).
  const contrast = style.settings.find((s) => s.key === 'pieweb.highContrast');
  assert.equal(contrast.type, 'boolean');
  assert.equal(contrast.default, false);
  const motion = style.settings.find((s) => s.key === 'pieweb.reduceMotion');
  assert.equal(motion.type, 'boolean');
  assert.equal(motion.default, false);
  assert.equal(countSettings(SETTINGS_GROUPS), 22);
});

// Minimal document stand-in for applySettingsEffects (node has no DOM).
function fakeDocument() {
  const root = {
    attrs: {},
    styleProps: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    style: { setProperty(k, v) { root.styleProps[k] = v; } }
  };
  return {
    documentElement: root,
    legacyRemoved: false,
    getElementById(id) {
      if (id !== 'pieweb-anim-off') return null;
      return { remove: () => { this.legacyRemoved = true; } };
    }
  };
}

test('applySettingsEffects writes the store vocabulary: --base-font, --chat-width, data-contrast normal, data-reduce-motion', () => {
  const doc = fakeDocument();
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    applySettingsEffects({
      'pieweb.theme': 'light', 'pieweb.fontSize': 15, 'pieweb.chatWidth': 'relaxed',
      'pieweb.highContrast': true, 'pieweb.increaseChatContrast': true, 'pieweb.reduceMotion': true
    });
    assert.equal(doc.documentElement.attrs['data-theme'], 'light');
    assert.equal(doc.documentElement.styleProps['--base-font'], '15px');
    assert.equal(doc.documentElement.styleProps['--chat-width'], '1400px');
    assert.equal(doc.documentElement.attrs['data-contrast'], 'high');
    assert.equal(doc.documentElement.attrs['data-chat-contrast'], 'high');
    assert.equal(doc.documentElement.attrs['data-reduce-motion'], 'true');

    applySettingsEffects({
      'pieweb.theme': 'dark', 'pieweb.fontSize': 12, 'pieweb.chatWidth': 'full',
      'pieweb.highContrast': false, 'pieweb.reduceMotion': false
    });
    assert.equal(doc.documentElement.attrs['data-theme'], 'dark');
    assert.equal(doc.documentElement.styleProps['--base-font'], '12px');
    assert.equal(doc.documentElement.styleProps['--chat-width'], '100%');
    assert.equal(doc.documentElement.attrs['data-contrast'], 'normal');
    assert.equal(doc.documentElement.attrs['data-reduce-motion'], 'false');
  } finally { globalThis.document = prev; }
});

test('applySettingsEffects: standard chat width is 900px; legacy disableAnimations maps to reduce motion and the old style element is removed', () => {
  const doc = fakeDocument();
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    applySettingsEffects({ 'pieweb.chatWidth': 'standard', 'pieweb.disableAnimations': true });
    assert.equal(doc.documentElement.styleProps['--chat-width'], '900px');
    assert.equal(doc.documentElement.attrs['data-reduce-motion'], 'true');
    assert.equal(doc.legacyRemoved, true);
    // An explicit reduceMotion wins over the legacy key.
    applySettingsEffects({ 'pieweb.disableAnimations': true, 'pieweb.reduceMotion': false });
    assert.equal(doc.documentElement.attrs['data-reduce-motion'], 'false');
  } finally { globalThis.document = prev; }
});

test('appearance bridge round-trips store <-> pieweb values', () => {
  const store = { theme: 'light', fontSize: 14, chatWidth: '1400', contrast: 'high', reduceMotion: true };
  const values = appearanceValuesFromStore(store);
  assert.deepEqual(values, {
    'pieweb.theme': 'light', 'pieweb.fontSize': 14, 'pieweb.chatWidth': 'relaxed',
    'pieweb.highContrast': true, 'pieweb.reduceMotion': true
  });
  assert.deepEqual(appearanceStorePatch(values), store);
  // Defaults round-trip too.
  assert.deepEqual(
    appearanceStorePatch(appearanceValuesFromStore({ theme: 'dark', fontSize: 13, chatWidth: '900', contrast: 'normal', reduceMotion: false })),
    { theme: 'dark', fontSize: 13, chatWidth: '900', contrast: 'normal', reduceMotion: false }
  );
});

test('appearanceStorePatch ignores invalid values and clamps font size', () => {
  assert.deepEqual(appearanceStorePatch({}), {});
  assert.deepEqual(appearanceStorePatch({
    'pieweb.theme': 'bogus', 'pieweb.chatWidth': 'wide', 'pieweb.highContrast': 'yes',
    'pieweb.fontSize': 99, 'pieweb.reduceMotion': true
  }), { fontSize: 15, reduceMotion: true });
  assert.deepEqual(appearanceStorePatch({ 'pieweb.fontSize': 11 }), { fontSize: 12 });
  // Legacy disableAnimations feeds the patch when reduceMotion is absent.
  assert.deepEqual(appearanceStorePatch({ 'pieweb.disableAnimations': true }), { reduceMotion: true });
  assert.deepEqual(appearanceStorePatch({ 'pieweb.disableAnimations': true, 'pieweb.reduceMotion': false }), { reduceMotion: false });
});

test('resolveSettingsGroup: known group passes through, unknown falls back to all', () => {
  assert.equal(resolveSettingsGroup('style', SETTINGS_GROUPS), 'style');
  assert.equal(resolveSettingsGroup('general', SETTINGS_GROUPS), 'general');
  assert.equal(resolveSettingsGroup('all', SETTINGS_GROUPS), 'all');
  assert.equal(resolveSettingsGroup(undefined, SETTINGS_GROUPS), 'all');
  assert.equal(resolveSettingsGroup('', SETTINGS_GROUPS), 'all');
  assert.equal(resolveSettingsGroup(null, SETTINGS_GROUPS), 'all');
  // A group the loaded layout does not have (e.g. server renamed it).
  assert.equal(resolveSettingsGroup('style', [{ id: 'general', settings: [] }]), 'all');
  assert.equal(resolveSettingsGroup('style', []), 'all');
  assert.equal(resolveSettingsGroup('style', null), 'all');
});
