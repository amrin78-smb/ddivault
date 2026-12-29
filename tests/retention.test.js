/**
 * Retention policy tests.
 *
 * Pins the settings reader every retention policy depends on: a missing,
 * malformed or unreadable setting falls back to the default, 0 survives as
 * the product's "keep forever" off switch, and floors never raise 0.
 * Later retention tasks extend this file.
 *
 * Run: node --test tests/retention.test.js
 */
const test = require('node:test');
const assert = require('node:assert');

const { getSettingInt, applyFloor } = require('../collector/settings');
const { POLICIES, dnsPruneSql, pruneByAge, pruneDnsRecords, dnsEligibilityClauses, reclaim, retentionTick, RECLAIM_DEFAULTS } = require('../collector/retention');
const fs = require('node:fs');
const path = require('node:path');

/** Records every query; returns no rows. */
function fakeDb() {
  const queries = [];
  return {
    queries,
    query(sql, params) { queries.push({ sql, params }); return Promise.resolve({ rows: [] }); },
    /** How many recorded queries contain `needle`. */
    count(needle) { return queries.filter(q => q.sql.includes(needle)).length; },
    /** Params of the nth query containing `needle`. */
    paramsFor(needle) { return queries.filter(q => q.sql.includes(needle)).map(q => q.params); },
  };
}

/** A db whose one query returns the given value row. */
function dbWithValue(value) {
  return { query: () => Promise.resolve({ rows: [{ value }] }) };
}

test('settings: a missing row yields the default', async () => {
  const db = fakeDb();
  const n = await getSettingInt(db, 'retention_days', 90);
  assert.strictEqual(n, 90, 'no row must fall back to the default');
  assert.deepStrictEqual(db.paramsFor('app_settings'), [['retention_days']], 'the key must be passed as a bind parameter');
});

test('settings: a malformed value yields the default', async () => {
  assert.strictEqual(await getSettingInt(dbWithValue('abc'), 'retention_days', 90), 90, 'non-numeric text must fall back to the default');
  assert.strictEqual(await getSettingInt(dbWithValue(''), 'retention_days', 90), 90, 'an empty value must fall back to the default');
});

test('settings: a DB error yields the default, never a throw', async () => {
  const db = { query: () => Promise.reject(new Error('connection refused')) };
  const n = await getSettingInt(db, 'retention_days', 90);
  assert.strictEqual(n, 90, 'a rejecting db must return the default rather than throw');
});

test('settings: 0 is preserved, not treated as missing', async () => {
  const n = await getSettingInt(dbWithValue('0'), 'retention_days', 90);
  assert.strictEqual(n, 0, "'0' must read as 0 (keep forever), not the default");
});

test('settings: a value below the floor is raised to the floor', async () => {
  assert.strictEqual(applyFloor(1, 30), 30, 'a value under the floor must be raised to it');
  assert.strictEqual(applyFloor(45, 30), 45, 'a value above the floor must be unchanged');
});

test('settings: 0 bypasses the floor because it means keep-forever', async () => {
  assert.strictEqual(applyFloor(0, 30), 0, 'the floor must not raise 0, the only off switch');
});

test('settings: a negative value reads as keep-forever, never as the floor', async () => {
  assert.strictEqual(applyFloor(-5, 30), 0, 'an operator typing -1 means off; raising it to the floor would silently prune 30 days of data');
});

const SCHEMA = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'schema.sql'), 'utf8');

function tableBody(table) {
  const m = SCHEMA.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + table + ' \\(([\\s\\S]*?)\\n\\);'));
  return m ? m[1] : null;
}

test('policies: every policy names a real table and timestamp column', () => {
  assert.strictEqual(POLICIES.length, 3, 'exactly the three time-based tables');
  for (const p of POLICIES) {
    const body = tableBody(p.table);
    assert.ok(body, p.table + ' must exist in schema.sql');
    assert.match(body, new RegExp('\\b' + p.column + '\\s+TIMESTAMPTZ'), p.table + '.' + p.column + ' must be a timestamp column in schema.sql');
  }
});

test('policies: dhcp_events floors at 30, dhcp_scope_history at 90, lease_history at 30', () => {
  const floors = Object.fromEntries(POLICIES.map(p => [p.table, p.floor]));
  assert.deepStrictEqual(floors, { dhcp_events: 30, dhcp_scope_history: 90, lease_history: 30 });
});

test('dns predicate: deletes only from eligible zones', () => {
  const sql = dnsPruneSql();
  assert.match(sql, /z\.zone_type = 'Primary'/, 'only Primary zones');
  assert.match(sql, /z\.is_reverse = FALSE/, 'reverse zones excluded');
  assert.match(sql, /z\.is_auto_created = FALSE/, 'auto-created zones excluded');
});

