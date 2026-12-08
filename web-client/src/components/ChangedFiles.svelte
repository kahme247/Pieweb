<script>
  import { SvelteSet } from 'svelte/reactivity';
  import { changedFilesSummary, sortChangedFiles, groupFilesByDirectory } from '../lib/transcript.js';

  // Changed-files summary card. Appears only when 2+ files
  // changed and the session is not streaming (caller gates on streaming).
  let { diffs = [], onOpenFile = null } = $props();
  let expanded = $state(false);
  let sortMode = $state('size'); // 'size' | 'path'
  let listMode = $state('flat'); // 'flat' | 'tree'
  let showAll = $state(false);
  let openDirs = new SvelteSet();

  const summary = $derived(changedFilesSummary(diffs));
  const sorted = $derived(sortChangedFiles(summary.files, sortMode));
  const shown = $derived(showAll ? sorted : sorted.slice(0, 5));
  const hiddenCount = $derived(sorted.length - shown.length);
  const groups = $derived(groupFilesByDirectory(sorted));

  function toggleDir(dir) {
    if (openDirs.has(dir)) openDirs.delete(dir); else openDirs.add(dir);
  }
  function basename(p) { const i = p.lastIndexOf('/'); return i >= 0 ? p.slice(i + 1) : p; }
  function dirname(p) { const i = p.lastIndexOf('/'); return i >= 0 ? p.slice(0, i) : ''; }
  function kindClass(s) { return s === 'A' ? 'kind-A' : s === 'D' ? 'kind-D' : s === 'R' ? 'kind-R' : 'kind-M'; }
</script>

{#if summary.visible}
  <div class="changed-files">
    <button type="button" class="cf-head" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
      <span class="chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      <span aria-hidden="true">▤</span>
      <span class="cf-title">{summary.count} files changed</span>
      <span class="cf-stats"><span class="add">+{summary.additions}</span> <span class="del">−{summary.deletions}</span></span>
    </button>
    {#if expanded}
      <div class="cf-actions">
        <button type="button" class="cf-action" onclick={() => (sortMode = sortMode === 'size' ? 'path' : 'size')}
          aria-label="Sort by {sortMode === 'size' ? 'path' : 'size'} (currently {sortMode})">
          ⇅ Sort: {sortMode === 'size' ? 'size' : 'path'}
        </button>
        <button type="button" class="cf-action" onclick={() => (listMode = listMode === 'flat' ? 'tree' : 'flat')}
          aria-label="Switch to {listMode === 'flat' ? 'tree' : 'flat'} list">
          {listMode === 'flat' ? '☷ Tree' : '☰ Flat'}
        </button>
      </div>
      {#if listMode === 'flat'}
        <ul class="cf-list">
          {#each shown as f (f.path)}
            <li>
              <button type="button" class="cf-row" title={f.path} onclick={() => onOpenFile && onOpenFile(f.path)}>
                <span class="kind {kindClass(f.status)}">{f.status}</span>
                <span class="cf-name">{basename(f.path)}</span>
                <span class="cf-dir">{dirname(f.path)}</span>
                <span class="magnitude" aria-hidden="true">
                  <span class="mag-add" style="width: {Math.min(80, (f.additions / Math.max(1, summary.additions)) * 80)}px"></span><span
                    class="mag-del" style="width: {Math.min(80, (f.deletions / Math.max(1, summary.deletions)) * 80)}px"></span>
                </span>
                <span class="cf-stats"><span class="add">+{f.additions}</span> <span class="del">−{f.deletions}</span></span>
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        {#each groups as g (g.dir)}
          <div class="cf-group">
            <button type="button" class="cf-dir-head" aria-expanded={openDirs.has(g.dir) || g.dir === '.'} onclick={() => toggleDir(g.dir)}>
              <span aria-hidden="true">{openDirs.has(g.dir) || g.dir === '.' ? '▾' : '▸'}</span>
              <span aria-hidden="true">▤</span>
              <span class="cf-dir-path">{g.dir}</span>
              <span class="count-pill">{g.files.length}</span>
              <span class="cf-stats"><span class="add">+{g.additions}</span> <span class="del">−{g.deletions}</span></span>
            </button>
            {#if openDirs.has(g.dir) || g.dir === '.'}
              <ul class="cf-list indented">
                {#each sortChangedFiles(g.files, sortMode) as f (f.path)}
                  <li>
                    <button type="button" class="cf-row" title={f.path} onclick={() => onOpenFile && onOpenFile(f.path)}>
                      <span class="kind {kindClass(f.status)}">{f.status}</span>
                      <span class="cf-name">{basename(f.path)}</span>
                      <span class="cf-stats"><span class="add">+{f.additions}</span> <span class="del">−{f.deletions}</span></span>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {/each}
      {/if}
      {#if hiddenCount > 0}
        <button type="button" class="show-more" onclick={() => (showAll = true)}>Show {hiddenCount} more files</button>
      {:else if sorted.length > 5}
        <button type="button" class="show-more" onclick={() => (showAll = false)}>Show fewer</button>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .changed-files { border: 1px solid var(--border); border-radius: 8px; background: var(--surface-soft); }
  .cf-head { display: flex; align-items: center; gap: 8px; width: 100%; padding: 4px 8px; text-align: left; font-size: 12px; color: var(--fg); }
  .chevron { color: var(--muted); }
  .cf-title { font-weight: 600; }
  .cf-stats { font-family: Consolas, monospace; font-size: 11px; margin-left: auto; white-space: nowrap; }
  .add { color: var(--success); } .del { color: var(--error); }
  .cf-actions { display: flex; gap: 8px; justify-content: flex-end; padding: 0 8px 4px; }
  .cf-action { font-size: 12px; color: var(--muted); padding: 2px 6px; border-radius: 5px; }
  .cf-action:hover { background: var(--hover); color: var(--fg); }
  .cf-list { list-style: none; margin: 0; padding: 0 4px 4px; }
  .cf-list.indented { padding-left: 16px; }
  .cf-row { display: flex; align-items: center; gap: 7px; width: 100%; padding: 4px 8px 4px 12px; border-radius: 5px; text-align: left; }
  .cf-row:hover { background: var(--hover); }
  .kind { font-family: Consolas, monospace; font-size: 10.5px; font-weight: 700; width: 12px; }
  .kind-A { color: var(--success); } .kind-M { color: var(--warning); } .kind-D { color: var(--error); } .kind-R { color: var(--link); }
  .cf-name { font-family: Consolas, monospace; font-size: 11.5px; color: var(--fg-bright); max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cf-dir { font-family: Consolas, monospace; font-size: 10.5px; color: var(--dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
  .magnitude { display: flex; height: 5px; max-width: 80px; overflow: hidden; border-radius: 2px; flex: none; }
  .mag-add { background: var(--success); display: block; height: 5px; }
  .mag-del { background: var(--error); display: block; height: 5px; }
  .cf-group { padding: 0 4px 4px; }
  .cf-dir-head { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 8px; text-align: left; font-family: Consolas, monospace; font-size: 11.5px; }
  .cf-dir-head:hover { background: var(--hover); }
  .cf-dir-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count-pill { font-size: 10px; border: 1px solid var(--border-strong); border-radius: 10px; padding: 0 6px; color: var(--muted); }
  .show-more { display: block; width: 100%; padding: 6px; font-size: 12px; color: var(--link); border-top: 1px solid var(--border); }
  .show-more:hover { text-decoration: underline; }
</style>
