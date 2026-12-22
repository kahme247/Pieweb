'use strict';
// Unit tests for web-server/settings.cjs: schema-driven validation and the
// SDK setter plan. Persistence itself is proven at the route level in
// worker.test.cjs via a fresh SettingsManager read-back.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateWebKey, planSdkSetting, loadSchemaOrNull, SDK_SETTERS, UNSUPPORTED_SDK_KEYS,
} = require('./settings.cjs');

const schema = loadSchemaOrNull();
assert.ok(schema, 'bundled SDK settings schema must load for tests');

test('settings: web keys validate; credential-like and malformed keys rejected', () => {
  assert.equal(validateWebKey('pieweb.theme', 'light'), null);
  assert.equal(validateWebKey('pieweb.fontSize', 14), null);
  assert.equal(validateWebKey('pieweb.enabledTools', ['read']), null);
  assert.equal(validateWebKey('pieweb.theme', null), null, 'null clears a web override');
  assert.ok(validateWebKey('theme', 'light'), 'non-pieweb key is not a web key');
  assert.ok(validateWebKey('pieweb.apiKey', 'x'), 'credential-like web key rejected');
  assert.ok(validateWebKey('pieweb.authToken', 'x'), 'credential-like web key rejected');
  assert.ok(validateWebKey('pieweb.1bad', 1), 'key must start with a letter after pieweb.');
  assert.ok(validateWebKey('pieweb.theme', undefined), 'undefined value rejected');
});

test('settings: unknown SDK key -> 400; bad enum/type/min -> 400', () => {
  assert.deepEqual(planSdkSetting(schema, 'noSuchSetting', true), { error: 'unknown setting key noSuchSetting', status: 400 });
  const badEnum = planSdkSetting(schema, 'steeringMode', 'bogus');
  assert.equal(badEnum.status, 400);
  assert.match(badEnum.error, /steeringMode/);
  const badType = planSdkSetting(schema, 'hideThinkingBlock', 'yes');
  assert.equal(badType.status, 400);
  const badLevel = planSdkSetting(schema, 'defaultThinkingLevel', 'ultra');
  assert.equal(badLevel.status, 400);
  const okLevel = planSdkSetting(schema, 'defaultThinkingLevel', 'max');
  assert.ok(!okLevel.error, 'max is a valid ModelThinkingLevel per the shipped schema');
  const badInt = planSdkSetting(schema, 'compaction.reserveTokens', -1);
  assert.equal(badInt.status, 501, 'reserveTokens is unsupported before value validation matters');
});

test('settings: supported SDK keys plan to setter applications', () => {
  for (const key of ['theme', 'steeringMode', 'compaction.enabled', 'retry.enabled', 'terminal.showImages', 'markdown.mermaid', 'warnings', 'tuiMode', 'cacheWarming', 'defaultProvider', 'notices.cacheMisses', 'notices.cacheWarming', 'notices.compactionCosts', 'notices.reasoningDrops']) {
    const value = { theme: 'x', steeringMode: 'all', 'compaction.enabled': false, 'retry.enabled': false, 'terminal.showImages': false, 'markdown.mermaid': 'off', warnings: { anthropicExtraUsage: false }, tuiMode: 'regular', cacheWarming: 'off', defaultProvider: 'prov-a', 'notices.cacheMisses': true, 'notices.cacheWarming': false, 'notices.compactionCosts': true, 'notices.reasoningDrops': false }[key];
    const planned = planSdkSetting(schema, key, value);
    assert.ok(!planned.error, `${key} should plan cleanly: ${planned.error || ''}`);
    assert.equal(planned.applications.length, 1, key);
    assert.equal(typeof planned.applications[0].apply, 'function', key);
    assert.equal(typeof planned.applications[0].read, 'function', key);
  }
  // Whole-object expansion.
  const expanded = planSdkSetting(schema, 'compaction', { enabled: false });
  assert.ok(!expanded.error);
  assert.equal(expanded.applications.length, 1);
  assert.equal(expanded.applications[0].key, 'compaction.enabled');
  const notices = planSdkSetting(schema, 'notices', { cacheMisses: true, reasoningDrops: false });
  assert.ok(!notices.error, `notices should expand: ${notices.error || ''}`);
  assert.deepEqual(notices.applications.map((a) => a.key), ['notices.cacheMisses', 'notices.reasoningDrops']);
  const badSub = planSdkSetting(schema, 'compaction', { reserveTokens: 5 });
  assert.equal(badSub.status, 501, 'unsupported subkey stays 501');
  assert.match(badSub.error, /reserveTokens/);
  const mixed = planSdkSetting(schema, 'terminal', { showImages: true, hyperlinks: true });
  assert.equal(mixed.status, 501, 'one unsupported subkey fails the whole object');
});

test('settings: modelThinkingLevels plans per-entry setters; null removes one entry', () => {
  const planned = planSdkSetting(schema, 'modelThinkingLevels', { 'prov-a/m1': 'low', 'prov-b/m2': 'high' });
  assert.ok(!planned.error);
  assert.equal(planned.applications.length, 2);
  const single = planSdkSetting(schema, 'modelThinkingLevels.prov-a/m1', 'low');
  assert.ok(!single.error);
  assert.equal(single.applications.length, 1);
  const removed = planSdkSetting(schema, 'modelThinkingLevels.prov-a/m1', null);
  assert.ok(!removed.error, 'null removes a per-model thinking level');
  const bad = planSdkSetting(schema, 'modelThinkingLevels', { 'prov-a/m1': 'ultra' });
  assert.equal(bad.status, 400);
});

test('settings: keys without a persisting setter stay 501 with the exact reason', () => {
  const cases = [
    ['compaction.reserveTokens', 100],
    ['retry.maxRetries', 3],
    ['thinkingBudgets', { low: 100 }],
    ['defaultTools', ['read']],
    ['httpProxy', 'http://proxy:8080'],
    ['sessionDir', '/tmp/sessions'],
    ['codemode', { mode: 'on' }],
    ['branchSummary.skipPrompt', true],
    ['markdown.codeBlockIndent', '    '],
    ['deviceId', 'abc'],
    ['showCacheMissNotices', true],
    ['radiusIntroShown', true],
  ];
  for (const [key, value] of cases) {
    const planned = planSdkSetting(schema, key, value);
    assert.equal(planned.status, 501, `${key} should be 501`);
    assert.match(planned.error, /not implemented/, key);
    assert.ok(UNSUPPORTED_SDK_KEYS[key], `${key} must be listed with its reason`);
  }
  // Every table entry must name a real setter (guard against typos).
  for (const key of Object.keys(SDK_SETTERS)) {
    assert.ok(schemaForKeyExists(key), `${key} must exist in the shipped schema`);
  }
  function schemaForKeyExists(key) {
    const { schemaForKey } = require('./settings.cjs');
    return !!schemaForKey(schema, key);
  }
});

test('settings: null is rejected for SDK keys; httpIdleTimeoutMs "disabled" has no setter', () => {
  const nul = planSdkSetting(schema, 'theme', null);
  assert.equal(nul.status, 400);
  const disabled = planSdkSetting(schema, 'httpIdleTimeoutMs', 'disabled');
  assert.equal(disabled.status, 400);
  assert.match(disabled.error, /disabled/);
  const num = planSdkSetting(schema, 'httpIdleTimeoutMs', 0);
  assert.ok(!num.error);
  const skillsObj = planSdkSetting(schema, 'skills', { enableSkillCommands: true });
  assert.equal(skillsObj.status, 400, 'deprecated skills object form has no setter');
});