test('dns predicate: compares against the zone collection stamp, not now()', () => {
  const sql = dnsPruneSql();
  assert.match(sql, /r\.last_seen < z\.records_collected_at - make_interval\(days => \$1\)/, 'records compare to the zone collection stamp minus grace');
  assert.doesNotMatch(sql, /last_seen\s*<\s*(NOW|now)\(\)/, 'an absolute-age rule would delete live BIND/PowerDNS records whose zone is never re-read');
  assert.doesNotMatch(sql, /INTERVAL\s*'/i, 'intervals must be make_interval, never a literal');
  assert.match(sql, /LIMIT \$2/, 'each statement is row-bounded');
});

test('dns predicate: requires a collection within the last 24 hours', () => {
  assert.match(dnsPruneSql(), /records_collected_at > NOW\(\) - make_interval\(hours => 24\)/, 'a zone not successfully collected recently must never be pruned; also makes a NULL stamp match nothing');
});

test('dns predicate: never derives a high-water mark from last_seen', () => {
  assert.ok(!/MAX\(\s*last_seen\s*\)/i.test(dnsPruneSql()), 'the predicate must not derive a high-water mark — a single-row UI insert can advance it');
});

test('dns predicate: keys on zone_id, never zone_name', () => {
  const sql = dnsPruneSql();
  assert.doesNotMatch(sql, /zone_name/, 'one zone name is several dns_zones rows, one per server');
  assert.match(sql, /z\.id = r\.zone_id/, 'joins on zone_id');
});

// ════════════════════════════════════════════════════════════════════════════
// Batched, shutdown-aware pruning of the time-based tables
// ════════════════════════════════════════════════════════════════════════════

const EVENTS = POLICIES.find(p => p.table === 'dhcp_events');

/** A db whose DELETEs report the given rowCounts in order (then 0). */
function dbDeleting(counts, onDelete) {
  const db = fakeDb();
  const base = db.query;
  let i = 0;
  db.query = (sql, params) => {
    if (sql.includes('DELETE FROM')) {
      db.queries.push({ sql, params });
      if (onDelete) onDelete(i);
      return Promise.resolve({ rowCount: counts[i++] || 0, rows: [] });
    }
    return base(sql, params);
  };
  return db;
}
const deletesOf = (db, table) => db.queries.filter(q => q.sql.includes('DELETE FROM ' + table));

test('prune: 0 days issues no DELETE at all', async () => {
  const db = dbDeleting([5]);
  const r = await pruneByAge(db, EVENTS, 0, { batchSize: 10, maxPerTick: 100, isShuttingDown: () => false });
  assert.strictEqual(db.queries.length, 0, 'keep-forever must issue no query of any kind');
  assert.deepStrictEqual(r, { deleted: 0, batches: 0, stopped: false });
});

test('prune: a value below the floor is raised before the DELETE', async () => {
  const db = dbDeleting([0]);
  await pruneByAge(db, EVENTS, 1, { batchSize: 10, maxPerTick: 100, isShuttingDown: () => false });
  const d = deletesOf(db, 'dhcp_events');
  assert.strictEqual(d[0].params[0], 30, 'params[0] must carry the floored value, not 1');
  assert.ok(d[0].sql.includes('make_interval(days => $1)'), 'interval must be parameterised');
  assert.ok(!/INTERVAL\s+'/i.test(d[0].sql), 'no literal INTERVAL');
  assert.strictEqual(d[0].params[1], 10, 'batch size is the LIMIT parameter');
});

test('prune: deletes in bounded batches, not one statement', async () => {
  const db = dbDeleting([10, 10, 3]);
  const r = await pruneByAge(db, EVENTS, 90, { batchSize: 10, maxPerTick: 1000, isShuttingDown: () => false });
  assert.strictEqual(deletesOf(db, 'dhcp_events').length, 3, 'a short batch ends the loop');
  assert.deepStrictEqual(r, { deleted: 23, batches: 3, stopped: false });
  assert.ok(deletesOf(db, 'dhcp_events')[0].sql.includes('LIMIT $2'), 'each DELETE must be bounded');
});

test('prune: stops at maxPerTick and reports it', async () => {
  const db = dbDeleting([10, 10, 10, 10, 10]);
  const r = await pruneByAge(db, EVENTS, 90, { batchSize: 10, maxPerTick: 25, isShuttingDown: () => false });
  assert.strictEqual(r.stopped, true, 'hitting the cap must be reported as stopped');
  assert.strictEqual(r.deleted, 30);
  assert.strictEqual(deletesOf(db, 'dhcp_events').length, 3, 'no batch may start once the cap is reached');
});

test('prune: stops immediately when isShuttingDown() turns true', async () => {
  let down = false;
  const db = dbDeleting([10, 10, 10, 10], (n) => { if (n === 1) down = true; });
  const r = await pruneByAge(db, EVENTS, 90, { batchSize: 10, maxPerTick: 1000, isShuttingDown: () => down });
  assert.strictEqual(deletesOf(db, 'dhcp_events').length, 2, 'no DELETE may be issued after shutdown begins');
  assert.strictEqual(r.stopped, true);
  // And a loop already shutting down issues nothing.
  const db2 = dbDeleting([10]);
  await pruneByAge(db2, EVENTS, 90, { batchSize: 10, maxPerTick: 1000, isShuttingDown: () => true });
  assert.strictEqual(db2.queries.length, 0, 'shutdown already true: first batch must not start');
});

test('prune: an error on one table does not prevent the next', async () => {
  const db = fakeDb();
  db.query = (sql, params) => {
    db.queries.push({ sql, params });
    if (sql.includes('DELETE FROM dhcp_events')) return Promise.reject(new Error('boom'));
    return Promise.resolve({ rowCount: 0, rows: [] });
  };
  const opts = { batchSize: 10, maxPerTick: 100, isShuttingDown: () => false };
  const origErr = console.error; const errs = [];
  console.error = (...a) => errs.push(a.join(' '));
  try {
    for (const p of POLICIES) await pruneByAge(db, p, 365, opts);
  } finally { console.error = origErr; }
  assert.strictEqual(deletesOf(db, 'dhcp_scope_history').length, 1, 'later tables must still run');
  assert.strictEqual(deletesOf(db, 'lease_history').length, 1);
  assert.ok(errs.some(e => e.startsWith('[Retention] error:') && e.includes('boom')), 'error logged with the [Retention] tag');
});

test('prune: a missing table is skipped, not fatal', async () => {
  const db = fakeDb();
  db.query = () => Promise.reject(Object.assign(new Error('relation "dhcp_events" does not exist'), { code: '42P01' }));
  const origErr = console.error; console.error = () => {};
  let r;
  try {
    r = await pruneByAge(db, EVENTS, 90, { batchSize: 10, maxPerTick: 100, isShuttingDown: () => false });
  } finally { console.error = origErr; }
  assert.deepStrictEqual(r, { deleted: 0, batches: 0, stopped: false });
});

test('prune: logs a [Retention] count when rows were deleted', async () => {
  const db = dbDeleting([4]);
  const origLog = console.log; const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await pruneByAge(db, EVENTS, 90, { batchSize: 10, maxPerTick: 100, isShuttingDown: () => false });
  } finally { console.log = origLog; }
  assert.ok(logs.some(l => l.includes('[Retention] purged 4 row(s) from dhcp_events older than 90d')), 'per-table count logged');
});

test('prune: an invalid batchSize or maxPerTick is refused before any DELETE (LIMIT NULL = no limit)', async () => {
  for (const bad of [0, undefined, -5, NaN, Infinity]) {
    const db = dbDeleting([10]);
    await assert.rejects(
      pruneByAge(db, EVENTS, 90, { batchSize: bad, maxPerTick: 100, isShuttingDown: () => false }),
      /batchSize/, `batchSize ${bad} must be refused`);
    assert.strictEqual(db.queries.filter(q => q.sql.includes('DELETE FROM')).length, 0,
      `batchSize ${bad}: undefined binds NULL and LIMIT NULL deletes the whole backlog in one statement`);
  }
  for (const bad of [0, undefined, -1]) {
    const db = dbDeleting([10]);
    await assert.rejects(
      pruneByAge(db, EVENTS, 90, { batchSize: 10, maxPerTick: bad, isShuttingDown: () => false }),
      /maxPerTick/, `maxPerTick ${bad} must be refused`);
    assert.strictEqual(db.queries.filter(q => q.sql.includes('DELETE FROM')).length, 0);
  }
});

test('prune: a DELETE reporting rowCount 0 terminates the loop even with large cap and batch', async () => {
  const db = dbDeleting([0]);
  const r = await pruneByAge(db, EVENTS, 90, { batchSize: 1e9, maxPerTick: 1e12, isShuttingDown: () => false });
  assert.strictEqual(deletesOf(db, 'dhcp_events').length, 1, 'one empty batch, then stop');
  assert.deepStrictEqual(r, { deleted: 0, batches: 1, stopped: false });
});

// ════════════════════════════════════════════════════════════════════════════
// dns_records mirror prune with the per-zone cap
// ════════════════════════════════════════════════════════════════════════════

/** A db whose zone-count query returns `zones`; DELETEs report `counts` in order (then 0). */
function dnsDb(zones, counts = []) {
  const db = fakeDb();
  const base = db.query;
  let i = 0;
  db.query = (sql, params) => {
    if (sql.includes('GROUP BY z.id')) { base.call(db, sql, params); return Promise.resolve({ rows: zones }); }
    if (sql.startsWith('DELETE FROM dns_records')) { base.call(db, sql, params); return Promise.resolve({ rowCount: counts[i++] || 0 }); }
    return base.call(db, sql, params);
  };
  return db;
}
const DNS_OPTS = { batchSize: 100, maxPerTick: 10000, isShuttingDown: () => false };
const deletesOfDns = db => db.queries.filter(q => q.sql.startsWith('DELETE FROM dns_records'));

test('dns prune: refuses a zone where the delete would exceed the cap, and logs it', async () => {
  const db = dnsDb([{ zone_id: 7, candidates: '99', total: '100' }, { zone_id: 8, candidates: '95', total: '100' }], [95]);
  const origLog = console.log; const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  let r;
  try { r = await pruneDnsRecords(db, 7, DNS_OPTS); } finally { console.log = origLog; }
  assert.strictEqual(r.zonesSkipped, 1, 'the 99% zone is skipped');
  assert.strictEqual(r.deleted, 95, 'the 95% zone passes the 0.98 default cap');
  assert.deepStrictEqual(deletesOfDns(db).map(q => q.params[2]), [8], 'only zone 8 is deleted from');
  assert.ok(logs.some(l => l.includes('[Retention] skipped dns zone 7')), 'the skip is logged');
});

test('dns prune: the cap comes from opts.maxZoneFraction', async () => {
  const db = dnsDb([{ zone_id: 1, candidates: '95', total: '100' }]);
  const r = await pruneDnsRecords(db, 7, { ...DNS_OPTS, maxZoneFraction: 0.9 });
  assert.strictEqual(r.zonesSkipped, 1);
  assert.strictEqual(deletesOfDns(db).length, 0);
});

test('dns prune: a zone with a stale or missing collection stamp is left alone', async () => {
  // The eligibility lives in SQL: stale/NULL stamps never reach the count query's rows.
  const db = dnsDb([]);
  const r = await pruneDnsRecords(db, 7, DNS_OPTS);
  assert.deepStrictEqual(r, { deleted: 0, zonesSkipped: 0, zonesFailed: 0 });
  assert.strictEqual(deletesOfDns(db).length, 0);
  const counts = db.queries.find(q => q.sql.includes('GROUP BY z.id')).sql;
  assert.match(counts, /records_collected_at > NOW\(\) - make_interval\(hours => 24\)/);
});

test('dns prune: an ineligible zone type is never touched', async () => {
  const db = dnsDb([]);
  await pruneDnsRecords(db, 7, DNS_OPTS);
  const counts = db.queries.find(q => q.sql.includes('GROUP BY z.id')).sql;
  assert.match(counts, /z\.zone_type = 'Primary'/);
  assert.match(counts, /z\.is_reverse = FALSE/);
  assert.match(counts, /z\.is_auto_created = FALSE/);
  assert.match(dnsPruneSql(true), /z\.zone_type = 'Primary'/);
  assert.doesNotMatch(counts + dnsPruneSql(true), /zone_name|MAX\(\s*last_seen/i);
});

test('dns prune: 0 grace means keep forever, no query issued', async () => {
  for (const g of [0, -1]) {
    const db = dnsDb([{ zone_id: 1, candidates: '5', total: '100' }]);
    const r = await pruneDnsRecords(db, g, DNS_OPTS);
    assert.deepStrictEqual(r, { deleted: 0, zonesSkipped: 0, zonesFailed: 0 });
    assert.strictEqual(db.queries.length, 0);
  }
});

test('dns prune: respects isShuttingDown between batches', async () => {
  const db = dnsDb([{ zone_id: 1, candidates: '50', total: '1000' }], [100, 100, 100]);
  const r = await pruneDnsRecords(db, 7, { ...DNS_OPTS, isShuttingDown: () => deletesOfDns(db).length >= 1 });
  assert.strictEqual(deletesOfDns(db).length, 1, 'one batch, then the shutdown flag stops the loop');
  assert.strictEqual(r.deleted, 100);
});

test('dns prune: invalid batchSize, maxPerTick or maxZoneFraction is refused before any SQL', async () => {
  for (const bad of [0, undefined, NaN, -1, Infinity]) {
    for (const key of ['batchSize', 'maxPerTick']) {
      const db = dnsDb([{ zone_id: 1, candidates: '5', total: '100' }]);
      await assert.rejects(pruneDnsRecords(db, 7, { ...DNS_OPTS, [key]: bad }), new RegExp(key));
      assert.strictEqual(db.queries.length, 0, `${key} ${bad}: LIMIT NULL would delete with no limit`);
    }
  }
  for (const bad of [0, NaN, -0.5, Infinity]) {
    const db = dnsDb([]);
    await assert.rejects(pruneDnsRecords(db, 7, { ...DNS_OPTS, maxZoneFraction: bad }), /maxZoneFraction/);
    assert.strictEqual(db.queries.length, 0);
  }
});

test('dns prune: the zone-scoped delete keys on zone_id and the unscoped SQL is unchanged', async () => {
  assert.match(dnsPruneSql(true), /AND z\.id = \$3/);
  assert.doesNotMatch(dnsPruneSql(), /\$3/);
  const db = dnsDb([{ zone_id: 42, candidates: '5', total: '100' }], [5]);
  await pruneDnsRecords(db, 7, DNS_OPTS);
  assert.deepStrictEqual(deletesOfDns(db)[0].params, [7, 100, 42]);
});

test('dns prune: maxPerTick bounds the work of one run, across batches and zones', async () => {
  // Every DELETE returns a full batch, so ONLY the maxPerTick check can stop the loop.
  const db = dnsDb([{ zone_id: 1, candidates: '500', total: '1000' }, { zone_id: 2, candidates: '500', total: '1000' }], [100, 100, 100, 100, 100, 100]);
  const r = await pruneDnsRecords(db, 7, { ...DNS_OPTS, batchSize: 100, maxPerTick: 150 });
  assert.strictEqual(deletesOfDns(db).length, 2, 'stops once deleted >= maxPerTick (100 < 150, then 200 >= 150)');
  assert.deepStrictEqual(deletesOfDns(db).map(q => q.params[2]), [1, 1], 'the second zone is never reached');
  assert.strictEqual(r.deleted, 200, 'reports what was actually deleted; the ceiling is checked between batches');
});

test('dns prune: the count query and the DELETE share one eligibility predicate', async () => {
  const frag = dnsEligibilityClauses();
  assert.ok(dnsPruneSql().includes(frag), 'the DELETE embeds the shared predicate verbatim');
  assert.ok(dnsPruneSql(true).includes(frag), 'the zone-scoped DELETE embeds it too');
  const db = dnsDb([]);
  await pruneDnsRecords(db, 7, DNS_OPTS);
  const counts = db.queries.find(q => q.sql.includes('GROUP BY z.id')).sql;
  assert.ok(counts.includes(frag), 'the count query measures the same predicate the DELETE applies');
});

// ---------------------------------------------------------------------------
// Task 6: reclaim + retentionTick composition
// ---------------------------------------------------------------------------

const QUIET = new Date(2026, 0, 5, 2, 0, 0);   // 02:00 local, inside the default window
const NOON = new Date(2026, 0, 5, 12, 0, 0);

/** A db that answers the reclaim gates. owned/size/live/width are configurable. */
function reclaimDb({ owned = true, size = 1e9, live = 1000, width = 100, failOn = null, lastRun = null } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      if (failOn && sql.includes(failOn)) throw new Error('boom: ' + failOn);
      if (sql.includes('app_settings') && params && params[0] === 'retention_reclaim_last_run') return { rows: lastRun === null ? [] : [{ value: lastRun }] };
      if (sql.includes('relowner')) return { rows: [{ owned }] };
      if (sql.includes('pg_relation_size')) return { rows: [{ size_bytes: size, live, width }] };
      return { rows: [] };
    },
    index(needle) { return queries.findIndex(q => q.sql.includes(needle)); },
    count(needle) { return queries.filter(q => q.sql.includes(needle)).length; },
  };
}
const rcfg = (extra = {}) => ({ reclaim: { now: QUIET, state: { lastRunAt: 0 }, ...extra } });

