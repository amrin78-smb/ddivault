# DDIVault Data Retention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make DDIVault's existing "Retention Period (days)" setting real for four unbounded tables, and make `dns_records` mirror the live DNS zones instead of accumulating an orphan row for every DHCP address change.

**Architecture:** A `retentionTick` in the collector, modelled on SpanVault's (`spanvault/collector/collector.js:2363-2404`), reading `retention_days` from `app_settings` once per tick. Three tables prune on their own timestamp; `dns_records` prunes on a **per-zone high-water mark** (`last_seen < MAX(last_seen) per zone_id - grace`), which is immune to a collection outage of any length because every whole-zone failure fails uniformly across the zone. Two new `dns_zones` columns turn inference into proof.

**Tech Stack:** Node 20 CommonJS, `pg` Pool (no ORM, no transactions anywhere in `collector/`), PostgreSQL 16, Express, Next.js/React frontend, `node:test` + `node:assert` (no test framework installed).

**Spec:** `docs/superpowers/specs/2026-12-29-ddivault-data-retention-design.md` (revision 2). Read it before starting; it carries the measured evidence and constraints C1-C10 that every task below assumes.

## Global Constraints

- **Test runner:** `node --test "tests/*.test.js"`. One file: `node --test tests/<name>.test.js`. One test: `node --test --test-name-pattern "^<exact name>$" tests/<name>.test.js`. Full suite takes ~78 s — run the single file during red/green, the suite once per task.
- **Baseline to preserve:** 314 tests, 276 pass, 0 fail, 38 skipped. The 38 skips are DB/lab-gated; **a skip reads as green**, so never place a red step in `tests/dnsSync.test.js` or `tests/dnsProviders.test.js`.
- **No new dependency.** `devDependencies` holds only `@types/pdfkit`.
- **No transactions exist in `collector/`.** Every write is standalone autocommit. Do not introduce `BEGIN`/`COMMIT`.
- **Parameterise intervals** as `make_interval(days => $1)`, never a concatenated `INTERVAL` literal.
- **Log tag is `[Retention]`** — capitalised, as the first token of the message. `log()`/`warn()` add the timestamp. Errors use `console.error('[Retention] error:', e.message)`, not `warn()`.
- **`0` means keep forever**, as an explicit JS branch, for all four policies (D9).
- **Floors are applied where the value is USED:** `dhcp_events` 30, `dhcp_scope_history` 90, `lease_history` 30.
- **Grace for `dns_records` is 7 days**, minimum 3 sync cycles. Sync is hourly, hardcoded at `collector/collector.js:63`.
- **Tick cadence is fixed at 12 h**, 90 s after startup. Not a free choice — the predicate's 24 h clause needs two chances per window.
- **Never add `GRANT SELECT ON ALL TABLES`** anywhere in `scripts/*.sql`; `schema.sql:813-815` warns it silently re-widens credential-column exclusions.
- **No production hostnames, IPs or identifiers** in code, tests, comments or docs.
- **Versioning: ONE minor bump at the very end, in Task 13.** Task commits 1-12 carry **no** version bump and **no** `releaseNotes` edit. This is a deliberate, Amrin-approved deviation from CLAUDE.md's literal "every commit must include a version bump": intra-feature commits on this branch are not releases, and twelve unshipped versions with twelve sets of notes would make the release notes less truthful, not more. Do not add a bump to any task but 13.

## Review Focus

Five things the spec implies that no task's happy path exercises. Each has its test assigned to the task that owns the code.

1. **`retention_days` absent, empty, `'abc'`, negative, or `'0'`** — malformed must fall back to the default, `0` must delete nothing at all. (Task 2)
2. **A zone whose records were genuinely all deleted at the server** — its high-water mark freezes, so without the verified-empty stamp its orphans are immortal. (Task 7)
3. **The collector shutting down mid-batch** — `clearInterval` does not interrupt an in-flight tick, `db.end()` waits only for the current statement, and a 13 s watchdog `process.exit(1)`s. A multi-batch loop must break on `shuttingDown`. (Task 4)
4. **A zone the stale feed never covered** rendering as `0` rather than not-available — including the summary KPI, which has no null guard and will produce a string. (Task 9)
5. **One not-available cell silently degrading the whole column's sort to lexical**, so "10" orders before "9". (Task 10)

