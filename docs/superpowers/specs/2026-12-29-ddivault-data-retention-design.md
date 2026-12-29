# DDIVault data retention — design

**Date:** 2026-12-29 · **Status:** awaiting approval · **Size:** project

---

## 1. Intent and why

DDIVault ships a Settings field, *"Retention Period (days)"*, default `90`, whose help text reads:

> "DHCP events and scan history older than this are cleaned up automatically."

**Nothing cleans anything up.** There is no time-based `DELETE` anywhere in `api/` or `collector/`,
and none of the 14 collector timers (`collector/collector.js:519-533`) is a cleanup job. The setting
is read only by the frontend (`frontend/src/components/ReportsTab.tsx:130-142`), which uses it to
clamp report date presets — so it shapes the UI while the data it claims to bound grows without limit.

Measured on a production install, 2026-12-29:

| table | rows | size | past the 90-day window |
|---|---:|---:|---:|
| `dhcp_events` | 2,368,104 | 879 MB | 968,450 (41%) |
| `dns_records` | 298,922 | 333 MB | 125,515 (42%) |
| `dhcp_scope_history` | — | 270 MB | not yet measured |
| `lease_history` | — | 141 MB | not yet measured |

Total database 1,773 MB. The four tables above are ~1.6 GB of it.

`dns_records` is a different shape of problem from the other three and is the reason this is a
design rather than a one-line cron. Its unique key is
`(zone_id, hostname, record_type, record_data)`, so **every DHCP client that re-registers dynamic
DNS under a new address mints a new row and orphans the old one permanently.** 298,922 rows cover
only 24,582 distinct `(zone, hostname, type)` triples — 12.2 rows per name — and 92.5% of the
orphans are `A` records. The live set is ~19,500.

Three consequences that are live defects today, not merely bloat:

1. **Orphans cannot be deleted through the product.** `DELETE /api/dns/records` removes the row only
   after the WinRM delete succeeds (`api/server.js:4214-4222`), and that helper runs with
   `-ErrorAction Stop`. For a record the DNS server no longer has, it throws → HTTP 500 → the row
   survives forever. `api/v1.js:265-267` returns 502 identically. Retention is the only mechanism
   that can remove them.
2. **Zone-file export emits deleted records.** `DNSTab.tsx:1168-1195` writes a BIND zone file headed
   *"Exported from DDIVault — N records"* from the orphan-inflated set, so an export today carries
   roughly 15x the records that exist.
3. **The Record Type Distribution card is badly distorted.** Fed by `api/server.js:2181`; with 92.5%
   of orphans being `A`, every bar and percentage share is wrong and the total reads 298,922.

---

## 2. Goals, non-goals, anti-goals

### Goals
- Make the existing `retention_days` setting true for the data its help text names.
- Make `dns_records` mean what its name says: the records currently in the monitored zones.
- Remove the orphan rows that no operator path can reach.
- Return the recovered space to the operating system.
- Leave the product's real staleness feature intact and make the reports point at it.

### Non-goals
- Changing how records are collected, or the collection cadence.
- Adding a user-facing retention control per table. One existing setting governs the
  time-based tables; `dns_records` is a correctness parameter, not a preference (decision D3).
- Touching `dns_stale_records`, the genuine Windows-aging staleness feed.
- Partitioning, TimescaleDB, or `pg_repack`. None is installed and only `plpgsql` and `uuid-ossp`
  are present on the server.

### Anti-goals — what makes this a failure even if it technically works
- **Deleting a single live DNS record.** This is the overriding constraint. A retention job that
  frees a gigabyte and removes one record that still exists in DNS is a failure.
- A retention job whose own failure is silent, or that can kill the collector.
- Shipping a number in a report that we know to be wrong.
- Any unattended operation that can block readers on a production database indefinitely.

---

## 3. Constraints

Each of these is measured or read from the code, not assumed.

- **C1 — `last_seen` is not a liveness signal on the protocol path.** `collector/dns/sync.js:119-121`
  skips the zone transfer entirely when the SOA serial is unchanged and the zone already holds
  records. A stable BIND/PowerDNS zone's live records therefore **never** have `last_seen`
  refreshed. Any `last_seen < now() - interval` rule is guaranteed to delete live records there.
  Production looks safe only because the Windows path re-reads every eligible zone hourly — a
  property of one estate, not of the code.
- **C2 — "a zone that cannot be read is omitted, not emptied" is a tested invariant.** Enforced by
  `tests/dnsSync.test.js:167-180` and `:359-361`. Any "delete what was not just seen" rule violates
  those tests unless *successful* is scoped per zone.
