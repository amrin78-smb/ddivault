'use strict';
const { applyFloor, getSettingInt } = require('./settings');
/**
 * Data retention: the policy table, the SQL predicate that decides which
 * dns_records rows are dead, the prune functions, the disk-space reclaim, and
 * `retentionTick` which composes all of them. Everything lives in this file.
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
 * The ONE definition of which dns_records rows are dead (aliases z = dns_zones,
 * r = dns_records; $1 = grace days). Both the DELETE and the per-zone count that
 * the cap judges interpolate this, so the cap always measures the row set that is
 * actually deleted.
 */
function dnsEligibilityClauses() {
  return `z.zone_type = 'Primary'
    AND z.is_reverse = FALSE
    AND z.is_auto_created = FALSE
    AND z.records_collected_at > NOW() - make_interval(hours => 24)
    AND r.last_seen < z.records_collected_at - make_interval(days => $1)`;
}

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
function dnsPruneSql(zoneScoped = false) {
  // zoneScoped adds `AND z.id = $3` so the caller can delete one zone at a time
  // (the per-zone cap decides zone by zone). The default form is unchanged.
  const zoneClause = zoneScoped ? '\n    AND z.id = $3' : '';
  return `DELETE FROM dns_records
WHERE id IN (
  SELECT r.id
  FROM dns_records r
  JOIN dns_zones z ON z.id = r.zone_id
  WHERE ${dnsEligibilityClauses()}${zoneClause}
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
 * Per-zone candidate and total counts for every eligible, recently collected zone.
 * Same eligibility and age predicate as dnsPruneSql(). Param: $1 = grace days.
 */
const DNS_ZONE_COUNTS_SQL = `SELECT z.id AS zone_id,
  COUNT(*) AS candidates,
  (SELECT COUNT(*) FROM dns_records t WHERE t.zone_id = z.id) AS total
FROM dns_zones z
JOIN dns_records r ON r.zone_id = z.id
WHERE ${dnsEligibilityClauses()}
GROUP BY z.id
ORDER BY z.id`;

/**
 * Prune dead dns_records rows, zone by zone, with a safety cap.
 *
 * A zone where candidates / total exceeds `maxZoneFraction` is SKIPPED and logged
 * (never thrown, never aborts the run): a delete that looks nothing like the
 * prediction is a wrong assumption, and a log line is a better outcome than an
 * outage. Default 0.98 - the large production zones are ~95% orphan, so a cap at
 * or below that would refuse every zone.
 *
 * 0 (or negative) grace = keep forever: no query at all. Rejects on a bad
 * batchSize/maxPerTick/maxZoneFraction before any SQL (LIMIT NULL = no limit).
 * Otherwise a DB failure is logged and ends the run.
 *
 * @returns {Promise<{deleted:number, zonesSkipped:number}>}
 */
async function pruneDnsRecords(db, graceDays, opts) {
  const { batchSize, maxPerTick, isShuttingDown } = opts;
  const maxZoneFraction = opts.maxZoneFraction === undefined ? 0.98 : opts.maxZoneFraction;
  if (!Number.isFinite(batchSize) || !(batchSize > 0)) {
    throw new Error(`pruneDnsRecords: batchSize must be a positive finite number (got ${batchSize}); LIMIT NULL deletes with no limit`);
  }
  if (!Number.isFinite(maxPerTick) || !(maxPerTick > 0)) {
    throw new Error(`pruneDnsRecords: maxPerTick must be a positive finite number (got ${maxPerTick})`);
  }
  if (!Number.isFinite(maxZoneFraction) || !(maxZoneFraction > 0)) {
    throw new Error(`pruneDnsRecords: maxZoneFraction must be a positive finite number (got ${maxZoneFraction})`);
  }
  // zonesFailed is NOT cosmetic: per-zone isolation means a systemic DB failure logs
  // one line per zone (~339 on production) and still returns deleted 0, which the
  // tick's stage() would otherwise read as a clean run. See retentionTick.
  const result = { deleted: 0, zonesSkipped: 0, zonesFailed: 0 };
  if (!(graceDays > 0)) return result; // 0 / negative / NaN = keep forever
  const sql = dnsPruneSql(true);
  try {
    const zones = await db.query(DNS_ZONE_COUNTS_SQL, [graceDays]);
    for (const z of zones.rows) {
      if (isShuttingDown()) break;
      if (result.deleted >= maxPerTick) break;
      const candidates = Number(z.candidates);
      const total = Number(z.total);
      if (!(candidates > 0)) continue;
      if (candidates / total > maxZoneFraction) {
        result.zonesSkipped++;
        log(`[Retention] skipped dns zone ${z.zone_id}: ${candidates} of ${total} records would be deleted, above the ${maxZoneFraction} cap`);
        continue;
      }
      // ⛔ Isolated PER ZONE, as pruneByAge is per table: a deadlock or a lock timeout
      // on one zone used to abandon every zone after it for the whole tick, and with
      // only two ticks a day that is most of a day's pruning lost to one bad zone.
      // collector/dns/sync.js makes the same point: one bad zone must not cost the
      // other 338. The outer catch stays for the zone-list query itself.
      try {
        for (;;) {
          if (isShuttingDown()) break;
          if (result.deleted >= maxPerTick) break;
          const r = await db.query(sql, [graceDays, batchSize, z.zone_id]);
          const n = r.rowCount || 0;
          result.deleted += n;
          if (n === 0 || n < batchSize) break;
        }
      } catch (e) {
        result.zonesFailed++;
        console.error(`[Retention] error on dns zone ${z.zone_id}:`, e.message);
      }
    }
  } catch (e) {
    console.error('[Retention] error:', e.message);
  }
  if (result.deleted > 0) log(`[Retention] purged ${result.deleted} dead record(s) from dns_records`);
  return result;
}

/**
 * Reclaim defaults. Overridable per call through opts.reclaim — which is how the
 * tests inject a clock and state. These are NOT settings: there is no Settings
 * surface for them and none is planned (deferred by ruling), so this is the only
 * place they are defined.
 */
const RECLAIM_DEFAULTS = {
  quietStartHour: 1,        // server-local hour the quiet window opens (inclusive)
  quietEndHour: 5,          // ... and closes (exclusive); start > end wraps midnight
  minIntervalMs: 7 * 24 * 3600 * 1000, // never more than once a week
  bloatThreshold: 0.5,      // fraction of the file that is estimated dead space
  minBytes: 64 * 1024 * 1024, // ignore tables too small for a rewrite to matter
  fillfactor: 90,           // headroom so ~99.8% HOT updates survive the repack
  lockTimeoutMs: 5000,      // VACUUM FULL aborts after this rather than queueing
  // ⛔ lock_timeout bounds only the WAIT for ACCESS EXCLUSIVE. Once the lock is
  // granted, nothing bounds how long every reader of dns_records is blocked, and
  // "an unattended operation that can block readers indefinitely" is a named
  // anti-goal. statement_timeout is the other half and must be set together with it.
  // 15 min: production dns_records is ~1 GB and a VACUUM FULL rewrite of that is
  // minutes, so this is generous headroom for slow storage yet still a hard ceiling
  // on how long the table can be unreadable.
  statementTimeoutMs: 15 * 60 * 1000,
};

/** Module-level run record, so the min-interval holds across ticks. Tests pass opts.reclaim.state. */
const reclaimState = { lastRunAt: 0 };

/**
 * In-flight guard, module level so it covers EVERY caller — today the collector's
 * hourly reclaim timer and retentionTick's reclaim stage, both of which can be due
 * in the same quiet window. state.lastRunAt is written only AFTER the VACUUM, so
 * without this both would pass every gate and the second would sit on
 * ACCESS EXCLUSIVE behind the first. It is set before the first gate that awaits.
 */
let _reclaimInFlight = false;

const RECLAIM_OWNER_SQL = `SELECT (c.relowner = r.oid OR r.rolsuper) AS owned
FROM pg_class c, pg_roles r
WHERE c.oid = 'dns_records'::regclass AND r.rolname = current_user`;

// Estimated dead fraction: file size against live rows x (summed column widths + ~28 bytes
// of tuple/item overhead). An estimate, deliberately: pgstattuple is not guaranteed installed.
// pg_stats is matched on the schema that actually holds dns_records, not current_schema().
// Absent statistics come back as 0 and are treated as "cannot determine", never as bloat.
const RECLAIM_BLOAT_SQL = `SELECT pg_relation_size('dns_records'::regclass) AS size_bytes,
  COALESCE((SELECT n_live_tup FROM pg_stat_user_tables WHERE relid = 'dns_records'::regclass), 0) AS live,
  COALESCE((SELECT SUM(avg_width) FROM pg_stats
            WHERE tablename = 'dns_records'
              AND schemaname = (SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                WHERE c.oid = 'dns_records'::regclass)), 0) AS width`;

/** app_settings key holding the epoch-ms of the last successful reclaim; survives restarts. */
const RECLAIM_LAST_RUN_KEY = 'retention_reclaim_last_run';

/**
 * Read the persisted last-run time. app_settings is freeform text, so the value is
 * validated: only a plain non-negative integer that is not in the future counts;
 * anything else reads as 0 (no record). Throws on a DB error (caller fails closed).
 */
async function readLastRun(db, nowMs) {
  const r = await db.query(`SELECT value FROM app_settings WHERE key = $1 LIMIT 1`, [RECLAIM_LAST_RUN_KEY]);
  const v = r.rows[0] && r.rows[0].value;
  if (typeof v !== 'string' || !/^\d{1,15}$/.test(v)) return 0;
  const n = Number(v);
  return Number.isFinite(n) && n <= nowMs ? n : 0;
}

function inQuietWindow(now, start, end) {
  const h = now.getHours();
  return start <= end ? (h >= start && h < end) : (h >= start || h < end);
}

/**
 * Record a rewrite ATTEMPT against the min-interval gate.
 *
 * ⛔ Deliberately the ATTEMPT, not the success. Once the reclaim moved to its own
 * hourly timer, stamping only on success meant a rewrite that hit statement_timeout
 * retried at the next hour, and the next — up to four spells of ACCESS EXCLUSIVE on
 * dns_records inside one 01:00-05:00 window, every night, where the old 12 h timer
 * allowed at most one. An install where the rewrite CANNOT complete was then strictly
 * worse off than before the timer was fixed. The 7-day interval must bound retries
 * exactly as it bounds successes, so this is called before the first lock-taking
 * statement and whatever the outcome.
 *
 * Only a REAL rewrite attempt reaches here: the ownership, statistics and bloat gates
 * all return earlier and so never consume a week.
 */
async function recordReclaimAttempt(db, state, nowMs) {
  state.lastRunAt = nowMs;
  try {
    await db.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [RECLAIM_LAST_RUN_KEY, String(nowMs)]);
  } catch (e) {
    // In-memory state still holds the interval for this process; a restart would
    // forget it, which is the pre-existing (and safe-for-correctness) behaviour.
    console.error('[Retention] error: could not persist reclaim time:', e.message);
  }
}

/**
 * Rewrite dns_records to recover the space the prune freed. dns_records ONLY (D8).
 * Gates, in order, each returning {ran:false, reason} rather than throwing:
 * quiet window, min interval, in-flight, ownership, bloat. Then lock_timeout,
 * statement_timeout, the attempt stamp, fillfactor and VACUUM FULL, on ONE pooled
 * connection (a session SET does not follow a pool).
 * Any failure is logged and returned as a reason; it never rejects.
 *
 * @returns {Promise<{ran:boolean, reason:string|null}>}
 */
async function reclaim(db, ctx, opts = {}) {
  const o = { ...RECLAIM_DEFAULTS, ...(opts.reclaim || {}) };
  const state = o.state || reclaimState;
  const now = o.now || new Date();
  // Fail CLOSED on any option that is not a finite number: NaN makes every `<` false,
  // which would open the gates it is meant to close. Refused before any query.
  // ⛔ EVERY gate returns through skip(), which LOGS. Three of them used to return
  // silently, and because the 12 h tick lands on only two hours of the day, the
  // quiet-window gate declined the whole feature on ~2/3 of installs with nothing in
  // the log to say why the space never came back. The volume is bounded: the hourly
  // reclaim timer makes this at most ~24 lines a day.
  const skip = (reason) => { log(`[Retention] reclaim skipped: ${reason}`); return { ran: false, reason }; };
  const numeric = ['quietStartHour', 'quietEndHour', 'minIntervalMs', 'bloatThreshold', 'minBytes', 'fillfactor', 'lockTimeoutMs', 'statementTimeoutMs'];
  for (const k of numeric) {
    if (typeof o[k] !== 'number' || !Number.isFinite(o[k])) {
      return skip(`invalid option: ${k}`);
    }
  }
  if (o.now !== undefined && (!(o.now instanceof Date) || Number.isNaN(o.now.getTime()))) return skip('invalid option: now');
  if (_reclaimInFlight) return skip('already running');
  let client = null;
  _reclaimInFlight = true;
  try {
    if (opts.isShuttingDown && opts.isShuttingDown()) return skip('shutting down');
    if (!inQuietWindow(now, o.quietStartHour, o.quietEndHour)) return skip('outside quiet window');
    if (now.getTime() - state.lastRunAt < o.minIntervalMs) return skip('ran recently');
    // Memory is reset by every restart/deploy; the persisted value is what holds the interval.
    const persisted = await readLastRun(db, now.getTime());
    if (now.getTime() - persisted < o.minIntervalMs) return skip('ran recently');

    const own = await db.query(RECLAIM_OWNER_SQL);
    if (!own.rows[0] || own.rows[0].owned !== true) {
      return skip('dns_records is not owned by the collector role (installer skips the ownership step when no database password is found)');
    }
    const b = await db.query(RECLAIM_BLOAT_SQL);
    const row = b.rows[0] || {};
    const size = Number(row.size_bytes) || 0;
    const live = Number(row.live) || 0, width = Number(row.width) || 0;
    if (!(live > 0) || !(width > 0)) {
      return skip('table statistics unavailable (reset or not yet analyzed); cannot determine bloat');
    }
    const est = live * (width + 28);
    const bloat = size > 0 ? 1 - est / size : 0;
    if (size < o.minBytes || !(bloat >= o.bloatThreshold)) {
      return skip('bloat threshold not met');
    }

    client = typeof db.connect === 'function' ? await db.connect() : db;
    // Both halves, on the one checked-out connection (a session SET does not follow
    // a pool): lock_timeout bounds the WAIT for the lock, statement_timeout bounds
    // how long readers stay blocked once it is held. Set before the VACUUM or
    // neither bounds anything; both RESET in the finally below.
    await client.query(`SELECT set_config('lock_timeout', $1, false)`, [`${o.lockTimeoutMs}ms`]);
    await client.query(`SELECT set_config('statement_timeout', $1, false)`, [`${o.statementTimeoutMs}ms`]);
    // ⛔ Stamped HERE, before the first statement that can take ACCESS EXCLUSIVE
    // (ALTER TABLE does, not just the VACUUM), and NOT in the success path below: a
    // rewrite that times out must consume its attempt or the hourly timer retries it
    // every hour until the quiet window closes. See recordReclaimAttempt.
    await recordReclaimAttempt(db, state, now.getTime());
    await client.query(`ALTER TABLE dns_records SET (fillfactor = ${Number(o.fillfactor) | 0})`);
    await client.query('VACUUM FULL dns_records');
    log(`[Retention] reclaimed dns_records (estimated ${(bloat * 100).toFixed(0)}% dead, ${size} bytes before)`);
    return { ran: true, reason: null };
  } catch (e) {
    console.error('[Retention] error:', e.message);
    return { ran: false, reason: `failed: ${e.message}` };
  } finally {
    if (client) {
      try { await client.query('RESET lock_timeout'); } catch (_) { /* session may be dead */ }
      try { await client.query('RESET statement_timeout'); } catch (_) { /* session may be dead */ }
      if (client !== db && typeof client.release === 'function') client.release();
    }
    _reclaimInFlight = false;
  }
}

/**
 * Production-scale defaults. batchSize 5000: one batch is a single indexed DELETE of
 * a few thousand rows, sub-second to a few seconds even with the secondary indexes,
 * so it lands well inside the 13 s shutdown watchdog (the only wall-clock guard;
 * there is no timer). maxPerTick 500000 per table: the ~968k dhcp_events backlog
 * clears in two 12 h ticks, the 278k dns orphans in one. maxZoneFraction 0.98 as in
 * pruneDnsRecords. DNS grace 7 days (3+ hourly syncs, D2/D3).
 */
const TICK_DEFAULTS = { batchSize: 5000, maxPerTick: 500000, maxZoneFraction: 0.98 };
const DNS_GRACE_DAYS = 7;

/**
 * The retention tick: three time-based prunes, the dns_records prune, then the reclaim.
 * Each stage is isolated, because the prune functions REJECT on a bad batchSize /
 * maxPerTick / maxZoneFraction: one rejection must not skip the remaining stages.
 * Never rejects. isShuttingDown is threaded to every stage and checked between them.
 *
 * @returns {Promise<{deleted:number, zonesFailed:number, stages:Array<{name:string,ok:boolean,error?:string}>, reclaim:object|null}>}
 */
async function retentionTick(db, ctx, opts = {}) {
  const o = { ...TICK_DEFAULTS, ...opts };
  const isShuttingDown = typeof o.isShuttingDown === 'function' ? o.isShuttingDown : () => false;
  const popts = { batchSize: o.batchSize, maxPerTick: o.maxPerTick, maxZoneFraction: o.maxZoneFraction, isShuttingDown };
  const out = { deleted: 0, zonesFailed: 0, stages: [], reclaim: null };
  const stage = async (name, fn) => {
    if (isShuttingDown()) { out.stages.push({ name, ok: false, error: 'shutting down' }); return null; }
    try {
      const r = await fn();
      // ⛔ A stage that RESOLVES is not necessarily a stage that WORKED. pruneDnsRecords
      // isolates per zone, so a total DB failure resolves with deleted 0 and a non-zero
      // zonesFailed; reporting that as ok made the tick summary claim a clean run over
      // ~339 failed zones. Any stage reporting zonesFailed is judged on it.
      const failedZones = r && Number(r.zonesFailed) > 0 ? Number(r.zonesFailed) : 0;
      if (failedZones > 0) out.stages.push({ name, ok: false, error: `${failedZones} zone(s) failed` });
      else out.stages.push({ name, ok: true });
      return r;
    } catch (e) {
      console.error('[Retention] error:', e.message);
      out.stages.push({ name, ok: false, error: e.message });
      return null;
    }
  };
  try {
    const days = await getSettingInt(db, 'retention_days', 90);
    for (const p of POLICIES) {
      const r = await stage(p.table, () => pruneByAge(db, p, days, popts));
      if (r) out.deleted += r.deleted;
    }
    const grace = days > 0 ? DNS_GRACE_DAYS : 0; // D9: 0 keeps everything, DNS included
    const d = await stage('dns_records', () => pruneDnsRecords(db, grace, popts));
    if (d) { out.deleted += d.deleted; out.zonesFailed += d.zonesFailed || 0; }
    out.reclaim = await stage('reclaim', () => reclaim(db, ctx, { ...popts, reclaim: o.reclaim }));
  } catch (e) {
    console.error('[Retention] error:', e.message);
  }
  return out;
}

module.exports = { POLICIES, RECLAIM_DEFAULTS, dnsEligibilityClauses, dnsPruneSql, pruneByAge, pruneDnsRecords, reclaim, retentionTick };
