# DDIVault data retention — design

**Date:** 2026-12-29 · **Status:** awaiting approval · **Size:** project · **Revision 2**

> **Revision 2** incorporates the builder check: four further decisions from Amrin (D8-D11), six
> calls of my own, and **one correction to revision 1** (§5.9 — removing the schema dedupe outright
> would have broken upgrades of older installs).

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
- **Floor it where it is used** (C8), and use a **per-table floor** — one number is not safe for
  all three. `Math.max(FLOOR[table], settingInt('retention_days', 90))`. A malformed or hand-edited
  value falls back to the default.
  - `dhcp_events` → **floor 30 days.** It cannot go below ~8 under any circumstances: Windows DHCP
    logs are seven day-named files (`collector/dhcpReader.js:89-93`) re-read in full after any
    restart, and dedupe is `ON CONFLICT DO NOTHING` *against `dhcp_events` itself*
    (`collector/writers.js:379-390`). Deleting a row still present in the log makes the next poll
    re-insert it as `isNew`, which re-appends to `lease_history` (no unique constraint, `isNew`-gated
    after a past 37%-duplicate incident) and re-runs the 1020/2019 alert bookkeeping — retention and
    the reader would churn against each other indefinitely. 30 is comfortable headroom.
  - `dhcp_scope_history` → **floor 90 days.** `collector/forecastEngine.js:139-145` reads exactly 30
    days of it, `buildBaselines` requires a ≥7-day span (`collector/anomalyDetector.js:775-790`), and
    `/api/dashboard/lease-trend` offers up to 90 (`api/server.js:5735`). A floor below 90 silently
    degrades the forecast engine — the §5.10 failure mode one level down.
  - `lease_history` → **floor 30 days.**
- **`retention_days = 0` means keep forever, for all four policies including the DNS mirror-prune**
  (decision D9). An explicit branch, never a sentinel baked into the SQL. This is the single
  discoverable off switch: the number an operator already understands governs everything, which is
  what lets the Settings help text honestly say "automatically".
- `dns_records` gets an internal grace constant, not a Settings field. Minimum 3 sync cycles;
  **7 days** is the value to ship. It is a correctness parameter, not a customer preference — but it
  is still subject to the `0` off switch above, so an operator who asks to keep everything gets it.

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

   **This does not exempt the BIND/PowerDNS path, despite appearances.** The builder check raised
   that a serial-gated zone's high-water mark freezes (C1), so clause 3 would only ever let the
   prune fire in the 24 h after a serial bump. That is the correct behaviour, not a gap: **an
   unchanged SOA serial is the DNS protocol asserting the zone's contents are unchanged**, so no
   record was removed and there are no new orphans to collect. Orphans appear only when the serial
   bumps, which is exactly when clause 3 opens. Orphans stranded from an earlier bump simply wait
   for the next one — rows leak rather than vanish, which is the direction this design always errs.

   ⛔ **Consequent hard requirement:** the tick cadence must be *well under* 24 h, or clause 3
   becomes a lottery. Use **12 h** (matching SpanVault), which guarantees two chances inside every
   24 h window. This is not a free choice for the builder.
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

4. **A zone that verifiably enumerated to ZERO records must also stamp it.** The stamp site sits
   inside the block gated on `records && records.length` (`writers.js:495-507`), so a zone whose
   records were all genuinely deleted at the server would never be stamped — and clause 3's
   `hw(z) > now() - 24h` would then freeze its orphans permanently. The stamp must move outside that
   gate, conditional on a *successful read* rather than a non-empty result. Note `writers.js:651`
   currently makes a genuinely-empty zone indistinguishable from an unread one, so this requires
   carrying the read outcome explicitly rather than inferring it from list length.

That single condition turns the column from "we tried" into proof of complete enumeration.

**What this release ships (clarifying "ship both"):** the predicate reads the **high-water mark
only**. `records_collected_at` is added, stamped and left to populate; nothing reads it yet. It
cannot be read in this release anyway — it is NULL for every existing row until each zone's first
successful post-deploy cycle, so a predicate depending on it would either no-op or need a NULL
fallback that doubles the test matrix for no gain. Migrating clause 2 to
`r.last_seen < z.records_collected_at - epsilon`, which is strictly stronger, is a follow-up once the
column is known to be populating correctly in the field.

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
to build it into the job (D5), then **scoped it to `dns_records` only** once the builder check
surfaced what it would mean elsewhere (D8).