- **C3 — No column proves a zone's records were enumerated.** All sixteen candidate signals
  (`ddi_servers.dns_polled_at`, `dns_zones.last_updated`, `soa_checked_at`, `record_count`,
  `dns_zone_sync.*`, `server_health_history.*`, `ddi_agents.last_seen_at`, …) are written on the
  zone/SOA/health path and read `ok` even when zero records were written. `dns_zones.last_updated`
  is fresh for all 339 zones while only 134 hold any records. `record_count` has two producers —
  the record path (`writers.js:506`) and `dnsMonitor.js:330`, which counts without writing — and
  they already disagree in production.
- **C4 — Do not index `last_seen`.** It is rewritten on every upsert: 70.5M updates, **99.8% HOT**.
  HOT requires that no indexed column change, so indexing it converts ~340k refreshes a day into
  non-HOT updates with six index inserts each. The scan it would replace measures 0.3 s on a fully
  cached table.
- **C5 — The cutoff cannot be tighter than ~48 h.** The most recent sync pass touched only 17,186
  rows; collection spreads across servers and zones over hours. Sync interval is **1 hour**,
  hardcoded at `collector/collector.js:63`, with no env override.
- **C6 — `DELETE` returns nothing to the OS.** It would leave a 333 MB file holding ~20k rows.
  Postgres reuses the space internally; a real shrink needs `VACUUM FULL` or `CLUSTER`, which take
  `ACCESS EXCLUSIVE`.
- **C7 — The loose packing is partly load-bearing.** The 99.8% HOT rate depends on in-page free
  space. A rewrite at the default 100% fillfactor would re-expand as refreshes resume.
- **C8 — The settings table is freeform.** `PUT /api/settings` does `String(raw)` into an upsert
  with no type, range or key check. SpanVault records the rule this produced: *the floor has to live
  where the value is USED, not only where it is typed.*
- **C9 — Per-zone evaluation only.** One zone name can exist as several `dns_zones` rows, one per
  server. The predicate must key on `zone_id`, never `zone_name`.
- **C10 — No batching precedent exists.** No retention job in the suite batches a `DELETE`. This is
  the first case in the suite that must clear a large historical backlog.

---

## 4. Approaches

### For `dns_records` — what the table should hold

| | Approach | Trade-off |
|---|---|---|
| A | Age-prune on `last_seen` at the configured window | Matches SpanVault's existing shape most closely and is the least code. **Rejected:** at 90 days it still leaves 173,407 rows — 9x the live set — because the churn is fast and recent; at 30 days it leaves ~82,000, still 4x. And by C1 it deletes live records outright on the BIND/PowerDNS path. Age is the wrong axis. |
| B | **Mirror the live zones** — keep only what collection currently sees, plus a grace band | **Chosen (D2).** Drops the table to ~19,500 rows and ~5 MB packed. Requires a per-zone, serial-aware predicate rather than a cycle-based one, because of C2. |
| C | Move orphans to a `dns_record_history` table | Preserves the device-IP trail and destroys nothing. **Rejected:** `dhcp_events` already carries `hostname`, `mac_address`, `ip_address` and `event_time` across 2.37M rows — that is the designed, honest history of where a device lived. The DNS orphans are a worse duplicate with no index and no UI. Also costs ~30 MB and still leaves the hot table needing a rewrite. |

### For the predicate under B — how to decide a row is dead

| | Approach | Trade-off |
|---|---|---|
| P1 | Absolute age (`last_seen < now() - interval`) | **Rejected** by C1 and C3. |
| P2 | "Not in the most recent cycle" | **Rejected** by C2 — violates two existing tests and wipes every unreadable zone. |
| P3 | **Per-zone high-water mark** — `r.last_seen < MAX(last_seen) OVER (zone_id) - grace` | **Chosen.** Sound because every whole-zone failure mode fails *uniformly across the zone*: the PowerShell reader, AXFR and the PowerDNS API are each all-or-nothing per zone, and the writer's gate is per zone. The high-water mark freezes together with the records, so the relative distance does not grow during an outage **of any length** — including a deliberate serial-skip. Relies only on `dns_records.zone_id`, `dns_records.last_seen`, and the three `dns_zones` eligibility flags; deliberately **not** on any `*_polled_at`, which are green during precisely the failure being guarded against. |

P3 has one residual hole: the per-record write ends in `.catch(() => {})` (`writers.js:505`), so a
*persistent* partial-write affecting a subset of one zone's live records is indistinguishable from
deletion. Decision D6 closes it rather than tolerating it — see §5.4.

### For scheduling and shape