---

### Task 1: Schema — two columns, and relocate the dedupe DELETE

**Files:**
- Modify: `scripts/schema.sql`

**Interfaces:**
- Produces: `dns_zones.records_collected_at TIMESTAMPTZ`, `dns_zones.stale_checked_at TIMESTAMPTZ`.

Both columns go in `scripts/schema.sql`, not a new file: `dns_zones` is created there and all ten of its later columns are already added there (`:409-411`, `:747-754`), it applies **first** of the five schema files, and a new schema file reintroduces the installer's two-run trap. No `GRANT` is needed — `dns_zones` is covered by a table-level grant, which covers future columns.

- [ ] **Step 1: Write the failing verification**

Create a scratch database and apply the current file, then assert both columns are missing:

```bash
createdb ddi_schema_check 2>/dev/null
psql -d ddi_schema_check -v ON_ERROR_STOP=1 --single-transaction -f scripts/schema.sql >/dev/null
psql -d ddi_schema_check -tAc "SELECT count(*) FROM information_schema.columns WHERE table_name='dns_zones' AND column_name IN ('records_collected_at','stale_checked_at')"
```

- [ ] **Step 2: Run it to confirm it fails**

Expected: `0`

- [ ] **Step 3: Add both columns beside the existing `dns_zones` ALTERs**

Append to the block at `scripts/schema.sql:746-754`, using the file's established bare `ALTER TABLE … ADD COLUMN IF NOT EXISTS` form (36 occurrences; `DO $$` is reserved for constraints and role-conditional grants):

```sql
-- Proof that a zone's records were COMPLETELY enumerated. Stamped only by the
-- record write path in collector/writers.js, and ONLY when stored == attempted.
-- ⛔ Do NOT stamp this from dnsMonitor.js — record_count is useless for exactly
-- that reason: two producers, one of which counts without writing.
ALTER TABLE dns_zones ADD COLUMN IF NOT EXISTS records_collected_at TIMESTAMPTZ;
-- Proof that the stale-record feed actually covered this zone. Without it, a
-- zone the feed never read is indistinguishable from one with zero stale records.
ALTER TABLE dns_zones ADD COLUMN IF NOT EXISTS stale_checked_at TIMESTAMPTZ;
```

- [ ] **Step 4: Relocate the dedupe DELETE into the constraint-missing branch**

Move the `DELETE FROM dns_records WHERE id NOT IN (…)` currently at `scripts/schema.sql:207-212` to **inside** the `DO $$` block at `:217-226`, immediately before the `ALTER TABLE … ADD CONSTRAINT`, so it runs only when `dns_records_unique` does not yet exist. Correct its comment: it dedupes on a key that includes `record_data`, so it never addressed orphan accumulation and structurally cannot.

⛔ Do **not** delete it. On an install predating the constraint it is what makes `ADD CONSTRAINT` succeed, and `schema.sql` runs under `-v ON_ERROR_STOP=1 --single-transaction` (`installer/Update-DDIVault.ps1:1359`), so an abort takes the whole file with it.

- [ ] **Step 5: Verify, including idempotency and the constraint path**

```bash
dropdb ddi_schema_check; createdb ddi_schema_check
psql -d ddi_schema_check -v ON_ERROR_STOP=1 --single-transaction -f scripts/schema.sql >/dev/null && echo "apply 1 OK"
psql -d ddi_schema_check -v ON_ERROR_STOP=1 --single-transaction -f scripts/schema.sql >/dev/null && echo "apply 2 OK"
psql -d ddi_schema_check -tAc "SELECT count(*) FROM information_schema.columns WHERE table_name='dns_zones' AND column_name IN ('records_collected_at','stale_checked_at')"
psql -d ddi_schema_check -tAc "SELECT count(*) FROM pg_constraint WHERE conname='dns_records_unique'"
dropdb ddi_schema_check
```

Expected: `apply 1 OK`, `apply 2 OK`, `2`, `1`.

- [ ] **Step 6: Commit**

```bash
git add scripts/schema.sql
git commit -m "add records_collected_at and stale_checked_at; relocate the dns_records dedupe into the constraint guard"
```

---

### Task 2: `collector/settings.js` — read an integer setting with a floor

**Files:**
- Create: `collector/settings.js`
- Create: `tests/retention.test.js`

