import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEYMAP, MOVED, keyGroups, footerKeys, panelRows, panelHeight, columnWidth, LIFECYCLE_TAB, QUEUE_TAB } from '../dist/tui/keys.mjs';

const tokens = (e) => e.k.split(' ').filter((t) => /^[\w<>?]$/.test(t));

test('no key is bound twice on the same tab', () => {
  for (const tab of [0, 1, 2, 3]) {
    const seen = new Map();
    for (const e of KEYMAP.filter((x) => !x.tabs || x.tabs.includes(tab))) {
      for (const t of tokens(e)) {
        assert.ok(!seen.has(t), `${t} is both "${seen.get(t)}" and "${e.label}" on tab ${tab}`);
        seen.set(t, e.label);
      }
    }
  }
});

test('every uppercase key asks first, and q has no twin', () => {
  for (const e of KEYMAP) for (const t of tokens(e)) if (/^[A-Z]$/.test(t)) assert.ok(e.asks, `${t} (${e.label}) must ask`);
  assert.ok(!KEYMAP.some((e) => tokens(e).includes('Q')));
});

test('moved keys point at a key that exists and is not themselves rebound', () => {
  const all = new Set(KEYMAP.flatMap(tokens));
  for (const [from, to] of Object.entries(MOVED)) {
    assert.ok(all.has(to), `${from} → ${to}`);
    assert.ok(!all.has(from), `${from} is bound again`);
  }
});

test('the panel wraps its columns to the width and the footer stays short', () => {
  const groups = keyGroups(LIFECYCLE_TAB);
  const wide = panelRows(groups, 200);
  assert.equal(wide.length, 1);
  const narrow = panelRows(groups, 70);
  assert.ok(narrow.length > 1);
  for (const row of narrow) assert.ok(4 + row.reduce((n, g, i) => n + columnWidth(g) + (i ? 3 : 0), 0) <= 70 || row.length === 1);
  assert.ok(panelHeight(narrow) > panelHeight(wide));
  assert.deepEqual(footerKeys(QUEUE_TAB).at(-2), ['?', 'all keys']);
});
