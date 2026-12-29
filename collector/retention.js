'use strict';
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

/**
 * Seam for the retention tick. Task 6 composes the three prune functions here;
 * until then it does nothing and reports nothing deleted.
 */
async function retentionTick(db, ctx, opts) { // eslint-disable-line no-unused-vars
  return { deleted: 0 };
}

module.exports = { POLICIES, dnsPruneSql, retentionTick };
