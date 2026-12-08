import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePaneKeys, serializePaneKeys, columnsFor, addPane, closePane, movePane, reorderPane, workspaceOf, sessionOf, MAX_VISIBLE_PANES, paneKey, clampSidebarWidth, missingPanes, focusAfterClose, homeActiveForPane, relativeTime, parentSegments } from './deck.js';
import { normalizeSettings, clampFontSize, chatWidthPx, parseSettings } from './settings.js';

test('parse ?panes and legacy ?workspace&beside', () => {
  assert.deepEqual(parsePaneKeys('?panes=a,b%7Es1'), ['a', 'b~s1']);
  assert.deepEqual(parsePaneKeys('?workspace=A&beside=B'), ['A', 'B']);
  assert.deepEqual(parsePaneKeys(''), []);
});
test('parsePaneKeys dedupes duplicate keys (a dup blanked the deck: each_key_duplicate)', () => {
  assert.deepEqual(parsePaneKeys('?panes=a,b,a'), ['a', 'b']);
  assert.deepEqual(parsePaneKeys('?panes=a%7Es1,a%7Es1,a%7Es2'), ['a~s1', 'a~s2']);
});
test('parsePaneKeys caps a URL at 6 panes (the UI add path already caps)', () => {
  assert.deepEqual(parsePaneKeys('?panes=a,b,c,d,e,f,g'), ['a', 'b', 'c', 'd', 'e', 'f']);
});
test('serialize round-trips focus', () => {
  assert.equal(serializePaneKeys(['a', 'b~s1'], 'b~s1'), '?panes=a%2Cb%7Es1&focus=b%7Es1');
});
test('columns: 1/2-4/5-6', () => {
  assert.equal(columnsFor(1), 1);
  assert.equal(columnsFor(4), 2);
  assert.equal(columnsFor(6), 3);
});
test('cap at 6, duplicate add is a no-op', () => {
  const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
  assert.equal(addPane(keys, 'g'), null);
  assert.deepEqual(addPane(keys, 'a'), keys);
});
test('close keeps at least one, move/reorder work', () => {
  assert.deepEqual(closePane(['a'], 'a'), ['a']);
  assert.deepEqual(movePane(['a', 'b', 'c'], 'b', -1), ['b', 'a', 'c']);
  assert.deepEqual(reorderPane(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
  assert.equal(MAX_VISIBLE_PANES, 6);
});
test('pane identity splits workspace/session', () => {
  assert.equal(workspaceOf('ws1~sess2'), 'ws1');
  assert.equal(sessionOf('ws1~sess2'), 'sess2');
  assert.equal(sessionOf('ws1'), null);
  assert.equal(paneKey('ws1', 'sess2'), 'ws1~sess2');
  assert.equal(paneKey('ws1', null), 'ws1');
});
test('same workspace in two panes with different sessions is allowed', () => {
  const keys = addPane(['ws1~s1'], 'ws1~s2');
  assert.deepEqual(keys, ['ws1~s1', 'ws1~s2']);
});
test('sidebar width clamps to 230–420, default 260', () => {
  assert.equal(clampSidebarWidth(100), 230);
  assert.equal(clampSidebarWidth(500), 420);
  assert.equal(clampSidebarWidth(300), 300);
  assert.equal(clampSidebarWidth('nope'), 260);
  assert.equal(clampSidebarWidth(undefined), 260);
});
test('missing panes are the URL keys whose workspace is not registered', () => {
  assert.deepEqual(missingPanes(['a', 'b~s1', 'c'], ['a', 'c']), ['b~s1']);
  assert.deepEqual(missingPanes(['a'], ['a']), []);
});
test('focus after close moves to a neighbor, keeps focus when another pane closes', () => {
  assert.equal(focusAfterClose(['a', 'b', 'c'], 'b', 'b'), 'a');
  assert.equal(focusAfterClose(['a', 'b'], 'a', 'a'), 'b');
  assert.equal(focusAfterClose(['a', 'b', 'c'], 'a', 'c'), 'c');
  assert.equal(focusAfterClose(['a'], 'a', 'a'), null);
});
test('relative time', () => {
  const now = Date.parse('2026-11-25T12:00:00Z');
  assert.equal(relativeTime(now - 30000, now), 'just now');
  assert.equal(relativeTime(now - 5 * 60000, now), '5m ago');
  assert.equal(relativeTime(now - 3 * 3600000, now), '3h ago');
  assert.equal(relativeTime(now - 2 * 86400000, now), '2d ago');
  assert.equal(relativeTime('bad', now), '');
});
test('parent segments are the last two path parts', () => {
  assert.equal(parentSegments('/home/user/projects/pieweb'), 'projects / pieweb');
  assert.equal(parentSegments('/only'), 'only');
  assert.equal(parentSegments(''), '');
});
test('settings normalize: font 12–15, theme/width fall back, bad JSON keeps defaults', () => {
  assert.equal(clampFontSize(11), 12);
  assert.equal(clampFontSize(99), 15);
  assert.equal(clampFontSize('x'), 13);
  const n = normalizeSettings({ theme: 'sepia', fontSize: 14, chatWidth: 'full', sidebarWidth: 999 });
  assert.equal(n.theme, 'dark');
  assert.equal(n.fontSize, 14);
  assert.equal(n.chatWidth, 'full');
  assert.equal(n.sidebarWidth, 420);
  assert.equal(chatWidthPx('900'), '900px');
  assert.equal(chatWidthPx('1400'), '1400px');
  assert.equal(chatWidthPx('full'), '100%');
  assert.equal(parseSettings('{broken').theme, 'dark');
});
test('sidebar Home highlight: reported state wins; unreported fresh pane is Home, session pane is not', () => {
  assert.equal(homeActiveForPane('ws1', { ws1: true }), true);
  assert.equal(homeActiveForPane('ws1', { ws1: false }), false);
  assert.equal(homeActiveForPane('ws1~sess1', { 'ws1~sess1': true }), true);
  assert.equal(homeActiveForPane('ws1~sess1', { 'ws1~sess1': false }), false);
  assert.equal(homeActiveForPane('ws1', {}), true);
  assert.equal(homeActiveForPane('ws1~sess1', {}), false);
  assert.equal(homeActiveForPane(null, {}), false);
  assert.equal(homeActiveForPane('ws1', undefined), true);
});
