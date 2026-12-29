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