Copy **SpanVault's `retentionTick`** (`spanvault/collector/collector.js:2363-2404`): the only
retention job in the suite driven by `app_settings` rather than env vars, and plain-Postgres
`DELETE` rather than partition-dropping, which is the only option here. In-process collector timer
over a 60-second settings cache, so a Settings edit takes effect within a minute without a restart.
Rejected alternatives: LogVault's partition-drop (no partitioned tables here) and NetVault's Windows
scheduled task (`installer/Enable-NocVaultTls.ps1:515-522` records that those fail silently when a
port changes, because nobody reads a scheduled task's output).

---

## 5. The design

### 5.1 Scope (decision D1)

One mechanism, four tables, four policies:

| table | policy | predicate |
|---|---|---|
| `dhcp_events` | time-based | `event_time < now() - retention_days` |
| `dhcp_scope_history` | time-based | its own timestamp column, same window |
| `lease_history` | time-based | its own timestamp column, same window |
| `dns_records` | mirror-live | the P3 high-water predicate, §5.3 |

The builder must confirm the timestamp column on `dhcp_scope_history` and `lease_history` by
introspecting `information_schema.columns` before writing either query. Guessed column names in this
schema have been wrong repeatedly.

### 5.2 Settings (decision D3)

- `retention_days` keeps its current meaning and governs the three time-based tables. Default stays
  seeded in exactly one place, `scripts/schema.sql:291`. **No env fallback** — LogVault has two
  defaults for one number (code says 30, every installer writes 90) and its UI renders a client-side
  `process.env` that is always undefined, so it tells every operator "90 days" by coincidence.
- Read it through a settings cache in the collector, refreshed on a timer, mirroring SpanVault.
- **Floor it where it is used** (C8): `Math.max(FLOOR, settingInt('retention_days', 90))`. A
  malformed or hand-edited value falls back to the default, and `0` means keep forever as an
  explicit branch, not a sentinel baked into the SQL.
- `dns_records` gets an internal grace constant, not a Settings field. Minimum 3 sync cycles;
  **7 days** is the value to ship. It is a correctness parameter, not a customer preference.

### 5.3 The `dns_records` predicate

Delete row `r` in zone `z` only when **all** hold:

1. **Zone eligibility** — `z.zone_type = 'Primary' AND z.is_reverse = FALSE AND z.is_auto_created = FALSE`.
   Records in any other zone are never refreshed by any code path (`writers.js:495`), so their
   `last_seen` carries no information at all; ageing them out would delete live data, including
   records created through the UI in a reverse zone (`api/server.js:4188`).
2. **High-water distance** — `r.last_seen < hw(z) - grace`, where `hw(z) = MAX(last_seen)` over rows
   sharing `r.zone_id`.
3. **Zone currently collected** — `hw(z) > now() - 24h`. Refuses to prune a zone whose collection is
   broken right now. Not required for correctness; it is the conservative belt.
4. **Per-zone cap** — refuse and log for any zone where the delete would remove more than a set
   fraction of that zone's rows in one run. This is what converts "the reasoning was wrong" into a
   log line instead of an outage. Tune the fraction from real numbers: the large zones on the
   measured estate are ~95% orphan, so the cap must sit above that or it will refuse everything.

Use a parameterised `make_interval(days => $1)`, never a concatenated `INTERVAL` literal.

### 5.4 Closing the residual hole (decision D6)

1. Add `dns_zones.records_collected_at TIMESTAMPTZ`.
2. Stamp it in the **same** `UPDATE` as `record_count` on the record path (`writers.js:506`) and
   **nowhere else** — specifically not from `dnsMonitor.js:330`. Sharing a producer is exactly what
   made `record_count` useless for this purpose (C3).
3. Replace the bare `.catch(() => {})` in the per-record loop with a failure counter, as
   `writeDhcpEvents` already does with `rowCount`, and stamp `records_collected_at` **only when
   stored == attempted**.

That single condition turns the column from "we tried" into proof of complete enumeration. Once it
is populated, the predicate's clause 2 can migrate to `r.last_seen < z.records_collected_at - epsilon`,
which is strictly stronger. Ship both: the high-water mark works from day one on existing data,
while `records_collected_at` only becomes meaningful after the first successful cycle post-deploy.

### 5.5 First run and throttling (decision D4)

Chunked and automatic. Delete in bounded batches driven off a bounded `id`/`ctid` subquery with a
commit between batches and a ceiling per tick, so the ~1.2M-row backlog drains over several runs.
A single transaction would be survivable — the table is fully cached, there are **no inbound foreign
keys** to `dns_records`, and `DELETE` takes only `RowExclusiveLock`, so readers and the collector are
not blocked — but it would burst up to ~200 MB of full-page images into WAL, and batching lets
autovacuum interleave and caps rollback cost.

The prune cutoff must sit behind the last completed sync pass (C5), or the job will delete rows the
collector immediately re-creates.

### 5.6 Space reclamation (decision D5 — Amrin's call, against my recommendation)

I advised doing the rewrite as a separate supervised operation and recorded that advice; Amrin chose
to build it into the job. Building it as directed, with these mitigations, all of which are required:

- `SET lock_timeout` before the statement so it **aborts rather than queues**. A `VACUUM FULL`
  waiting behind one long-running query blocks every new reader on that table — this is the whole
  risk and the mitigation is not optional.
- Gate on a bloat threshold so it runs only when a rewrite would actually recover something, not on
  every tick.
- Run it only in a configured quiet window, and never more than once per N days.
- Set an explicit `fillfactor` on `dns_records` so the 99.8% HOT rate survives (C7). A repack at the
  default 100% immediately re-expands.
- Treat failure as non-fatal and log it: the reclaim must never mask whether the prune itself ran.
- Wrap the whole tick in one `try/catch` that logs and returns, so retention can never kill the
  collector.

### 5.7 Reports (decision D7)

Repoint the DNS Zone report's "Stale 90d+" column (`api/reports.js:633`) and its drill-down twin
(`:1836`) at `dns_stale_records`, the feed built from the DNS server's own aging/scavenging
timestamps (`collector/dnsMonitor.js:544-563`) that already drives the health tile, hygiene pane,
cleanup action and an anomaly rule.

This is a correction, not a regression. `dns_records.last_seen` records when *DDIVault last saw* a
record, so a genuinely abandoned record still present in the zone is refreshed every cycle and its
`last_seen` is always "now" — the column could never measure what its name claims, even in
principle.

### 5.8 Observability

No retention job in the suite writes an audit row or exposes a count through an API; all three log
to the service's stdout only, so "did retention run, and what did it remove" is unanswerable from
the UI. Log per-table row counts at minimum, matching SpanVault. Surfacing it in the UI is out of
scope for this change but should be noted as a gap.

### 5.9 Incidental fixes to fold in

- **Remove the no-op dedupe at `scripts/schema.sql:207-212`.** It runs an unconditional
  `DELETE … WHERE id NOT IN (SELECT DISTINCT ON …)` on **every** schema apply. The unique constraint
  makes those duplicates impossible, so it is a functional no-op that costs a full sequential scan
  plus a `NOT IN` over ~300k rows at every install and upgrade. Its comment claims it keeps "only
  the latest `last_seen`", which it never did and structurally cannot.
- **TTL has never been stored on the batched Windows path.** `powershellRunner.js:666` emits `TTL=`
  while `writers.js:504` reads `rec.TimeToLive`; all 298,922 rows have `ttl IS NULL`. One-line fix,
  include it.
- **Correct the Settings help text** if the final scope differs from "DHCP events and scan history".

### 5.10 Known gap this change does NOT close

The ReportsTab retention clamp is **client-side only**. `api/reports.js:170-176` (`expandRangePreset`)
never consults retention, so a scheduled report or saved view with a `90d` preset still resolves to
90 days whatever the setting says. Now that retention will actually delete data, this becomes a live
exposure of the kind SpanVault already shipped once — a feature claiming "learned from 30+ days of
history" while retention purged at 14 for the feature's entire life. **Flagged for a follow-up; not
in this change's scope** (Amrin chose the two-table-plus-reports option without the clamp fix).

---

## 6. What is left to the builder

- The exact batch size and per-tick ceiling, and the tick cadence. SpanVault uses 90 s after startup
  then every 12 h; justify any deviation.
- The per-zone cap fraction (§5.3 clause 4) and the bloat threshold for §5.6, both from measured
  numbers rather than round guesses.
- The timestamp columns on `dhcp_scope_history` and `lease_history` — introspect, do not guess.
- The quiet-window definition for the reclaim, and where it is configured.
- Whether `records_collected_at` needs an index. Default assumption: no.
- Test coverage. `tests/dnsSync.test.js:167-180` and `:359-361` already assert the invariant this
  predicate must respect; extend that file rather than starting a new one, and add cases for a
  serial-skipped protocol zone, a failed 20-zone chunk, an ineligible zone type, and the per-zone cap.
- Per CLAUDE.md: version bump in the same commit, `releaseNotes` updated with 3-5 bullets, and the
  matching `.ai-codex/` index files updated in the **same** commit — `schema.md` for the new column
  and `routes.md` if any route behaviour changes.
- Note in the release notes that `GET /api/v1/dns/records` is a versioned, API-key contract whose
  `total` steps down roughly 15x in one release. It never returned `last_seen`, so no external caller
  can currently distinguish live from orphan.
