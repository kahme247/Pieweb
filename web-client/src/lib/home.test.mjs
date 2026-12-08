import test from 'node:test';
import assert from 'node:assert/strict';
import { providerCardVisible, isFreshHome } from './home.js';

test('provider card: shows when settled with no models and a fallback message', () => {
  assert.equal(providerCardVisible({
    session: { liveSessionReady: true, models: [], modelFallbackMessage: 'No models available. Use /login…' },
  }), true);
});

test('provider card: hidden before the live session settles', () => {
  assert.equal(providerCardVisible({
    session: { liveSessionReady: false, models: [], modelFallbackMessage: 'No models available.' },
  }), false);
});

test('provider card: hidden when models are available', () => {
  assert.equal(providerCardVisible({
    session: { liveSessionReady: true, models: [{ name: 'x', provider: 'ollama' }], modelFallbackMessage: '' },
  }), false);
});

test('provider card: hidden when the list is empty but there is no fallback (transient refresh)', () => {
  assert.equal(providerCardVisible({
    session: { liveSessionReady: true, models: [], modelFallbackMessage: '' },
  }), false);
  assert.equal(providerCardVisible({
    session: { liveSessionReady: true, models: [], modelFallbackMessage: null },
  }), false);
});

test('provider card: tolerates top-level state shape and null input', () => {
  assert.equal(providerCardVisible({
    liveSessionReady: true, models: [], modelFallbackMessage: 'No models available.',
  }), true);
  assert.equal(providerCardVisible(null), false);
  assert.equal(providerCardVisible(undefined), false);
  assert.equal(providerCardVisible({}), false);
});

test('fresh home: no session id and no messages', () => {
  assert.equal(isFreshHome('', null), true);
  assert.equal(isFreshHome('', { messages: [] }), true);
  assert.equal(isFreshHome('', undefined), true);
});

test('fresh home: false once a session is open or messages exist', () => {
  assert.equal(isFreshHome('abc', { messages: [] }), false);
  assert.equal(isFreshHome('', { messages: [{ role: 'user', text: 'hi' }] }), false);
  assert.equal(isFreshHome('abc', { messages: [{ role: 'user', text: 'hi' }] }), false);
});