⛔ **The in-job reclaim applies to `dns_records` and to no other table.** `dhcp_events` is 879 MB and
will be ~41% dead after the first prune, but a `VACUUM FULL` there takes `ACCESS EXCLUSIVE` on the
suite's largest and hottest write target for far longer than on a 333 MB table — a different risk
profile from the one these mitigations were written for. `dhcp_events`, `dhcp_scope_history` and
`lease_history` keep their dead space for Postgres to reuse internally; recovering their disk is a
separate supervised operation if and when it is wanted.

Mitigations, all required:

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
- ⛔ **Self-check table ownership and no-op if absent.** `VACUUM FULL` and
  `ALTER TABLE … SET (fillfactor)` both require ownership, and
  `installer/Update-DDIVault.ps1:1273-1327` reassigns public objects to `ddivault_user` **only when
  `POSTGRES_PASSWORD` is found**, warning and skipping otherwise. Ownership is therefore a
  conditional property of a given install, not a guarantee. Detect it, skip the reclaim with one log
  line if missing, and never let that failure mask whether the prune itself ran.

### 5.7 Reports (decision D7)

Repoint the DNS Zone report's "Stale 90d+" column (`api/reports.js:633`) and its drill-down twin
(`:1836`) at `dns_stale_records`, the feed built from the DNS server's own aging/scavenging
timestamps (`collector/dnsMonitor.js:544-563`) that already drives the health tile, hygiene pane,
cleanup action and an anomaly rule.

This is a correction, not a regression. `dns_records.last_seen` records when *DDIVault last saw* a
record, so a genuinely abandoned record still present in the zone is refreshed every cycle and its
`last_seen` is always "now" — the column could never measure what its name claims, even in
principle.

⛔ **A plain count is not enough — thread a not-available state** (decision D10). `detectStaleRecords`
(`collector/dnsMonitor.js:492-570`) reads only `is_reverse = FALSE` zones, only over PowerShell, and
**deliberately leaves the prior snapshot untouched on a read failure**. So "no `dns_stale_records`
rows for this zone" means any of: genuinely zero stale, never successfully read, a reverse zone, or a
BIND/PowerDNS/`generic` server where WinRM was never going to apply. A straight count renders all
four as `0` — a confidently wrong answer, and this design's own anti-goal.

Render a not-available marker (em-dash) rather than `0` wherever the feed has no coverage for that
zone. This is not a two-line repoint: it has to pass through `reportDnsZones`'s column definitions,
the CSV and PDF renderers (`api/reports.js:1881-1912`), the summary KPI at `:677`, and the
drill-down fact at `:1848`. Budget roughly a day for it, not an hour.

### 5.8 Observability

No retention job in the suite writes an audit row or exposes a count through an API; all three log
to the service's stdout only, so "did retention run, and what did it remove" is unanswerable from
the UI. Log per-table row counts at minimum, matching SpanVault. Surfacing it in the UI is out of
scope for this change but should be noted as a gap.

### 5.9 Incidental fixes to fold in

- ⛔ **CORRECTED in revision 2 — relocate, do NOT remove, the dedupe at `scripts/schema.sql:207-212`.**
  Revision 1 said to delete it outright. **That was wrong and would have broken upgrades of older
  installs.** On any install predating the `dns_records_unique` constraint, that `DELETE` is exactly
  what lets the following `ADD CONSTRAINT` succeed; removing it can abort the entire `schema.sql`,
  which runs under `-v ON_ERROR_STOP=1 --single-transaction`
  (`installer/Update-DDIVault.ps1:1359`). This is the same fresh-install ordering class that has bitten
  this suite twice before. **Move it inside the constraint-missing `DO` block** instead: upgrades of
  current installs skip the sequential scan entirely, and older installs still get the dedupe they
  need before the constraint is added. Its comment should also be corrected — it claims to keep "only
  the latest `last_seen`", which it never did and structurally cannot, since the key it dedupes on
  includes `record_data`.
- **TTL has never been stored on the batched Windows path.** `powershellRunner.js:666` emits `TTL=`
  while `writers.js:504` reads `rec.TimeToLive`; all 298,922 rows have `ttl IS NULL`. One-line fix,
  include it.