**Interfaces:**
- Produces: `getSettingInt(db, key, def) -> Promise<number>` and `applyFloor(value, floor) -> number`.

`collector/anomalyDetector.js:123-133` has a private, unexported equivalent. Leave it alone this release — consolidating it would put the alerting path in this change's blast radius. Note the duplication in a comment.

- [ ] **Step 1: Write the failing tests**

In `tests/retention.test.js`, with the house header convention (purpose block, `Run: node --test tests/retention.test.js`, flat `test('sentence', …)`, `require('node:assert')`, a third-argument message on every assertion). Copy `fakeDb()` verbatim from `tests/dnsMonitorBatch.test.js:36-47` — there is no shared backend helper to import.

```js
test('settings: a missing row yields the default', …)            // rows: [] -> def
test('settings: a malformed value yields the default', …)        // 'abc' -> def
test('settings: a DB error yields the default, never a throw', … ) // rejecting db -> def
test('settings: 0 is preserved, not treated as missing', …)      // '0' -> 0
test('settings: a value below the floor is raised to the floor', …) // applyFloor(1, 30) -> 30
test('settings: 0 bypasses the floor because it means keep-forever', …) // applyFloor(0, 30) -> 0
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/retention.test.js`
Expected: FAIL, `Cannot find module '../collector/settings'`

- [ ] **Step 3: Implement `getSettingInt` and `applyFloor` in `collector/settings.js`**

