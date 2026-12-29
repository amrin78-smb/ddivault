'use strict';

/**
 * reportsSort.test.js - report preview column sorting.
 *
 * PRE-FIX BEHAVIOUR pinned here: ReportsTab decided numeric-vs-lexical per
 * comparison, so ONE not-available cell ('—' in "Stale 90d+") sent every
 * comparison touching it to localeCompare. Two real defects followed:
 *
 *   1. '—' sorted by its code point, which is ABOVE every digit, so ascending put
 *      the not-available rows FIRST — the unmeasured zones at the top of a column
 *      an operator reads as "worst first".
 *   2. localeCompare(..., {numeric: true}) compares DIGIT RUNS, so a decimal is
 *      mis-ordered: in "1.5" vs "1.25" it compares the run 5 against the run 25
 *      and calls 1.25 the larger.
 *
 * ⛔ It did NOT put "10" before "9": {numeric: true} already ordered 9 before 10.
 * A past version of this header claimed it did; do not read that back as a
 * regression in the comparator.
 *
 * The pure helper lives in frontend/src/lib/reportSort.ts. Node strips the types
 * itself from >= 22.18 ONLY; on the production runtime (Node v20.19.0, per
 * CLAUDE.md) the import throws ERR_UNKNOWN_FILE_EXTENSION, so these tests SKIP
 * there rather than turning `npm test` red for anyone on that version.
 *
 * Run: node --test tests/reportsSort.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MOD = pathToFileURL(path.join(__dirname, '..', 'frontend', 'src', 'lib', 'reportSort.ts')).href;
const load = () => import(MOD);

// Type stripping for a .ts entry point landed in Node 22.18 (unflagged). Below
// that the dynamic import above throws ERR_UNKNOWN_FILE_EXTENSION — a FAILURE,
// not a skip, which is why this is gated the way tests/dnsSync.test.js gates on
// its own preconditions.
const TS_STRIP_MIN = [22, 18];
function tsStripUnavailable() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj > TS_STRIP_MIN[0]) return null;
  if (maj === TS_STRIP_MIN[0] && min >= TS_STRIP_MIN[1]) return null;
  return `node ${process.versions.node} cannot strip types from a .ts entry point (needs >= ${TS_STRIP_MIN.join('.')}); frontend/src/lib/reportSort.ts is covered by the frontend build instead`;
}
const col = (vals) => vals.map((v) => ({ v }));
const order = (rows) => rows.map((r) => r.v);

test('sort: a column of numbers with one not-available cell still sorts numerically', async (t) => {
  const why = tsStripUnavailable();
  if (why) { t.skip(why); return; }
  const { sortReportRows } = await load();
  const rows = col(['10', '9', '—', '100', '2']);
  assert.deepStrictEqual(order(sortReportRows(rows, 'v', 'asc')), ['2', '9', '10', '100', '—'], 'ascending must be numeric and must not lead with the not-available cell');
  assert.deepStrictEqual(order(sortReportRows(rows, 'v', 'desc')), ['100', '10', '9', '2', '—'], 'descending must be numeric, not-available still last');
});

test('sort: not-available cells sort last regardless of direction', async (t) => {
  const why = tsStripUnavailable();
  if (why) { t.skip(why); return; }
  const { sortReportRows } = await load();
  const rows = col(['—', 3, null, 1, '', 2]);
  const asc = order(sortReportRows(rows, 'v', 'asc'));
  const desc = order(sortReportRows(rows, 'v', 'desc'));
  assert.deepStrictEqual(asc.slice(0, 3), [1, 2, 3], 'ascending numbers first');
  assert.deepStrictEqual(desc.slice(0, 3), [3, 2, 1], 'descending numbers first');
  assert.ok(asc.slice(3).every((v) => v === '—' || v === null || v === ''), 'ascending: sentinels occupy the tail');
  assert.ok(desc.slice(3).every((v) => v === '—' || v === null || v === ''), 'descending: sentinels must not migrate to the top');
});

test('sort: a genuinely textual column still sorts lexically', async (t) => {
  const why = tsStripUnavailable();
  if (why) { t.skip(why); return; }
  const { sortReportRows } = await load();
  const rows = col(['zone-b', 'zone-10', 'zone-9', 'alpha', '—']);
  assert.deepStrictEqual(
    order(sortReportRows(rows, 'v', 'asc')),
    ['—', 'alpha', 'zone-9', 'zone-10', 'zone-b'].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    'a text column must keep the old localeCompare ordering, not become numeric',
  );
});

test('sort: IP-like cells are not mistaken for numbers', async (t) => {
  const why = tsStripUnavailable();
  if (why) { t.skip(why); return; }
  const { sortReportRows } = await load();
  const rows = col(['10.0.0.9', '10.0.0.10', '9.1.1.1']);
  assert.deepStrictEqual(order(sortReportRows(rows, 'v', 'asc')), ['9.1.1.1', '10.0.0.9', '10.0.0.10'], 'dotted quads stay on the lexical-numeric path');
});

test('sort: decimals order by value, not by digit run (the real pre-fix defect)', async (t) => {
  const why = tsStripUnavailable();
  if (why) { t.skip(why); return; }
  const { sortReportRows } = await load();
  // localeCompare(..., {numeric: true}) compares the runs "5" and "25", so the old
  // path called 1.25 larger than 1.5. Utilisation and lag columns are decimals.
  const rows = col(['1.5', '1.25', '10.1', '2']);
  assert.deepStrictEqual(order(sortReportRows(rows, 'v', 'asc')), ['1.25', '1.5', '2', '10.1'], 'decimal cells must compare as numbers');
});

test('sort: a not-available cell never LEADS the column ascending', async (t) => {
  const why = tsStripUnavailable();
  if (why) { t.skip(why); return; }
  const { sortReportRows } = await load();
  // '—' is above every digit by code point, which is how it used to reach the top.
  const asc = order(sortReportRows(col(['—', '1']), 'v', 'asc'));
  assert.strictEqual(asc[0], '1', 'the measured row leads; the unmeasured one does not');
});
