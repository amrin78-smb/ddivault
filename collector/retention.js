'use strict';
const { applyFloor } = require('./settings');
/**
 * Data retention: the policy table and the SQL predicate that decides which
 * dns_records rows are dead. The prune functions and the tick that composes
 * them are added by later tasks.
 */

/**
 * Time-based policies. `column` is the row's own timestamp; `floor` is the
 * minimum days applied where the value is used (0 = keep forever bypasses it).
 */
const POLICIES = [
  { table: 'dhcp_events',        column: 'event_time',  floor: 30 },
  { table: 'dhcp_scope_history', column: 'recorded_at', floor: 90 },
  { table: 'lease_history',      column: 'event_time',  floor: 30 },
];

/**
 * DELETE for dead dns_records rows. Params: $1 = grace days, $2 = row limit.
 *
 * A record is dead when it is older than the zone's last SUCCESSFUL full record
 * collection (dns_zones.records_collected_at) by more than the grace period, and
 * that collection happened in the last 24 hours. The stamp is written only by the
 * collection path, so no single-row write (e.g. the UI "create record" upsert,
 * which sets last_seen = NOW()) can advance it. Deliberately NOT derived from
 * MAX(last_seen), and NOT an absolute-age rule: on the BIND/PowerDNS path a zone
 * whose SOA serial is unchanged is never re-read, so its records legitimately
 * keep an old last_seen. A NULL stamp makes both comparisons NULL, so a zone never
 * yet stamped matches nothing.
 *
 * Keys on zone_id, never zone_name: one zone name exists as several dns_zones
 * rows, one per server. Only forward, non-auto-created Primary zones qualify.
 */
function dnsPruneSql() {
  return `DELETE FROM dns_records
WHERE id IN (
  SELECT r.id
  FROM dns_records r
  JOIN dns_zones z ON z.id = r.zone_id
  WHERE z.zone_type = 'Primary'
    AND z.is_reverse = FALSE
    AND z.is_auto_created = FALSE
    AND z.records_collected_at > NOW() - make_interval(hours => 24)
    AND r.last_seen < z.records_collected_at - make_interval(days => $1)
  ORDER BY r.id
  LIMIT $2
)`;
}

function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

/**
 * Delete rows older than `days` from one time-based table, in bounded batches.
 *
 * Interruptible by design: the collector's shutdown clears its timers (which does
 * not stop a tick already awaiting a query) then ends the pool, and a 13 s
 * watchdog exits regardless. A delete loop is not idempotent-by-construction like
 * the other writes, so `isShuttingDown()` is checked BEFORE every batch and the
 * loop breaks cleanly; each batch is a short autocommit statement.
 *
 * 0 days = keep forever: no query at all. The policy floor is applied first.
 * Throws only on invalid batchSize/maxPerTick (programmer error). Otherwise never throws: a failure (including a missing table) is logged and ends only
 * this table's work.
 *
 * @param {{table:string,column:string,floor:number}} policy
 * @param {{batchSize:number,maxPerTick:number,isShuttingDown:()=>boolean}} opts
 * @returns {Promise<{deleted:number,batches:number,stopped:boolean}>}
 */
async function pruneByAge(db, policy, days, opts) {
  const { batchSize, maxPerTick, isShuttingDown } = opts;
  // Fail loudly BEFORE any SQL: an undefined batchSize binds as NULL and
  // `LIMIT NULL` means NO LIMIT (the whole backlog in one statement), while 0
  // would spin on no-op `LIMIT 0` deletes. A bad maxPerTick drops the tick ceiling.
  if (!Number.isFinite(batchSize) || !(batchSize > 0)) {
    throw new Error(`pruneByAge: batchSize must be a positive finite number (got ${batchSize}); undefined would bind NULL and LIMIT NULL deletes with no limit`);
  }
  if (!Number.isFinite(maxPerTick) || !(maxPerTick > 0)) {
    throw new Error(`pruneByAge: maxPerTick must be a positive finite number (got ${maxPerTick}); without it the per-tick ceiling is lost`);
  }
  const effective = applyFloor(days, policy.floor);
  const result = { deleted: 0, batches: 0, stopped: false };
  if (effective === 0) return result;

  // table/column come from the fixed POLICIES list, never from input.
  const sql = `DELETE FROM ${policy.table}
WHERE id IN (
  SELECT id FROM ${policy.table}
  WHERE ${policy.column} < NOW() - make_interval(days => $1)
  ORDER BY id
  LIMIT $2
)`;
  try {
    for (;;) {
      if (isShuttingDown()) { result.stopped = true; break; }
      if (result.deleted >= maxPerTick) { result.stopped = true; break; }
      const r = await db.query(sql, [effective, batchSize]);
      const n = r.rowCount || 0;
      result.batches++;
      result.deleted += n;
      if (n === 0 || n < batchSize) break; // n === 0 terminates independently of batchSize
    }
  } catch (e) {
    console.error('[Retention] error:', e.message);
  }
  if (result.deleted > 0) {
    log(`[Retention] purged ${result.deleted} row(s) from ${policy.table} older than ${effective}d`);
  }
  return result;
}

/**
 * Seam for the retention tick. Task 6 composes the three prune functions here;
 * until then it does nothing and reports nothing deleted.
 */
async function retentionTick(db, ctx, opts) { // eslint-disable-line no-unused-vars
  return { deleted: 0 };
}

module.exports = { POLICIES, dnsPruneSql, pruneByAge, retentionTick };