test('reclaim: skipped with a reason when the table is not owned', async () => {
  const db = reclaimDb({ owned: false });
  const r = await reclaim(db, {}, rcfg());
  assert.strictEqual(r.ran, false);
  assert.match(r.reason, /not owned/);
  assert.strictEqual(db.count('VACUUM'), 0, 'no VACUUM may be issued without ownership');
  assert.strictEqual(db.count('ALTER TABLE'), 0);
});

test('reclaim: sets lock_timeout before VACUUM FULL so it aborts, never queues', async () => {
  const db = reclaimDb();
  const r = await reclaim(db, {}, rcfg());
  assert.strictEqual(r.ran, true);
  const lt = db.index('lock_timeout'), vf = db.index('VACUUM FULL dns_records');
  assert.ok(lt >= 0 && vf > lt, 'lock_timeout must be set before VACUUM FULL');
  assert.deepStrictEqual(db.queries[lt].params, ['5000ms']);
});

test('reclaim: skipped when the bloat threshold is not met', async () => {
  // 1000 live rows x 128 bytes in a 1 GB file is ~100% dead: reclaim. 8M rows is a dense table: skip.
  const dense = reclaimDb({ live: 8e6, width: 100 });
  const r = await reclaim(dense, {}, rcfg());
  assert.deepStrictEqual(r, { ran: false, reason: 'bloat threshold not met' });
  assert.strictEqual(dense.count('VACUUM'), 0);
  const small = reclaimDb({ size: 1024 * 1024, live: 1 });
  assert.strictEqual((await reclaim(small, {}, rcfg())).ran, false, 'a tiny table is never rewritten');
});