- **Rewrite the Settings help text to name exactly what it governs** (decision D11). The current copy
  says "DHCP events and scan history older than this are cleaned up automatically", but the literal
  IPAM scan history (`ipam_scan_jobs`, `ipam_addresses`) is **not** in scope, nor are `anomaly_events`,
  `server_health_history`, `dns_query_stats`, `report_run_history` or `audit_log` (SpanVault retains
  that last one under its own `retention_audit_days`). The text must promise only the four tables this
  change actually bounds. Those remaining tables are a measured follow-up, deliberately not scope creep
  into an already large change.
- **Fix `DELETE /api/dns/records` to treat "not found at the server" as success** rather than a 500
  (`api/server.js:4214-4222`, and `api/v1.js:265-267` which returns 502 identically). §1 names this as
  the reason orphans are unreachable; leaving it open means an operator deleting an already-gone record
  still gets an error and then waits out the grace window. Small and well-bounded, but it **is** a
  behaviour change on a versioned API — it must appear in the release notes. *(My call, flagged for
  correction.)*

### 5.10 Known gap this change does NOT close

The ReportsTab retention clamp is **client-side only**. `api/reports.js:170-176` (`expandRangePreset`)
never consults retention, so a scheduled report or saved view with a `90d` preset still resolves to
90 days whatever the setting says. Now that retention will actually delete data, this becomes a live
exposure of the kind SpanVault already shipped once — a feature claiming "learned from 30+ days of
history" while retention purged at 14 for the feature's entire life. **Flagged for a follow-up; not
in this change's scope** (Amrin chose the two-table-plus-reports option without the clamp fix).

---

## 6. What is left to the builder

- The exact batch size and per-tick ceiling. **The cadence is fixed at 12 h** (90 s after startup,
  then every 12 h) and is no longer a free choice — see §5.3 clause 3.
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

---

## 7. Decision log

Every decision Amrin made explicitly, in the order taken. Anything not listed here is my call and is
marked as such in the text.

| # | Decision | Where it lands |
|---|---|---|
| D1 | Scope: all four tables under one mechanism | §5.1 |
| D2 | `dns_records` mirrors the live zones (not age-pruned, not moved to history) | §4, §5.3 |
| D3 | `retention_days` keeps its meaning; the DNS grace is internal, not a Settings field | §5.2 |
| D4 | First run is chunked, automatic and throttled | §5.5 |
| D5 | Space reclamation built into the job — **made against my recommendation** | §5.6 |
| D6 | Close the residual hole now (`records_collected_at`) rather than tolerate it | §5.4 |
| D7 | Repoint the "Stale 90d+" columns at `dns_stale_records` | §5.7 |
| D8 | In-job reclaim is scoped to `dns_records` only | §5.6 |
| D9 | `retention_days = 0` disables all four policies, DNS included | §5.2 |
| D10 | Thread a not-available state through the stale column rather than render `0` | §5.7 |
| D11 | Keep four tables; rewrite the Settings help text honestly | §5.9 |

### Calls I made, for checking while you read

1. **Per-table floors** — `dhcp_events` 30 d, `dhcp_scope_history` 90 d, `lease_history` 30 d (§5.2).
   Driven by the DHCP log-tail re-insert loop and the forecast engine's 30-day read.
2. **Clause 3 does not exempt the protocol path** (§5.3) — an unchanged SOA serial means no orphans
   were created, so there is nothing to prune; and the cadence is therefore fixed at 12 h.
3. **A verified-empty zone must stamp `records_collected_at`** (§5.4), or its orphans freeze forever.
4. **The predicate ships high-water-only**; `records_collected_at` is stamped but not read yet (§5.4).
5. **The reclaim self-checks table ownership and no-ops without it** (§5.6), because the installer
   only reassigns ownership when `POSTGRES_PASSWORD` is present.
6. **Include the `DELETE /api/dns/records` not-found fix** (§5.9) — small, but a behaviour change on a
   versioned API, so arguably yours rather than mine.

### Still unmeasured

`dhcp_scope_history` and `lease_history` row counts and age distributions (§5.1). The VPN was down
when revision 2 was written. Measure before implementing — the 90-day floor for `dhcp_scope_history`
is reasoned from code, not from its data.
