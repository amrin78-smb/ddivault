'use strict';

/**
 * reportsSort.test.js - report preview column sorting.
 *
 * PRE-FIX BEHAVIOUR pinned here: ReportsTab decided numeric-vs-lexical per
 * comparison, so ONE not-available cell ('—' in "Stale 90d+") sent every
 * comparison touching it to localeCompare and the column read "10" before "9".
 * The pure helper lives in frontend/src/lib/reportSort.ts (Node strips the
 * types itself, node >= 22.18) and ReportsTab imports it.
 *
 * Run: node --test tests/reportsSort.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MOD = pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'lib', 'reportSort.ts')).href;
const load = () => import(MOD);
const col = (vals) => vals.map((v) => ({ v }));
const order = (rows) => rows.map((r) => r.v);

test('sort: a column of numbers with one not-available cell still sorts numerically', async () => {
  const { sortReportRows } = await load();
  const rows = col(['10', '9', '—', '100', '2']);
  assert.deepStrictEqual(order(sortReportRows(rows, 'v', 'asc')), ['2', '9', '10', '100', '—'], 'ascending must be numeric, not "10" before "9"');
  assert.deepStrictEqual(order(sortReportRows(rows, 'v', 'desc')), ['100', '10', '9', '2', '—'], 'descending must be numeric');
});

test('sort: not-available cells sort last regardless of direction', async () => {
  const { sortReportRows } = await load();
  const rows = col(['—', 3, null, 1, '', 2]);
  const asc = order(sortReportRows(rows, 'v', 'asc'));
  const desc = order(sortReportRows(rows, 'v', 'desc'));
  assert.deepStrictEqual(asc.slice(0, 3), [1, 2, 3], 'ascending numbers first');
  assert.deepStrictEqual(desc.slice(0, 3), [3, 2, 1], 'descending numbers first');
  assert.ok(asc.slice(3).every((v) => v === '—' || v === null || v === ''), 'ascending: sentinels occupy the tail');
  assert.ok(desc.slice(3).every((v) => v === '—' || v === null || v === ''), 'descending: sentinels must not migrate to the top');
});

test('sort: a genuinely textual column still sorts lexically', async () => {
  const { sortReportRows } = await load();
  const rows = col(['zone-b', 'zone-10', 'zone-9', 'alpha', '—']);
  assert.deepStrictEqual(
    order(sortReportRows(rows, 'v', 'asc')),
    ['—', 'alpha', 'zone-9', 'zone-10', 'zone-b'].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    'a text column must keep the old localeCompare ordering, not become numeric',
  );
});

test('sort: IP-like cells are not mistaken for numbers', async () => {
  const { sortReportRows } = await load();
  const rows = col(['10.0.0.9', '10.0.0.10', '9.1.1.1']);
  assert.deepStrictEqual(order(sortReportRows(rows, 'v', 'asc')), ['9.1.1.1', '10.0.0.9', '10.0.0.10'], 'dotted quads stay on the lexical-numeric path');
});