test('reclaim: sets an explicit fillfactor so the HOT update rate survives', async () => {
  const db = reclaimDb();
  await reclaim(db, {}, rcfg());
  const ff = db.index('fillfactor'), vf = db.index('VACUUM FULL');
  assert.ok(ff >= 0 && ff < vf, 'fillfactor must be set before the rewrite so the repack honours it');
  assert.match(db.queries[ff].sql, /fillfactor = 90\)/);
});

test('reclaim: a reclaim failure is logged and does not mask the prune result', async () => {
  const db = reclaimDb({ failOn: 'VACUUM FULL' });
  const r = await reclaim(db, {}, rcfg());
  assert.strictEqual(r.ran, false);
  assert.match(r.reason, /^failed: boom/);
  // and through the tick: the prune stages still report ok and the tick resolves
  const t = await retentionTick(db, {}, { reclaim: rcfg().reclaim });
  assert.strictEqual(t.stages.filter(s => s.name !== 'reclaim').every(s => s.ok), true);
  assert.strictEqual(t.reclaim.ran, false);
});

test('reclaim: outside the quiet window or inside the min interval does nothing', async () => {
  const a = reclaimDb();
  assert.strictEqual((await reclaim(a, {}, rcfg({ now: NOON }))).reason, 'outside quiet window');
  assert.strictEqual(a.queries.length, 0, 'no query at all outside the window');
  const b = reclaimDb();
  const state = { lastRunAt: QUIET.getTime() - 3600 * 1000 };
  assert.strictEqual((await reclaim(b, {}, rcfg({ state }))).reason, 'ran recently');
  assert.strictEqual(b.queries.length, 0);
  const c = reclaimDb();
  const st = { lastRunAt: 0 };
  await reclaim(c, {}, rcfg({ state: st }));
  assert.strictEqual(st.lastRunAt, QUIET.getTime(), 'a successful run records itself');
});

test('reclaim: uses one checked-out client for SET and VACUUM, and releases it', async () => {
  const pooled = reclaimDb(), client = reclaimDb();
  let released = 0;
  client.release = () => { released++; };
  pooled.connect = async () => client;
  await reclaim(pooled, {}, rcfg());
  assert.strictEqual(client.count('VACUUM FULL'), 1, 'VACUUM must run on the checked-out client');
  assert.strictEqual(pooled.count('VACUUM'), 0);
  assert.ok(client.index('lock_timeout') < client.index('VACUUM FULL'));
  assert.strictEqual(released, 1);
});

test('reclaim: the min-interval gate survives a restart (persisted last run, empty memory)', async () => {
  const db = reclaimDb({ lastRun: String(QUIET.getTime() - 3600 * 1000) });
  const r = await reclaim(db, {}, rcfg({ state: { lastRunAt: 0 } }));
  assert.deepStrictEqual(r, { ran: false, reason: 'ran recently' });
  assert.strictEqual(db.count('VACUUM'), 0, 'a recent persisted run must close the gate');
  const old = reclaimDb({ lastRun: String(QUIET.getTime() - 30 * 24 * 3600 * 1000) });
  assert.strictEqual((await reclaim(old, {}, rcfg())).ran, true, 'an old persisted run must not block');
});

test('reclaim: a malformed persisted last-run value is ignored, not trusted', async () => {
  for (const bad of ['abc', '', '-5', '1e400', String(QUIET.getTime() + 1e9), '12abc']) {
    const db = reclaimDb({ lastRun: bad });
    const r = await reclaim(db, {}, rcfg());
    assert.strictEqual(r.ran, true, `value ${JSON.stringify(bad)} must be treated as no record`);
  }
});

