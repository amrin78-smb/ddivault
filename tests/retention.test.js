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
const { POLICIES, dnsPruneSql, pruneByAge } = require('../collector/retention');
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
