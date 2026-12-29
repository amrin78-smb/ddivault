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
 * A record is dead when it is older than its OWN ZONE's newest record by more
 * than the grace period, in a zone that was collected in the last 24 hours.
 * Deliberately NOT an absolute-age rule: on the BIND/PowerDNS path a zone whose
 * SOA serial is unchanged is never re-read, so its records legitimately keep an
 * old last_seen. The high-water mark (MAX(last_seen) per zone_id) freezes with
 * the zone, so a collection outage of any length deletes nothing.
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
  JOIN (
    SELECT zone_id, MAX(last_seen) AS high_water
    FROM dns_records
    GROUP BY zone_id
  ) hw ON hw.zone_id = r.zone_id
  WHERE z.zone_type = 'Primary'
    AND z.is_reverse = FALSE
    AND z.is_auto_created = FALSE
    AND r.last_seen < hw.high_water - make_interval(days => $1)
    AND hw.high_water > NOW() - make_interval(hours => 24)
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
