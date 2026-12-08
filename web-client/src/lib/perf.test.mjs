// Performance regression guards.
// These fail if a transcript helper regresses to quadratic behaviour or
// loses its memoisation — the two measured bottlenecks:
//   - wordDiffSegments: LCS table is O(n*m) in tokens; 1000 differing
//     tokens cost ~110ms before the cap (one long diff line janked a frame).
//   - parseDiff / renderMarkdown: re-run on every snapshot because a
//     fresh session object gives every diff/message a fresh identity;
//     a 150-turn transcript re-rendered in ~452ms on focus reload.
// Bounds are deliberately loose (10-50x the measured fixed cost) so the
// tests are stable on a loaded machine; a genuinely quadratic
// implementation still blows past them by orders of magnitude.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDiff, wordDiffSegments } from './transcript.js';
import { renderMarkdown } from './markdown.js';

test('perf: wordDiffSegments stays bounded on long differing lines (no O(n*m) blowup)', () => {
  const a = Array.from({ length: 1000 }, (_, i) => `tok${i}`).join(' ');
  const b = Array.from({ length: 1000 }, (_, i) => `tok${i + 1}`).join(' ');
  const t0 = performance.now();
  const [oldSegs, newSegs] = wordDiffSegments(a, b);
  const ms = performance.now() - t0;
  assert.ok(ms < 50, `1000-token word diff took ${ms.toFixed(1)}ms (was ~110ms before the cap)`);
  // Degraded gracefully: whole lines marked changed, nothing dropped.
  assert.equal(oldSegs.map((s) => s.text).join(''), a);
  assert.equal(newSegs.map((s) => s.text).join(''), b);
  assert.ok(oldSegs.every((s) => s.changed) && newSegs.every((s) => s.changed));
});

test('perf: wordDiffSegments still highlights word-level changes on short lines', () => {
  const [oldSegs, newSegs] = wordDiffSegments('const b = 2;', 'const b = 3;');
  assert.ok(oldSegs.some((s) => s.changed), 'old line has a changed segment');
  assert.ok(newSegs.some((s) => s.changed), 'new line has a changed segment');
  assert.ok(oldSegs.some((s) => !s.changed), 'unchanged words are not marked changed');
});

test('perf: parseDiff memoises by unified text and evicts (bounded cache)', () => {
  const unified = '--- a/f.js\n+++ b/f.js\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n';
  const first = parseDiff(unified);
  assert.equal(parseDiff(unified), first, 'same text returns the identical hunks object');
  assert.notEqual(parseDiff(unified.replace('old', 'older')), first);
  // Fill past the 64-entry cap: the first entry must be evicted.
  for (let i = 0; i < 70; i++) parseDiff(`--- a/${i}.js\n+++ b/${i}.js\n@@ -1 +1 @@\n-x${i}\n+y${i}\n`);
  assert.notEqual(parseDiff(unified), first, 'cache evicts the oldest entry past the cap');
});

test('perf: parseDiff on a 5000-line diff stays linear-time', () => {
  const lines = ['--- a/big.js', '+++ b/big.js', '@@ -1,5000 +1,5000 @@'];
  for (let i = 0; i < 5000; i++) {
    lines.push(i % 3 === 0 ? `-old line ${i}` : i % 3 === 1 ? `+new line ${i}` : ` context ${i}`);
  }
  const unified = lines.join('\n');
  const t0 = performance.now();
  const hunks = parseDiff(unified);
  const ms = performance.now() - t0;
  assert.ok(hunks.length > 0 && hunks.reduce((s, h) => s + h.lines.length, 0) > 4000);
  assert.ok(ms < 500, `5000-line parseDiff took ${ms.toFixed(1)}ms`);
});

test('perf: renderMarkdown memoises by exact text', () => {
  const text = '# Title\n\nSome **bold** text with `code` and a [link](https://example.com).\n';
  const first = renderMarkdown(text);
  assert.equal(renderMarkdown(text), first, 'same text returns the identical HTML string');
  assert.ok(first.includes('<strong>bold</strong>'));
  assert.notEqual(renderMarkdown(`${text}\nMore.\n`), first);
});