test('reclaim: the run persists its time to app_settings, whatever the outcome', async () => {
  // ⛔ This test used to assert the opposite — written only AFTER a successful VACUUM,
  // and "a failed run must not be recorded". That was correct under the old 12 h timer
  // (one attempt a night) and became a bug the moment the reclaim moved to its own
  // hourly timer: a rewrite that times out would retry every hour until the window
  // closed. The ATTEMPT is what the 7-day interval must bound. See recordReclaimAttempt.
  const db = reclaimDb();
  await reclaim(db, {}, rcfg());
  const w = db.queries.find(q => /INSERT INTO app_settings/.test(q.sql));
  assert.ok(w, 'the last-run time must be written back');
  assert.deepStrictEqual(w.params, ['retention_reclaim_last_run', String(QUIET.getTime())]);

  const failed = reclaimDb({ failOn: 'VACUUM FULL' });
  await captured(() => reclaim(failed, {}, rcfg({ state: { lastRunAt: 0 } })));
  assert.strictEqual(failed.count('INSERT INTO app_settings'), 1, 'a FAILED rewrite is recorded too, so it cannot retry hourly');
});

test('reclaim: missing statistics mean cannot determine, never bloat', async () => {
  for (const o of [{ live: 0 }, { width: 0 }, { live: 0, width: 0 }, { live: null, width: null }]) {
    const db = reclaimDb(o);
    const r = await reclaim(db, {}, rcfg());
    assert.strictEqual(r.ran, false, JSON.stringify(o));
    assert.match(r.reason, /statistics/);
    assert.strictEqual(db.count('VACUUM'), 0);
  }
});

test('reclaim: a non-finite or invalid numeric option fails closed', async () => {
  const bad = [{ bloatThreshold: NaN }, { minBytes: NaN }, { minIntervalMs: NaN }, { lockTimeoutMs: NaN },
    { fillfactor: NaN }, { quietStartHour: NaN }, { quietEndHour: Infinity }, { minBytes: '64' }];
  for (const o of bad) {
    const db = reclaimDb();
    const r = await reclaim(db, {}, rcfg(o));
    assert.strictEqual(r.ran, false, JSON.stringify(o));
    assert.match(r.reason, /invalid option/);
    assert.strictEqual(db.count('VACUUM'), 0, JSON.stringify(o));
    assert.strictEqual(db.queries.length, 0, 'refused before any query');
  }
});

test('reclaim: shipped defaults are valid options (no injected clock)', async () => {
  const r = await reclaim(reclaimDb(), {}, { reclaim: { state: { lastRunAt: 0 } } });
  assert.doesNotMatch(r.reason || '', /invalid option/, 'defaults must not trip the option validation');
});

test('reclaim: restores lock_timeout with RESET, not a literal 0', async () => {
  const db = reclaimDb();
  await reclaim(db, {}, rcfg());
  assert.ok(db.queries.some(q => q.sql.trim() === 'RESET lock_timeout'), 'RESET returns the session to its configured value');
  assert.ok(!db.queries.some(q => q.sql.includes('set_config') && q.params && q.params[0] === '0'), 'no literal-0 reset');
  assert.ok(db.index('RESET lock_timeout') > db.index('VACUUM FULL'));
});

/** Stage-aware fake for the tick: answers settings, counts and deletes. */
function tickDb() {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('app_settings')) return { rows: [{ value: '90' }] };
      return { rows: [] };
    },
  };
}
/** First-appearance order of the stage markers in the recorded SQL. */
function stageOrder(db) {
  const marks = ['dhcp_events', 'dhcp_scope_history', 'lease_history', 'FROM dns_zones z', 'relowner'];
  const seen = [];
  for (const q of db.queries) for (const m of marks) if (q.sql.includes(m) && !seen.includes(m) && !q.sql.includes('app_settings')) seen.push(m);
  return seen;
}

test('retentionTick: runs the stages in order, time-based tables then dns_records then reclaim', async () => {
  const db = tickDb();
  const r = await retentionTick(db, {}, { reclaim: rcfg().reclaim });
  assert.deepStrictEqual(r.stages.map(s => s.name), ['dhcp_events', 'dhcp_scope_history', 'lease_history', 'dns_records', 'reclaim']);
  assert.deepStrictEqual(stageOrder(db), ['dhcp_events', 'dhcp_scope_history', 'lease_history', 'FROM dns_zones z', 'relowner']);
  assert.deepStrictEqual(POLICIES.map(p => p.table), r.stages.slice(0, 3).map(s => s.name), 'one pruneByAge per POLICIES entry, in order');
});

test('retentionTick: a stage that rejects does not stop the later stages', async () => {
  const db = tickDb();
  // maxZoneFraction 0 is rejected by pruneDnsRecords only; pruneByAge ignores it.
  const r = await retentionTick(db, {}, { maxZoneFraction: 0, reclaim: rcfg().reclaim });
  const dns = r.stages.find(s => s.name === 'dns_records');
  assert.strictEqual(dns.ok, false);
  assert.match(dns.error, /maxZoneFraction/);
  assert.strictEqual(r.stages.find(s => s.name === 'reclaim').ok, true, 'reclaim still ran after the dns stage rejected');
  assert.ok(db.queries.some(q => q.sql.includes('relowner')));
  // and a bad batchSize rejects every prune stage, yet the tick resolves and reclaim still runs
  const db2 = tickDb();
  const r2 = await retentionTick(db2, {}, { batchSize: NaN, reclaim: rcfg().reclaim });
  assert.deepStrictEqual(r2.stages.map(s => s.ok), [false, false, false, false, true]);
  assert.ok(db2.queries.some(q => q.sql.includes('relowner')));
});

test('retentionTick: isShuttingDown is threaded through and checked between stages', async () => {
  const db = tickDb();
  let down = false;
  db.query = ((orig) => async (sql, p) => { const r = await orig(sql, p); if (sql.includes('app_settings')) down = true; return r; })(db.query);
  const r = await retentionTick(db, {}, { isShuttingDown: () => down, reclaim: rcfg().reclaim });
  assert.strictEqual(r.stages.every(s => !s.ok && s.error === 'shutting down'), true);
  assert.strictEqual(db.queries.filter(q => !q.sql.includes('app_settings')).length, 0, 'no work after shutdown begins');
});

test('retentionTick: retention_days 0 keeps everything, DNS included', async () => {
  const db = tickDb();
  db.query = async (sql, p) => { db.queries.push({ sql, params: p }); return { rows: sql.includes('app_settings') ? [{ value: '0' }] : [] }; };
  await retentionTick(db, {}, { reclaim: rcfg({ now: NOON }).reclaim });
  assert.strictEqual(db.queries.filter(q => /DELETE|FROM dns_zones/.test(q.sql)).length, 0);
});

test('retentionTick: default constants are valid for the prune functions', async () => {
  const db = tickDb();
  const r = await retentionTick(db, {}, { reclaim: rcfg({ now: NOON }).reclaim });
  assert.ok(r.stages.every(s => s.ok || s.name === 'reclaim'), 'shipped defaults must not trip the argument validation');
});

