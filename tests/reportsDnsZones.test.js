'use strict';
/**
 * reportsDnsZones.test.js — the DNS Zone report's "Stale 90d+" column.
 *
 * Why this file exists: the column used to count dns_records rows whose last_seen was
 * over 90 days old. That measures when DDIVault last SAW a record, not how long it has
 * sat untouched in DNS, so an abandoned record still in the zone is refreshed every
 * cycle and never counted. The honest source is dns_stale_records (the DNS server's own
 * aging timestamps). That feed only covers zones whose dns_zones.stale_checked_at is
 * fresh; reverse zones and zones on DHCP-only servers stay NULL forever, and a zone
 * whose last read failed keeps an OLD stamp. Those must render '—', never 0.
 *
 * ⛔ THE REGRESSION THIS PINS is "no coverage collapsed into zero", including in the
 * summary KPI (a string once one cell is '—') and the green drill-down fact.
 *
 * The fake db returns canned rows and records SQL; the coverage horizon is evaluated in
 * SQL (stale_covered), so these tests supply that column the way Postgres would.
 *
 * Run: node --test tests/reportsDnsZones.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { REPORTS } = require('../api/reports');
const gather = REPORTS['dns-zones'].gather;

function fakeDb(rows) {
  const queries = [];
  return {
    queries,
    query(sql, params) { queries.push({ sql, params }); return Promise.resolve({ rows }); },
  };
}
function zone(over) {
  return Object.assign({
    id: 1, zone_name: 'a.example', zone_type: 'Primary', is_reverse: false, record_count: 5,
    soa_serial: 1, replication_lag: null, server: 'dc01',
    a_count: 1, aaaa_count: 0, cname_count: 0, mx_count: 0, ptr_count: 0, txt_count: 0,
    stale_count: '0', stale_checked_at: new Date(), stale_covered: true,
  }, over);
}

test('dns-zones: stale comes from dns_stale_records, not dns_records.last_seen', async () => {
  const db = fakeDb([zone({ stale_count: '4' })]);
  const out = await gather(db, {}, null);
  const sql = db.queries[0].sql;
  assert.ok(sql.includes('dns_stale_records'), 'query must read dns_stale_records');
  assert.ok(!/last_seen\s*<\s*NOW\(\)\s*-\s*INTERVAL\s*'90 days'/.test(sql), 'must not measure last_seen age');
  assert.ok(sql.includes('stale_checked_at'), 'query must select the coverage stamp');
  assert.strictEqual(out.rows[0].stale, 4, 'covered zone shows the feed count');
  // The horizon lives in SQL, so the fake rows cannot exercise it: pin its text.
  // ⛔ 30 h, NOT 6 h. stale_checked_at is written by detectStaleRecords, which the
  // collector runs ONCE PER DAY at/after 02:00 — not by the 20-minute DNS monitor.
  // A 6 h horizon reported every zone as uncovered for ~18 hours of every day.
  assert.match(sql, /stale_checked_at > NOW\(\) - INTERVAL '30 hours'/, 'coverage must span the DAILY feed period plus slack');
  assert.match(sql, /stale_checked_at IS NOT NULL AND/, 'a NULL stamp must never count as covered');
});

test('dns-zones: a zone the feed never covered renders as not-available, not 0', async () => {
  const db = fakeDb([zone({ stale_count: '0', stale_checked_at: null, stale_covered: false })]);
  const out = await gather(db, {}, null);
  assert.strictEqual(out.rows[0].stale, '—', 'NULL stamp must be not-available');
});

test('dns-zones: a zone whose stamp is old (last read failed) renders as not-available', async () => {
  const db = fakeDb([zone({ stale_checked_at: new Date(0), stale_covered: false })]);
  const out = await gather(db, {}, null);
  assert.strictEqual(out.rows[0].stale, '—', 'old stamp must not be trusted as zero');
});

test('dns-zones: a zone covered with zero stale renders 0, not not-available', async () => {
  const db = fakeDb([zone()]);
  const out = await gather(db, {}, null);
  assert.strictEqual(out.rows[0].stale, 0, 'fresh stamp and no rows is a real zero');
});

test('dns-zones: the Stale Records summary ignores not-available rows and stays numeric', async () => {
  const db = fakeDb([
    zone({ id: 1, stale_count: '3' }),
    zone({ id: 2, stale_checked_at: null, stale_covered: false }),
    zone({ id: 3, stale_count: '2' }),
  ]);
  const out = await gather(db, {}, null);
  const kpi = out.summary.find(s => s.label === 'Stale Records');
  assert.strictEqual(kpi.value, 5, 'sum covers numeric cells only and is a number');
});

test('dns-zones: a not-available row is not coloured green or yellow', async () => {
  const db = fakeDb([zone({ stale_checked_at: null, stale_covered: false }), zone({ id: 2, stale_count: '2' })]);
  const out = await gather(db, {}, null);
  const col = out.columns.find(c => c.key === 'stale');
  assert.ok(!col.color(out.rows[0]), 'not-available must have no colour');
  assert.ok(col.color(out.rows[1]), 'a positive count is still highlighted');
});

test('dns-zones: the Stale Records KPI is not-available when NOTHING was covered', async () => {
  // ⛔ The defect this pins: with every zone uncovered the KPI summed zero numeric
  // cells and printed a confident "Stale Records: 0". A zero that means "nothing was
  // measured" is worse than no number at all — it is the anti-goal of this column.
  const db = fakeDb([
    zone({ id: 1, stale_checked_at: null, stale_covered: false }),
    zone({ id: 2, stale_checked_at: new Date(0), stale_covered: false }),
  ]);
  const out = await gather(db, {}, null);
  const kpi = out.summary.find(s => s.label === 'Stale Records');
  assert.strictEqual(kpi.value, '—', 'no covered row at all must read as not-available, never 0');
  assert.ok(!kpi.color, 'a not-available KPI carries no severity colour');
});

test('dns-zones: one covered zone is enough to make the KPI numeric again', async () => {
  const db = fakeDb([
    zone({ id: 1, stale_checked_at: null, stale_covered: false }),
    zone({ id: 2, stale_count: '0' }),
  ]);
  const out = await gather(db, {}, null);
  const kpi = out.summary.find(s => s.label === 'Stale Records');
  assert.strictEqual(kpi.value, 0, 'a real measured zero is still a number');
});

test('dns-zones: the coverage horizon is defined ONCE, not copied per query', () => {
  // It was pasted into both the report query and the zone drill-down, so the two
  // could drift. Pin the de-duplication at the source level, where it lives.
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'reports.js'), 'utf8');
  const hardcoded = src.match(/stale_checked_at\s*>\s*NOW\(\)\s*-\s*INTERVAL\s*'\d+\s*hours'/g) || [];
  assert.strictEqual(hardcoded.length, 0, `no query may hard-code the horizon (found ${hardcoded.length})`);
  const defs = src.match(/stale_checked_at > NOW\(\) - INTERVAL '\$\{STALE_COVERAGE_HOURS\} hours'/g) || [];
  assert.strictEqual(defs.length, 1, `the predicate must be built in exactly one place (found ${defs.length})`);
  const uses = src.match(/STALE_COVERED_SQL/g) || [];
  assert.ok(uses.length >= 3, 'one definition plus the report query and the zone drill-down must use it');
  assert.match(src, /STALE_COVERAGE_HOURS\s*=\s*30/, 'the horizon must be a named constant derived from the daily feed');
  assert.match(src, /02:00/, 'the constant must record WHY (the feed is daily at 02:00), so the 6 h mistake cannot repeat');
});
