import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, renderInline, renderMarkdown } from './markdown.js';

test('escapes HTML in text and code', () => {
  const html = renderMarkdown('<script>alert(1)</script> and `<b>not bold</b>`');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<code>&lt;b&gt;not bold&lt;/b&gt;</code>'));
});

test('headings, paragraphs, bold, italic, links', () => {
  const html = renderMarkdown('# Title\n\nHello **bold** and *italic* and [x](https://example.com).');
  assert.ok(html.includes('<h1>Title</h1>'));
  assert.ok(html.includes('<strong>bold</strong>'));
  assert.ok(html.includes('<em>italic</em>'));
  assert.ok(html.includes('<a href="https://example.com"'));
});

test('rejects javascript: links', () => {
  const html = renderInline(escapeHtml('[click](javascript:alert(1))'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes('click'));
});

test('lists and blockquotes', () => {
  const html = renderMarkdown('- one\n- two\n\n> quoted **text**');
  assert.ok(html.includes('<ul><li>one</li><li>two</li></ul>'));
  assert.ok(html.includes('<blockquote><p>quoted <strong>text</strong></p></blockquote>'));
});

test('ordered list', () => {
  const html = renderMarkdown('1. first\n2. second');
  assert.ok(html.includes('<ol><li>first</li><li>second</li></ol>'));
});

test('tables', () => {
  const html = renderMarkdown('| A | B |\n|---|---|\n| 1 | 2 |');
  assert.ok(html.includes('<table>'));
  assert.ok(html.includes('<th>A</th>'));
  assert.ok(html.includes('<td>2</td>'));
});

test('fenced code gets a shell with language label and copy button', () => {
  const html = renderMarkdown('```js\nconst a = 1;\n```');
  assert.ok(html.includes('class="code-shell"'));
  assert.ok(html.includes('class="code-lang">js<'));
  assert.ok(html.includes('data-copy-code'));
  assert.ok(html.includes('<code>const a = 1;</code>'));
});

test('unclosed fence still renders', () => {
  const html = renderMarkdown('```\nno close');
  assert.ok(html.includes('no close'));
});

test('empty input renders empty', () => {
  assert.equal(renderMarkdown(''), '');
  assert.equal(renderMarkdown(null), '');
});