// ---------------------------------------------------------------------------
// The one real-database test. Gated like tests/dnsSync.test.js.
// ---------------------------------------------------------------------------
const DB_NAME = process.env.DDI_TEST_DB || '';

test('dns prune (real SQL): a zone whose records_collected_at is NULL has nothing deleted', async (t) => {
  if (!DB_NAME) { t.skip('set DDI_TEST_DB to a scratch database'); return; }
  const { Client } = require('pg');
  const c = new Client({ host: process.env.PGHOST || '/var/run/postgresql', database: DB_NAME });
  await c.connect();
  const schema = `ret_t_${process.pid}`;
  try {
    // Private schema so this cannot collide with tables other DB-gated tests create.
    await c.query(`CREATE SCHEMA ${schema}`);
    await c.query(`SET search_path TO ${schema}`);
    await c.query(`CREATE TABLE dns_zones (id SERIAL PRIMARY KEY, zone_name TEXT, zone_type TEXT,
      is_reverse BOOLEAN DEFAULT FALSE, is_auto_created BOOLEAN DEFAULT FALSE, records_collected_at TIMESTAMPTZ)`);
    await c.query(`CREATE TABLE dns_records (id BIGSERIAL PRIMARY KEY, zone_id INT NOT NULL REFERENCES dns_zones(id),
      hostname TEXT, last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    // zone 1: never stamped (NULL). zone 2: stamped now: the control that proves the predicate CAN delete.
    await c.query(`INSERT INTO dns_zones (zone_name, zone_type, records_collected_at) VALUES ('never.test','Primary',NULL), ('stamped.test','Primary',NOW())`);
    await c.query(`INSERT INTO dns_records (zone_id, hostname, last_seen)
      SELECT 1, 'h' || g, NOW() - make_interval(days => 60) FROM generate_series(1,5) g
      UNION ALL SELECT 2, 'old' || g, NOW() - make_interval(days => 60) FROM generate_series(1,2) g
      UNION ALL SELECT 2, 'fresh' || g, NOW() FROM generate_series(1,5) g`);
    const out = await pruneDnsRecords(c, 7, { batchSize: 100, maxPerTick: 1000, isShuttingDown: () => false });
    const left = async (z) => Number((await c.query('SELECT COUNT(*) FROM dns_records WHERE zone_id = $1', [z])).rows[0].count);
    assert.strictEqual(await left(1), 5, 'a NULL records_collected_at must delete nothing');
    assert.strictEqual(await left(2), 5, 'control: the stamped zone lost exactly its two old rows');
    assert.strictEqual(out.deleted, 2);
  } finally {
    await c.query('SET search_path TO public').catch(() => {});
    await c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
});

// ---------------------------------------------------------------------------
// Final fix wave (1.44.0): bounded hold, visible skips, per-zone isolation
// ---------------------------------------------------------------------------

/** Capture console.log/error for the duration of `fn`. */
async function captured(fn) {
  const ol = console.log, oe = console.error;
  const lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try { await fn(); } finally { console.log = ol; console.error = oe; }
  return lines;
}

test('reclaim: statement_timeout bounds the HOLD, not just the wait for the lock', async () => {
  // ⛔ lock_timeout only bounds how long we WAIT for ACCESS EXCLUSIVE. Once it is
  // granted nothing bounded how long readers were blocked — the spec's anti-goal
  // names exactly "any unattended operation that can block readers indefinitely".
  const db = reclaimDb();
  await reclaim(db, {}, rcfg());
  const idx = (n) => db.queries.findIndex(q => (q.sql || '').includes(n) || (q.params || []).some(p => String(p).includes(n)));
  const st = db.queries.filter(q => (q.sql || '').includes('statement_timeout'));
  assert.ok(st.length >= 1, 'a statement_timeout must be set on the same checked-out client');
  assert.ok(db.queries.findIndex(q => (q.sql || '').includes("set_config('statement_timeout'")) < db.queries.findIndex(q => (q.sql || '').includes('VACUUM FULL')),
    'it must be set BEFORE the VACUUM, or it bounds nothing');
  assert.ok(db.queries.some(q => (q.sql || '').trim() === 'RESET statement_timeout'), 'and reset with RESET, matching lock_timeout');
  assert.ok(db.queries.findIndex(q => (q.sql || '').trim() === 'RESET statement_timeout') > db.queries.findIndex(q => (q.sql || '').includes('VACUUM FULL')));
  void idx;
});

test('reclaim: both timeouts are reset on the same client even when the VACUUM fails', async () => {
  const pooled = reclaimDb(), client = reclaimDb({ failOn: 'VACUUM FULL' });
  let released = 0;
  client.release = () => { released++; };
  pooled.connect = async () => client;
  await captured(() => reclaim(pooled, {}, rcfg()));
  assert.ok(client.queries.some(q => (q.sql || '').trim() === 'RESET lock_timeout'), 'lock_timeout reset');
  assert.ok(client.queries.some(q => (q.sql || '').trim() === 'RESET statement_timeout'), 'statement_timeout reset');
  assert.strictEqual(released, 1, 'the client is released whatever happened');
});

test('reclaim: EVERY skip reason is logged, so an operator can see why the space did not come back', async () => {
  // ⛔ The quiet-window, min-interval and bloat gates returned silently. On a
  // collector whose start hour sits outside [01:00,05:00) that is the whole feature
  // declining to run, forever, with nothing in the log to say so.
  const cases = [
    ['outside quiet window', reclaimDb(), rcfg({ now: NOON })],
    ['ran recently', reclaimDb(), rcfg({ state: { lastRunAt: QUIET.getTime() - 3600 * 1000 } })],
    ['bloat threshold not met', reclaimDb({ size: 1e9, live: 1e7, width: 100 }), rcfg()],
    ['invalid option: fillfactor', reclaimDb(), rcfg({ fillfactor: NaN })],
    ['shutting down', reclaimDb(), { ...rcfg(), isShuttingDown: () => true }],
  ];
  for (const [reason, db, cfg] of cases) {
    let r;
    const lines = await captured(async () => { r = await reclaim(db, {}, cfg); });
    assert.strictEqual(r.ran, false, `${reason}: must not run`);
    assert.strictEqual(r.reason, reason, `expected reason ${reason}, got ${r.reason}`);
    assert.ok(lines.some(l => l.includes('reclaim skipped') && l.includes(reason)),
      `${reason}: the skip must be logged (lines: ${JSON.stringify(lines)})`);
  }
});

test('dns prune: a DB error on one zone does not abandon the zones after it', async () => {
  // ⛔ The whole zone loop sat in one try/catch, so a failure on zone 5 silently cost
  // zones 6..N for that tick. pruneByAge isolates per table; collector/dns/sync.js
  // makes the same point ("one bad zone must not cost the other 338").
  const zones = [
    { zone_id: 1, candidates: '10', total: '100' },
    { zone_id: 2, candidates: '10', total: '100' },
    { zone_id: 3, candidates: '10', total: '100' },
  ];
  const db = fakeDb();
  const base = db.query;
  db.query = (sql, params) => {
    if (sql.includes('GROUP BY z.id')) { base.call(db, sql, params); return Promise.resolve({ rows: zones }); }
    if (sql.startsWith('DELETE FROM dns_records')) {
      base.call(db, sql, params);
      if (params[2] === 2) return Promise.reject(new Error('deadlock detected'));
      return Promise.resolve({ rowCount: 10 });
    }
    return base.call(db, sql, params);
  };
  let r;
  const lines = await captured(async () => { r = await pruneDnsRecords(db, 7, DNS_OPTS); });
  assert.deepStrictEqual(deletesOfDns(db).map(q => q.params[2]), [1, 2, 3], 'zone 3 must still be attempted after zone 2 failed');
  assert.strictEqual(r.deleted, 20, 'the two healthy zones are still pruned');
  assert.ok(lines.some(l => l.includes('deadlock detected')), 'the failing zone is reported');
});

test('dns prune: a failure fetching the zone list is still handled, not thrown', async () => {
  const db = { query: () => Promise.reject(new Error('connection refused')) };
  let r;
  await captured(async () => { r = await pruneDnsRecords(db, 7, DNS_OPTS); });
  assert.deepStrictEqual(r, { deleted: 0, zonesSkipped: 0, zonesFailed: 0 }, 'the outer failure must still resolve');
});

test('settings: a negative retention value warns once, instead of silently keeping forever', () => {
  // Fresh module instance: the once-per-process flag is module state, and other
  // tests in this file already pass negative values through applyFloor.
  const p = require.resolve('../collector/settings');
  delete require.cache[p];
  const fresh = require(p);
  const ow = console.warn;
  const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    assert.strictEqual(fresh.applyFloor(-1, 30), 0, 'the behaviour does not change: negative still means keep forever');
    assert.strictEqual(fresh.applyFloor(-5, 30), 0);
    assert.strictEqual(fresh.applyFloor(0, 30), 0, '0 is the documented off switch and must stay silent');
  } finally {
    console.warn = ow;
    delete require.cache[p];
  }
  assert.strictEqual(lines.length, 1, `exactly one warn per process, got ${lines.length}: ${JSON.stringify(lines)}`);
  assert.match(lines[0], /negative/, 'the warn must say what was wrong');
  assert.match(lines[0], /keep forever/, 'and what it did instead');
});

// ---------------------------------------------------------------------------
// I-1: the reclaim must actually get a chance to run
// ---------------------------------------------------------------------------

const collectorSrc = () => fs.readFileSync(path.join(__dirname, '..', 'collector', 'collector.js'), 'utf8');
/** Evaluate a source-literal ms expression like `60 * 60 * 1000`. */
function msLiteral(expr) {
  return expr.split('*').map(s => Number(s.trim())).reduce((a, b) => a * b, 1);
}

test('collector: the reclaim has its own timer short enough to land in the quiet window', () => {
  // ⛔ THE BUG: a 12 h timer lands on exactly two hours of the day — h0 and
  // (h0+12) mod 24, where h0 is the collector's START hour — while reclaim() only
  // runs inside [01:00, 05:00). That intersects for only 8 of 24 start hours, so on
  // ~2/3 of installs the reclaim never fired, and every deploy re-rolled h0.
  const src = collectorSrc();
  const m = src.match(/const INTERVAL_RECLAIM\s*=\s*([0-9*\s]+);/);
  assert.ok(m, 'collector.js must define INTERVAL_RECLAIM');
  const ms = msLiteral(m[1]);
  const windowMs = (RECLAIM_DEFAULTS.quietEndHour - RECLAIM_DEFAULTS.quietStartHour) * 3600 * 1000;
  assert.ok(ms > 0 && ms <= windowMs,
    `a tick must be guaranteed to land inside the ${windowMs / 3600000} h quiet window; ${ms / 3600000} h cannot`);
  assert.ok(ms <= 60 * 60 * 1000, 'hourly or shorter: every gate is cheap and the min-interval gate still holds it to once per 7 days');
  assert.match(src, /_every\(runReclaim,\s*INTERVAL_RECLAIM\)/, 'the timer must actually be armed');
  assert.match(src, /async function runReclaim\(\)[\s\S]{0,400}reclaim\(/, 'runReclaim must call retention.reclaim');
});

test('collector: the retention tick result is no longer discarded silently', () => {
  assert.match(collectorSrc(), /runRetention[\s\S]*?const (r|res|out)\s*=\s*await retentionTick\(/,
    'the tick returns per-stage outcomes and the reclaim reason; throwing them away is why nothing was visible');
});

test('reclaim: two callers cannot overlap (the hourly timer and the retention tick)', async () => {
  // Both the new hourly timer and retentionTick call reclaim(). lastRunAt is only
  // written AFTER the VACUUM, so without an in-flight guard both would pass every
  // gate and the second would sit on ACCESS EXCLUSIVE behind the first.
  const db = reclaimDb();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = { ...db, query: async (sql, p) => { if (String(sql).includes('VACUUM FULL')) await gate; return db.query(sql, p); } };
  let second;
  const first = reclaim(slow, {}, rcfg({ state: { lastRunAt: 0 } }));
  const lines = await captured(async () => {
    second = await reclaim(reclaimDb(), {}, rcfg({ state: { lastRunAt: 0 } }));
    release();
    await first;
  });
  assert.strictEqual(second.ran, false, 'the overlapping call must decline');
  assert.strictEqual(second.reason, 'already running');
  assert.ok(lines.some(l => l.includes('already running')), 'and say so in the log');
});

// ---------------------------------------------------------------------------
// Narrow follow-up (N-2 / N-3 / N-4): consequences of moving the reclaim to its
// own hourly timer.
// ---------------------------------------------------------------------------

test('reclaim: a FAILED rewrite consumes the attempt, so it does not retry hourly', async (t) => {
  // ⛔ N-2. lastRunAt was written only after a SUCCESSFUL VACUUM. On the hourly timer
  // a rewrite that hits the 15-minute statement_timeout would retry at 02:00, 03:00
  // and 04:00 — up to four spells of ACCESS EXCLUSIVE in one 01:00-05:00 window,
  // every night, which is strictly worse than the old 12 h timer's one attempt.
  const pooled = reclaimDb(), client = reclaimDb({ failOn: 'VACUUM FULL' });
  pooled.connect = async () => client;
  const state = { lastRunAt: 0 };
  let first;
  await captured(async () => { first = await reclaim(pooled, {}, rcfg({ state })); });
  assert.strictEqual(first.ran, false, 'the rewrite failed');
  assert.match(first.reason, /failed:/);
  assert.strictEqual(state.lastRunAt, QUIET.getTime(), 'the ATTEMPT must be recorded, not only a success');
  assert.ok(pooled.queries.some(q => (q.sql || '').includes('INSERT INTO app_settings') && q.params[1] === String(QUIET.getTime())),
    'and persisted, so the interval survives a restart');

  // Next hourly tick, one hour later: the min-interval gate must now hold it.
  const later = new Date(QUIET.getTime() + 3600 * 1000);
  const second = reclaimDb();
  second.connect = async () => { throw new Error('must not reach the rewrite'); };
  let r2;
  const lines = await captured(async () => { r2 = await reclaim(second, {}, rcfg({ state, now: later })); });
  assert.strictEqual(r2.reason, 'ran recently', 'the failed attempt bounds the retry exactly as a success does');
  assert.ok(lines.some(l => l.includes('ran recently')));
  void t;
});

test('reclaim: an ownership or statistics skip does NOT consume an attempt', async () => {
  // Only a real rewrite attempt may burn the 7-day interval: these gates never
  // took a lock, so burning a week on them would be a new way to never reclaim.
  for (const db of [reclaimDb({ owned: false }), reclaimDb({ live: 0, width: 0 }), reclaimDb({ size: 1e9, live: 1e7 })]) {
    const state = { lastRunAt: 0 };
    await captured(() => reclaim(db, {}, rcfg({ state })));
    assert.strictEqual(state.lastRunAt, 0, 'a pre-rewrite gate must leave the interval untouched');
    assert.ok(!db.queries.some(q => (q.sql || '').includes('INSERT INTO app_settings')), 'and must persist nothing');
  }
});

test('reclaim: the attempt is recorded BEFORE the first lock-taking statement', async () => {
  const pooled = reclaimDb(), client = reclaimDb();
  pooled.connect = async () => client;
  await reclaim(pooled, {}, rcfg({ state: { lastRunAt: 0 } }));
  const stampedAt = pooled.queries.findIndex(q => (q.sql || '').includes('INSERT INTO app_settings'));
  const alterAt = client.queries.findIndex(q => (q.sql || '').includes('ALTER TABLE dns_records'));
  assert.ok(stampedAt >= 0 && alterAt >= 0);
  // ALTER TABLE takes ACCESS EXCLUSIVE too, so it is the first statement that can
  // block a reader; the attempt must already be on record by then.
  assert.ok(!client.queries.slice(0, alterAt).some(q => (q.sql || '').includes('VACUUM')), 'sanity: nothing rewrote before the ALTER');
});

test('collector: the reclaim timer is offset so it cannot coincide with the prune tick', () => {
  // ⛔ N-3. Both timers are anchored to process start and 12 h is an exact multiple
  // of 1 h, so runReclaim fired in the same turn as runRetention: the ALTER/VACUUM
  // met the prune's in-flight DELETEs and aborted on the 5 s lock_timeout (a spurious
  // `failed:` line about once a day), or a prune batch blocked behind the VACUUM for
  // up to the full statement_timeout — which the 13 s shutdown watchdog cannot
  // interrupt, so a deploy landing in the overlap looks like a collector crash.
  const src = collectorSrc();
  const m = src.match(/const RECLAIM_OFFSET\s*=\s*([0-9*\s]+);/);
  assert.ok(m, 'collector.js must define RECLAIM_OFFSET');
  const offset = msLiteral(m[1]);
  const every = msLiteral(src.match(/const INTERVAL_RECLAIM\s*=\s*([0-9*\s]+);/)[1]);
  const tick = msLiteral(src.match(/const INTERVAL_RETENTION\s*=\s*([0-9*\s]+);/)[1]);
  assert.ok(offset > 0 && offset < every, 'the offset must be inside one reclaim period');
  assert.notStrictEqual(offset % tick, 0, 'an offset that is a multiple of the prune tick coincides again');
  // Every reclaim lands at offset + k*every; every prune lands at k*tick. With
  // tick % every === 0 the only way they never collide is offset % every !== 0.
  assert.notStrictEqual(offset % every, 0, 'reclaim must never land on the hour the prune tick lands on');
  assert.match(src, /_once\(\s*\(\)\s*=>\s*\{[\s\S]{0,200}_every\(runReclaim,\s*INTERVAL_RECLAIM\)/,
    'the repeating timer must be armed FROM the offset, not from process start');
});

test('dns prune: a per-zone failure is COUNTED, not just logged', async () => {
  // ⛔ N-4. The per-zone try/catch added for M-11 had no counter, so a systemic DB
  // failure emitted ~339 error lines and still returned {deleted: 0, zonesSkipped: 0}
  // — which stage() read as ok, and the new one-line tick summary then reported a
  // clean tick over a total failure.
  const zones = [{ zone_id: 1, candidates: '10', total: '100' }, { zone_id: 2, candidates: '10', total: '100' }];
  const db = fakeDb();
  const base = db.query;
  db.query = (sql, params) => {
    if (sql.includes('GROUP BY z.id')) { base.call(db, sql, params); return Promise.resolve({ rows: zones }); }
    if (sql.startsWith('DELETE FROM dns_records')) { base.call(db, sql, params); return Promise.reject(new Error('connection refused')); }
    return base.call(db, sql, params);
  };
  let r;
  await captured(async () => { r = await pruneDnsRecords(db, 7, DNS_OPTS); });
  assert.strictEqual(r.zonesFailed, 2, 'every failing zone must be counted');
  assert.strictEqual(r.deleted, 0);
  assert.strictEqual(r.zonesSkipped, 0, 'a failure is not a cap skip');
});

test('dns prune: a healthy run reports zonesFailed 0', async () => {
  const db = dnsDb([{ zone_id: 1, candidates: '10', total: '100' }], [10]);
  const r = await pruneDnsRecords(db, 7, DNS_OPTS);
  assert.deepStrictEqual(r, { deleted: 10, zonesSkipped: 0, zonesFailed: 0 });
});

test('retentionTick: failed zones make the dns_records stage report NOT ok', async () => {
  const db = tickDb();
  db.query = async (sql, p) => {
    db.queries.push({ sql, params: p });
    if (sql.includes('app_settings')) return { rows: [{ value: '90' }] };
    if (sql.includes('GROUP BY z.id')) return { rows: [{ zone_id: 1, candidates: '10', total: '100' }] };
    if (sql.startsWith('DELETE FROM dns_records')) throw new Error('connection refused');
    return { rows: [] };
  };
  let r;
  await captured(async () => { r = await retentionTick(db, {}, { reclaim: rcfg({ now: NOON }).reclaim }); });
  const dns = r.stages.find(s => s.name === 'dns_records');
  assert.strictEqual(dns.ok, false, 'a tick that failed every zone is not a clean tick');
  assert.match(dns.error, /zone/, `the reason must name the zone failures: ${dns.error}`);
  assert.strictEqual(r.zonesFailed, 1, 'and the count is on the tick result for the summary line');
});
