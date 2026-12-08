// Bash tool cards surface the SDK's tail-truncation: a
// truncated bash result carries truncated:true + truncation through the
// ui-messages projection, and ToolCard renders a "Truncated" badge in
// the collapsed head plus the honest kept-range note under Output when
// expanded. Short runs show neither. No Svelte test renderer exists in
// this repo, so — like the stale-pane / motion-polish tests — the card
// half asserts on ToolCard.svelte source (conditional render + note
// placement), while the note wording itself is unit-tested via
// truncationNote in transcript.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const toolCard = readFileSync(new URL('../components/ToolCard.svelte', import.meta.url), 'utf8');

test('truncated card: badge renders only when truncated, note renders only when the note is non-empty', () => {
  assert.ok(toolCard.includes("import { formatDuration, toolStatus, truncationNote } from '../lib/transcript.js';"),
    'card imports truncationNote');
  assert.ok(toolCard.includes('const truncNote = $derived(truncationNote(tool));'),
    'note is derived from the tool, not hardcoded');
  assert.ok(toolCard.includes('{#if tool.truncated}<span class="badge trunc"'),
    'collapsed head carries a Truncated badge gated on tool.truncated');
  assert.ok(toolCard.includes('{#if truncNote}<p class="trunc-note">{truncNote}</p>{/if}'),
    'expanded Output section states the kept range, gated on a non-empty note');
  // The badge is a badge, not a status rewrite: it must not disturb the
  // existing status badges or the success-quiet rule.
  assert.ok(toolCard.includes('{#if status === \'error\'}<span class="badge error">'),
    'error badge still renders independently of truncation');
  const badgesIdx = toolCard.indexOf('<span class="badges">');
  const truncIdx = toolCard.indexOf('badge trunc');
  const durIdx = toolCard.indexOf('badge dur');
  assert.ok(badgesIdx > 0 && truncIdx > badgesIdx && durIdx > truncIdx,
    'Truncated badge sits in the head badges row, alongside the others');
});

test('truncated card: note sits under the Output section, not inside the scrollable pre', () => {
  const outputIdx = toolCard.indexOf('<span class="section-label">Output</span>');
  const noteIdx = toolCard.indexOf('{#if truncNote}<p class="trunc-note">{truncNote}</p>{/if}');
  assert.ok(outputIdx > 0 && noteIdx > outputIdx,
    'note follows the Output section so it stays visible when the 280px pre scrolls');
  assert.ok(toolCard.includes('.badge.trunc'), 'truncated badge has its own (warning-tinted) style');
  assert.ok(toolCard.includes('.trunc-note'), 'truncation note has its own style');
});

test('truncated card: codemode cards do not claim truncation they do not carry', () => {
  // The note lives in the non-codemode branch only: nested calls have no
  // truncation data, so a codemode card never renders a trunc note.
  const codemodeIdx = toolCard.indexOf('{#if isCodemode && tool.nested}');
  const elseIdx = toolCard.indexOf('{:else}', codemodeIdx);
  const noteIdx = toolCard.indexOf('{#if truncNote}');
  assert.ok(codemodeIdx > 0 && elseIdx > codemodeIdx && noteIdx > elseIdx,
    'trunc note is in the plain-tool branch, after the codemode {:else}');
});
