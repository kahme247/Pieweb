import test from 'node:test';
import assert from 'node:assert/strict';
import { filterPackages, PACKAGE_CATEGORIES } from './packages.js';

const PKGS = [
  { name: '@smoke/local-pkg', description: 'Seeded local package', category: 'skill' },
  { name: '@smoke/local-pkg2', description: 'Second seeded local package (skill + prompt)', category: 'skill · prompt' },
  { name: '@x/ext-pkg', description: 'An extension package', category: 'extension' },
  { name: '@x/bare-pkg', description: 'No capabilities resolved', category: 'package' },
];

test('packages: categories are the filter pills', () => {
  assert.deepEqual(PACKAGE_CATEGORIES, ['All', 'Extensions', 'Skills', 'Prompts']);
});

test('packages: All with no query returns everything', () => {
  assert.equal(filterPackages(PKGS, '', 'All').length, 4);
  assert.equal(filterPackages(PKGS, '   ', 'All').length, 4);
  assert.equal(filterPackages(null, '', 'All').length, 0);
});

test('packages: query matches name or description, case-insensitive', () => {
  assert.deepEqual(filterPackages(PKGS, 'pkg2', 'All').map((p) => p.name), ['@smoke/local-pkg2']);
  assert.deepEqual(filterPackages(PKGS, 'EXTENSION', 'All').map((p) => p.name), ['@x/ext-pkg']);
  assert.deepEqual(filterPackages(PKGS, 'zzz-no-such-package', 'All'), []);
  assert.deepEqual(filterPackages(PKGS, 'seeded', 'All').map((p) => p.name), ['@smoke/local-pkg', '@smoke/local-pkg2']);
});

test('packages: Skills matches skill and skill · prompt, not extension or bare', () => {
  assert.deepEqual(filterPackages(PKGS, '', 'Skills').map((p) => p.name), ['@smoke/local-pkg', '@smoke/local-pkg2']);
});

test('packages: Prompts matches only the skill · prompt row', () => {
  assert.deepEqual(filterPackages(PKGS, '', 'Prompts').map((p) => p.name), ['@smoke/local-pkg2']);
});

test('packages: Extensions matches only the extension row', () => {
  assert.deepEqual(filterPackages(PKGS, '', 'Extensions').map((p) => p.name), ['@x/ext-pkg']);
});

test('packages: query and pill combine (AND)', () => {
  assert.deepEqual(filterPackages(PKGS, 'smoke', 'Prompts').map((p) => p.name), ['@smoke/local-pkg2']);
  assert.deepEqual(filterPackages(PKGS, 'smoke', 'Extensions'), []);
});

test('packages: unknown category matches nothing', () => {
  assert.deepEqual(filterPackages(PKGS, '', 'Themes'), []);
});
