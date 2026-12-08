// Minimal safe markdown renderer.
// Renders paragraphs, headings, lists, tables, blockquotes, links, inline and
// fenced code. Every character of user text is HTML-escaped first; the only
// tags in the output are ones this module generates, so the result is safe to
// render with {@html}. Never pass untrusted strings to {@html} directly.
export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(href) {
  const h = String(href || '').trim();
  if (/^(https?:|mailto:|\/|#)/i.test(h)) return h;
  return '';
}

// Inline rendering on already-escaped text. Works on the escaped string so
// code spans / links cannot smuggle raw markup in.
export function renderInline(escaped) {
  let out = escaped;
  // Inline code first so markup inside code spans is not interpreted.
  const codes = [];
  out = out.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/(^|[^_\w])_([^_\n]+)_/g, '$1<em>$2</em>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, text, href) => {
    const safe = safeHref(href);
    if (!safe) return text;
    return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  });
  // Bare URLs.
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  out = out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return out;
}

function isTableSeparator(line) {
  return /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes('|') && /-/.test(line);
}

function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

function renderTable(lines) {
  const head = splitRow(lines[0]);
  const rows = lines.slice(1).map(splitRow);
  const th = head.map((c) => `<th>${renderInline(escapeHtml(c))}</th>`).join('');
  const body = rows
    .map((r) => `<tr>${head.map((_, i) => `<td>${renderInline(escapeHtml(r[i] ?? ''))}</td>`).join('')}</tr>`)
    .join('');
  return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`;
}

function renderFencedCode(lang, code) {
  const label = escapeHtml((lang || '').trim() || 'code');
  return (
    `<div class="code-shell"><div class="code-head"><span class="code-lang">${label}</span>` +
    `<button type="button" class="code-copy" data-copy-code aria-label="Copy code">Copy</button></div>` +
    `<pre><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre></div>`
  );
}

export function renderMarkdown(text) {
  const src = String(text ?? '');
  if (!src.trim()) return '';
  // PERF: Transcript.svelte calls renderMarkdown for every assistant turn
  // on every render, and a fresh session snapshot replaces the whole
  // session object — so a 150-turn transcript re-parsed all of its
  // markdown (and re-set every {@html} block) on each snapshot/focus
  // reload (measured: focus-reload re-render settled in ~452ms). Message
  // text is immutable once rendered, so cache by exact text (bounded
  // FIFO); the same string reference also lets Svelte skip the {@html}
  // update entirely. Streaming text grows by prefix, so each frame is a
  // new key — the cap bounds that churn.
  const hit = renderMarkdownCache.get(src);
  if (hit !== undefined) return hit;
  const html = renderMarkdownUncached(src);
  renderMarkdownCache.set(src, html);
  if (renderMarkdownCache.size > RENDER_MARKDOWN_CACHE_MAX) {
    renderMarkdownCache.delete(renderMarkdownCache.keys().next().value);
  }
  return html;
}

const RENDER_MARKDOWN_CACHE_MAX = 1024;
const renderMarkdownCache = new Map();

function renderMarkdownUncached(src) {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // Fenced code.
    const fence = line.match(/^```\s*(\S*)\s*$/);
    if (fence) {
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) { buf.push(lines[i]); i++; }
      i++; // closing fence (or EOF)
      blocks.push(renderFencedCode(fence[1], buf.join('\n')));
      continue;
    }
    // Heading.
    const h = line.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      blocks.push(`<h${h[1].length}>${renderInline(escapeHtml(h[2].trim()))}</h${h[1].length}>`);
      i++;
      continue;
    }
    // Horizontal rule.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push('<hr>'); i++; continue; }
    // Blockquote.
    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; }
      blocks.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`);
      continue;
    }
    // Table: header row followed by a separator row.
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const buf = [line];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { buf.push(lines[i]); i++; }
      blocks.push(renderTable(buf));
      continue;
    }
    // List (flat; nested items keep their indent as part of the item text).
    const listMatch = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      const ordered = /^\d/.test(listMatch[2]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.+)$/);
        if (!m || /^\d/.test(m[2]) !== ordered) break;
        items.push(m[3]);
        i++;
        // Continuation lines (indented, non-item) join the previous item.
        while (i < lines.length && lines[i].trim() && !lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+/) && /^\s+\S/.test(lines[i])) {
          items[items.length - 1] += ' ' + lines[i].trim();
          i++;
        }
      }
      const tag = ordered ? 'ol' : 'ul';
      blocks.push(`<${tag}>${items.map((it) => `<li>${renderInline(escapeHtml(it))}</li>`).join('')}</${tag}>`);
      continue;
    }
    // Blank line: paragraph separator.
    if (!line.trim()) { i++; continue; }
    // Paragraph: gather until a blank line or a block opener.
    const buf = [line];
    i++;
    while (
      i < lines.length && lines[i].trim() &&
      !lines[i].match(/^(#{1,6}\s|```|>)/) &&
      !lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+/) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      buf.push(lines[i]);
      i++;
    }
    blocks.push(`<p>${renderInline(escapeHtml(buf.join('\n')))}</p>`);
  }
  return blocks.join('\n');
}