`getSettingInt` mirrors `anomalyDetector.js:123-133`: `SELECT value FROM app_settings WHERE key = $1 LIMIT 1`, `parseInt(…, 10)`, return `def` on no rows, non-finite, or any thrown error. `applyFloor` returns `0` unchanged (keep-forever) and otherwise `Math.max(value, floor)`.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/retention.test.js`
Expected: PASS, 6 tests

- [ ] **Step 5: Commit**

```bash
git add collector/settings.js tests/retention.test.js
git commit -m "read an integer app setting with a default and a floor"
```

---

### Task 3: `collector/retention.js` — the policy table and the pure predicates

**Files:**
- Create: `collector/retention.js`
- Modify: `tests/retention.test.js`

**Interfaces:**
- Consumes: `getSettingInt`, `applyFloor` from Task 2.
- Produces: `POLICIES` (array of `{ table, column, floor }` for the three time-based tables), `dnsPruneSql() -> string`, `retentionTick(db, ctx, opts)` — stubbed in this task, filled by Tasks 4-6.

**Before writing `POLICIES`:** introspect the timestamp column on `dhcp_scope_history` and `lease_history` rather than guessing — guessed column names in this schema have been wrong repeatedly. `dhcp_events` is `event_time`.

- [ ] **Step 1: Write the failing tests**

```js
test('policies: every policy names a real table and timestamp column', …)
test('policies: dhcp_events floors at 30, dhcp_scope_history at 90, lease_history at 30', …)
test('dns predicate: deletes only from eligible zones', …)        // asserts the SQL mentions zone_type='Primary', is_reverse, is_auto_created
test('dns predicate: compares against the per-zone high-water mark, not now()', …) // asserts MAX(last_seen) grouped by zone_id and NO "now() - interval" on last_seen
test('dns predicate: keys on zone_id, never zone_name', …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/retention.test.js`
Expected: FAIL, `Cannot find module '../collector/retention'`

- [ ] **Step 3: Implement `POLICIES` and `dnsPruneSql()` in `collector/retention.js`**

`dnsPruneSql()` returns the DELETE whose predicate is §5.3 of the spec: eligible zone (`z.zone_type = 'Primary' AND z.is_reverse = FALSE AND z.is_auto_created = FALSE`), `r.last_seen < hw(z) - make_interval(days => $1)` where `hw(z)` is `MAX(last_seen)` over the same `zone_id`, and `hw(z) > NOW() - INTERVAL '24 hours'`. Bound each statement with a row `LIMIT` via an `id IN (SELECT … LIMIT $2)` subquery.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/retention.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add collector/retention.js tests/retention.test.js
git commit -m "define the retention policy table and the dns_records high-water predicate"
```

---

### Task 4: Batched, shutdown-aware pruning of the three time-based tables

**Files:**
- Modify: `collector/retention.js`, `tests/retention.test.js`

**Interfaces:**
- Produces: `pruneByAge(db, policy, days, opts) -> Promise<{deleted:number, batches:number, stopped:boolean}>`. `opts` carries `{ batchSize, maxPerTick, isShuttingDown }`.

- [ ] **Step 1: Write the failing tests**

Using `fakeDb()` and the named-wrapper pattern from `tests/dnsMonitorBatch.test.js:330-342`, asserting on `db.queries.filter(q => q.sql.includes('DELETE FROM dhcp_events'))` and `deletes[0].params`, exactly as `:233-238` does:

```js
test('prune: 0 days issues no DELETE at all', …)                       // Review Focus 1
test('prune: a value below the floor is raised before the DELETE', …)  // params[0] === 30, not 1
test('prune: deletes in bounded batches, not one statement', …)
test('prune: stops at maxPerTick and reports it', …)
test('prune: stops immediately when isShuttingDown() turns true', …)   // Review Focus 3
test('prune: an error on one table does not prevent the next', …)
test('prune: a missing table is skipped, not fatal', …)                // per-statement try/catch, SpanVault :2392
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/retention.test.js`
Expected: FAIL, `pruneByAge is not a function`

- [ ] **Step 3: Implement `pruneByAge`**

Loop `db.query` with `make_interval(days => $1)` and a batch `LIMIT`, accumulating `rowCount`, breaking when a batch returns `0`, when `maxPerTick` is reached, or when `isShuttingDown()` returns true.

Log a per-table row count on every run that deleted anything — `[Retention] purged N row(s) from <table> older than Nd` — matching SpanVault's `:2394`. No retention job in the suite writes an audit row or exposes a count through an API, so the service log is currently the only answer to "did it run, and what did it remove"; the spec records that as a known gap, not something this change closes. Each statement is its own autocommit query — no transaction. Wrap each table's work in `try/catch` so one failure cannot stop the others.

⛔ The shutdown break is not optional: `shutdown()` (`collector/collector.js:538-580`) calls `clearInterval` — which does not interrupt an in-flight tick — then `await db.end()`, so the next batch would issue against an ending pool; and a 13 s watchdog `process.exit(1)`s regardless. Keep each batch well inside that.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/retention.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add collector/retention.js tests/retention.test.js
git commit -m "prune the time-based tables in bounded, interruptible batches"
```

---

### Task 5: The `dns_records` mirror prune, with the per-zone cap

**Files:**
- Modify: `collector/retention.js`, `tests/retention.test.js`

**Interfaces:**
- Produces: `pruneDnsRecords(db, graceDays, opts) -> Promise<{deleted:number, zonesSkipped:number}>`; `opts` adds `{ maxZoneFraction }`.

- [ ] **Step 1: Write the failing tests**

```js
test('dns prune: refuses a zone where the delete would exceed the cap, and logs it', …)
test('dns prune: a zone whose high-water mark is stale is left alone', …)     // hw(z) <= now()-24h
test('dns prune: an ineligible zone type is never touched', …)
test('dns prune: 0 grace means keep forever, no DELETE issued', …)
test('dns prune: respects isShuttingDown between batches', …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/retention.test.js`
Expected: FAIL, `pruneDnsRecords is not a function`

- [ ] **Step 3: Implement `pruneDnsRecords`**

Per zone: count candidates and total rows, skip-and-log when `candidates / total > maxZoneFraction`, otherwise delete in batches using `dnsPruneSql()`. The cap must sit above the measured ~95% orphan fraction of the large zones or it refuses everything — default `0.98` and make it an `opts` value, not a literal.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/retention.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add collector/retention.js tests/retention.test.js
git commit -m "mirror the live zones in dns_records, with a per-zone safety cap"
```

---

### Task 6: In-job reclaim for `dns_records` only, gated on ownership

**Files:**
- Modify: `collector/retention.js`, `tests/retention.test.js`

**Interfaces:**
- Produces: `reclaim(db, ctx, opts) -> Promise<{ran:boolean, reason:string|null}>`.

Scope is `dns_records` **only** (D8). The other three keep their dead space for Postgres to reuse.

- [ ] **Step 1: Write the failing tests**

```js
test('reclaim: skipped with a reason when the table is not owned', …)      // no VACUUM issued
test('reclaim: sets lock_timeout before VACUUM FULL so it aborts, never queues', …)
test('reclaim: skipped when the bloat threshold is not met', …)
test('reclaim: sets an explicit fillfactor so the HOT update rate survives', …)
test('reclaim: a reclaim failure is logged and does not mask the prune result', …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/retention.test.js`
Expected: FAIL, `reclaim is not a function`

- [ ] **Step 3: Implement `reclaim`**

Order: check ownership (`pg_class.relowner` against `current_user`) → check bloat → `SET lock_timeout` → `ALTER TABLE dns_records SET (fillfactor = …)` → `VACUUM FULL dns_records`. Return `{ran:false, reason}` rather than throwing when any gate fails. Never run more than once per configured interval, and only inside the quiet window.

⛔ Ownership is conditional per install: `installer/Update-DDIVault.ps1:1273-1307` reassigns objects to `ddivault_user` **only when `POSTGRES_PASSWORD` is found**, warning and skipping otherwise.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/retention.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add collector/retention.js tests/retention.test.js
git commit -m "reclaim dns_records space in-job, gated on ownership, bloat and a lock timeout"
```

---

### Task 7: `writers.js` — count stored rows, stamp the proof, distinguish read-and-empty

**Files:**
- Modify: `collector/writers.js`
- Modify: `tests/dnsCollectionBatch.test.js`

**Interfaces:**
- Consumes: `dns_zones.records_collected_at` from Task 1.
- Produces: `recordsByZoneFromBatch` assigns an array for every successfully-read zone, including empty ones; `writeDnsZones` stamps `records_collected_at` when stored == attempted.

Extend `tests/dnsCollectionBatch.test.js` (which **runs** — it mocks `execFile`, needs no DB) and **not** `dnsSync.test.js` (skipped without `DDI_TEST_DB` plus the podman lab). It already asserts the unread-zone contract at `:166-210`.

- [ ] **Step 1: Write the failing tests**

```js
test('batch: a zone read successfully with zero records is PRESENT in the map', …)  // the :651 fix
test('batch: a zone that could not be read is still ABSENT from the map', …)        // preserves :180
test('writer: a verified-empty zone stamps records_collected_at', …)                // Review Focus 2
test('writer: a zone with a failed row write does NOT stamp records_collected_at', …)
test('writer: record_count is the number STORED, not the array length', …)
test('writer: a record carrying a TTL stores it instead of NULL', …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/dnsCollectionBatch.test.js`
Expected: FAIL on the empty-zone and stamp assertions

- [ ] **Step 3: Change `recordsByZoneFromBatch` and `writeDnsZones`**

At `writers.js:651`, assign `recordsByZone[name] = recs` unconditionally for a zone where `e.ok` is true — `e.ok` is already the read-success signal, so an empty array now means "read, and empty" while omission still means "unread". Change the gate at `writers.js:495-496` from `records && records.length` to `records` (an array being present means read-successfully).

Replace the `.catch(() => {})` at `:504` with a counter: sum each upsert's `rowCount` into `stored`, count failures into `failed`. ⛔ `dns_records` uses `ON CONFLICT … DO UPDATE`, so `rowCount === 1` covers insert **and** update — that sum is rows *touched*, which is the stored-count wanted here. Do not copy `writeDhcpEvents`'s `isNew` interpretation, which depends on `DO NOTHING`.

Write `record_count = stored`, and stamp `records_collected_at = NOW()` in the same `UPDATE` **only when `failed === 0`**.

Also fix the TTL, which the spec's §5.9 calls for and which lives on this exact line: `collector/powershellRunner.js:666` emits the field as `TTL=` while `writers.js:504` reads `rec.TimeToLive`, so **no row written by the batched Windows path has ever stored a TTL** — all 298,922 production rows have `ttl IS NULL`. Make the two agree; one line.

- [ ] **Step 4: Run to verify they pass, then the whole suite**

Run: `node --test tests/dnsCollectionBatch.test.js` → PASS
Run: `npm test` → Expected: 0 fail; skipped count unchanged at 38

⛔ `writeDnsZones` has three call sites — `collector/collector.js:374`, `api/ws-server.js:247` and `:257`, `collector/dns/sync.js:143`. The signature must not change; all three must keep working.

- [ ] **Step 5: Commit**

```bash
git add collector/writers.js collector/powershellRunner.js tests/dnsCollectionBatch.test.js
git commit -m "record what was stored, not what was attempted, and prove a zone was fully enumerated"
```

---

### Task 8: `dnsMonitor.js` — stamp `stale_checked_at` on a successful read

**Files:**
- Modify: `collector/dnsMonitor.js`
- Modify: `tests/dnsMonitorBatch.test.js`

**Interfaces:**
- Consumes: `dns_zones.stale_checked_at` from Task 1.
- Produces: coverage proof for the report in Task 9.

Without this, a zone whose PowerShell read failed is indistinguishable from one with zero stale records — both have zero `dns_stale_records` rows, because `detectStaleRecords` deliberately leaves the prior snapshot on failure and only logs.

- [ ] **Step 1: Write the failing tests**

```js
test('stale: a readable zone stamps stale_checked_at', …)
test('stale: an unreadable zone does NOT stamp stale_checked_at', …)   // mirrors the existing :233-238 shape
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/dnsMonitorBatch.test.js`
Expected: FAIL, no matching UPDATE recorded

- [ ] **Step 3: Stamp it beside the existing per-zone snapshot replace**

In `detectStaleRecords` (`collector/dnsMonitor.js:492-570`), stamp `UPDATE dns_zones SET stale_checked_at = NOW() WHERE id = $1` on the same branch that clears and re-inserts the snapshot — i.e. only for a zone the batch read successfully, never on the leave-the-snapshot path.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/dnsMonitorBatch.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add collector/dnsMonitor.js tests/dnsMonitorBatch.test.js
git commit -m "record which zones the stale-record feed actually covered"
```

---

### Task 9: Repoint the report's stale column, with a real not-available state

**Files:**
- Modify: `api/reports.js`
- Create: `tests/reportsDnsZones.test.js`

**Interfaces:**
- Consumes: `dns_zones.stale_checked_at` from Task 8.
- Produces: `rows[].stale` is a number, or the string `'—'` where the feed has no coverage.

The repo convention is that the gather function substitutes `'—'` into the row value — there is no declarative hook, because `safeCols` (`api/reports.js:1882`) strips every descriptor key but `key`/`label`/`align`. The sibling SOA-serial column three lines above does exactly this (`:646`).

- [ ] **Step 1: Write the failing tests**

No test covers this report today. Use `fakeDb()` (copy it in) and call `reportDnsZones(db, {}, null)` directly.

```js
test('dns-zones: stale comes from dns_stale_records, not dns_records.last_seen', …)
test('dns-zones: a zone the feed never covered renders as not-available, not 0', …)  // Review Focus 4
test('dns-zones: a zone covered with zero stale renders 0, not not-available', …)
test('dns-zones: the Stale Records summary ignores not-available rows and stays numeric', …)
test('dns-zones: a not-available row is not coloured green or yellow', …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/reportsDnsZones.test.js`
Expected: FAIL

- [ ] **Step 3: Change the gather, the summary, the colour and the drill-down**

Five specific sites, all in `api/reports.js`:
- `:633` — replace the `last_seen < NOW() - INTERVAL '90 days'` subquery with a count from `dns_stale_records` joined on `zone_id`, and also select `z.stale_checked_at`.
- `:645` — remove `parseInt(x.stale_count) || 0`, which collapses null and zero. Emit a number when covered, `'—'` when `stale_checked_at IS NULL` (or the zone is reverse, or its server is `role='dhcp'`).
- `:659` — the colour function must yield neither YELLOW nor GREEN for a not-available value.
- `:666` — the "Stale Records" KPI is `rows.reduce((a, b) => a + b.stale, 0)` with **no guard**; one `'—'` makes it a string. Sum only numeric cells.
- `:1833-1835` and `:1844` — the drill-down's second reader of `last_seen`, and its fact, which currently colours GREEN for zero. Use the existing `num()` helper (`:39`), which already produces `'—'`.

Note the PDF cannot show an em-dash: `pdfSafe` (`:53-72`) is monkey-patched onto every `doc.text` and downgrades `—` to `-`. That is expected; CSV and JSON keep the real character.

- [ ] **Step 4: Run to verify they pass, then the suite**

Run: `node --test tests/reportsDnsZones.test.js` → PASS
Run: `npm test` → 0 fail

- [ ] **Step 5: Commit**

```bash
git add api/reports.js tests/reportsDnsZones.test.js
git commit -m "report real DNS staleness, and say nothing rather than zero where the feed has no coverage"
```

---

### Task 10: Keep numeric sort numeric when a cell is not-available

**Files:**
- Modify: `frontend/src/components/ReportsTab.tsx`
- Create: `tests/reportsSort.test.js`

**Interfaces:**
- Produces: an exported comparator helper the test can call without rendering React.

`ReportsTab.tsx:433-440` falls back to `localeCompare` for the **whole column** as soon as one cell is non-numeric, so a single `'—'` makes "Stale 90d+" sort "10" before "9".

- [ ] **Step 1: Write the failing tests**

```js
test('sort: a column of numbers with one not-available cell still sorts numerically', …)
test('sort: not-available cells sort last regardless of direction', …)   // Review Focus 5
test('sort: a genuinely textual column still sorts lexically', …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/reportsSort.test.js`
Expected: FAIL

- [ ] **Step 3: Extract and fix the comparator**

Export a pure `compareCells(a, b, key)` from `ReportsTab.tsx` and have the existing `rows.sort` call it. Decide numeric-ness from the cells that *are* numeric rather than requiring all of them, and order not-available last in both directions.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/reportsSort.test.js` → PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/ReportsTab.tsx tests/reportsSort.test.js
git commit -m "a not-available cell no longer makes a numeric column sort lexically"
```

---

### Task 11: Wire the tick into the collector

**Files:**
- Modify: `collector/collector.js`

**Interfaces:**
- Consumes: `retentionTick` from Tasks 3-6.

- [ ] **Step 1: Add a `_once` helper and the interval constant**

`_once` does not exist in DDIVault (SpanVault has it). Add it beside `_every` at `collector/collector.js:29-32`, pushing into the same `timers` array — `shutdown()` already calls `clearTimeout` on every handle, so nothing else changes. Add `INTERVAL_RETENTION = 12 * 60 * 60 * 1000` to the block at `:47-72`, written out as arithmetic and column-aligned like its neighbours, with no env override (matching all other `INTERVAL_*`).

- [ ] **Step 2: Register it**

In `main()`, add `_once(runRetention, 90 * 1000)` and `_every(runRetention, INTERVAL_RETENTION)`. ⛔ Do **not** add an awaited call to the startup sequence at `:497-503` — those run serially before any timer is armed, so a backlog drain there delays the collector reaching "running".

Define `runRetention` following the house re-entrancy pattern at `:400-412`: a module-level `_retentionRunning` flag, a log-and-return when already running, and a `try/catch` that logs with `console.error('[Retention] error:', e.message)` so retention can never kill the collector. Pass `isShuttingDown: () => shuttingDown` — the flag is already a module global.

- [ ] **Step 3: Verify the collector still parses and starts**

```bash
node --check collector/collector.js && echo "syntax OK"
grep -n "_once\|INTERVAL_RETENTION\|runRetention" collector/collector.js
```
Expected: `syntax OK`, and the helper, constant and both registrations present.

- [ ] **Step 4: Run the full suite**

Run: `npm test`
Expected: 0 fail, 38 skipped

- [ ] **Step 5: Commit**

```bash
git add collector/collector.js
git commit -m "run retention 90s after startup and every 12 hours"
```

---

### Task 12: Make the already-deleted record deletable, and tell the truth in Settings

**Files:**
- Modify: `api/server.js`, `api/v1.js`, `frontend/src/app/page.tsx`
- Create: `tests/dnsRecordDelete.test.js`

**Interfaces:**
- Produces: a not-found-at-server outcome treated as success.

- [ ] **Step 1: Write the failing tests**

Extract the outcome decision into a pure predicate so it is testable without the 6,000-line route file, following `tests/serverFields.test.js`'s approach.

```js
test('delete: a record the DNS server no longer has is a success, not a 500', …)
test('delete: a genuine WinRM failure is still an error', …)
```

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/dnsRecordDelete.test.js`
Expected: FAIL

- [ ] **Step 3: Apply the fix and the copy change**

`api/server.js:4214-4222` and `api/v1.js:265-267` remove the row only after the WinRM delete succeeds, and the helper runs `-ErrorAction Stop`, so an already-gone record yields 500/502 and the row survives forever. Treat not-found-at-server as success and remove the row.

Rewrite the Settings help text at `frontend/src/app/page.tsx:1783` to name exactly the four tables this governs. The current copy promises "DHCP events and scan history", but IPAM scan history, `anomaly_events`, `server_health_history`, `dns_query_stats`, `report_run_history` and `audit_log` remain unbounded.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/dnsRecordDelete.test.js` → PASS
Run: `npm test` → 0 fail

- [ ] **Step 5: Commit**

```bash
git add api/server.js api/v1.js frontend/src/app/page.tsx tests/dnsRecordDelete.test.js
git commit -m "deleting an already-removed DNS record succeeds, and Settings says what it really prunes"
```

---

### Task 13: Version, release notes and the codebase index

**Files:**
- Modify: `package.json`, the `releaseNotes` object in the update-status API, `.ai-codex/schema.md`, `.ai-codex/gotchas.md`

- [ ] **Step 1: Bump the version**

Run: `npm version minor --no-git-tag-version` (new feature + two new columns).

- [ ] **Step 2: Write release notes**

3-5 bullets. One **must** record that `GET /api/v1/dns/records` is a versioned, API-key contract whose `total` steps down roughly 15x in this release — it never returned `last_seen`, so no external caller could distinguish live from orphan.

- [ ] **Step 3: Update the index**

`.ai-codex/schema.md` — the two new `dns_zones` columns and the retention behaviour. `.ai-codex/gotchas.md` — that `last_seen` is not a liveness signal on the protocol path, and that `last_seen` must never be indexed (70.5M updates, 99.8% HOT).

- [ ] **Step 4: Verify and build**

Run: `npm test` → 0 fail
Run: `npm run build` (per CLAUDE.md, after the version bump)

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "DDIVault <version>: honour the retention setting across four tables"
```

---

## Measured evidence for the floors (2026-12-29, production)

Both previously-unmeasured tables are now measured, and both floors are confirmed.

| table | timestamp column | rows | size | within 30d | within 90d | **older than 90d** | rows/day |
|---|---|---:|---:|---:|---:|---:|---:|
| `dhcp_events` | `event_time` | 2,368,104 | 879 MB | — | 1,399,654 | **968,450 (41%)** | — |
| `dhcp_scope_history` | `recorded_at` | 1,925,106 | 270 MB | 336,882 | 985,179 | **939,927 (49%)** | ~11,232 |
| `lease_history` | `event_time` | 805,527 | 141 MB | 154,614 | 475,973 | **329,554 (41%)** | ~4,541 |
| `dns_records` | `last_seen` | 298,922 | 333 MB | — | — | **278,331 (93%) orphan** | — |

At the default 90-day setting this removes roughly **2.52 million rows**.

**`dhcp_scope_history` floor 90 — confirmed.** It holds 208 distinct days over a 208-day span, so
collection is continuous with no gaps. `collector/forecastEngine.js:139-145` reads exactly 30 days and
`buildBaselines` needs a ≥7-day span; a 90-day floor keeps 336,882 rows inside the forecast window,
about three times what the engine reads. A floor of 30 would leave the engine reading precisely to the
edge of the data, which is the §5.10 failure mode.

**`lease_history` floor 30 — confirmed, on different grounds.** It has exactly **one** reader,
`GET /api/leases/ip/:ip/history` (`api/queryScope.js:136-144`), and it applies **no time window**, so
no feature has a minimum and nothing breaks at any value — the only cost is how far back an IP's lease
trail reaches. Its binding floor is the one it inherits from `dhcp_events`: `collector/writers.js:397-410`
writes it gated on that table's `isNew` dedupe, so deleting a `dhcp_events` row still present in a
day-named log file re-appends a duplicate lease row. The two floors must therefore match, and 30 is
comfortably above the ~8-day log-tail window.

Note both `dhcp_events` and `lease_history` begin on 2026-08-04 — the day the DHCP log feed came alive.

## Still outstanding, not covered by any task

Also deliberately out of scope, flagged in the spec: the retention clamp in `ReportsTab.tsx` is client-side only, so `api/reports.js:170-176` still resolves a `90d` preset to 90 days whatever the setting says. Once retention actually deletes, that becomes a live exposure.
