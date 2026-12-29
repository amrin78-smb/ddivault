'use strict';
/**
 * dnsCollectionBatch.test.js — the LAST two per-zone WinRM loops must stay batched.
 *
 * Why this file exists, and why it is separate from dnsMonitorBatch.test.js:
 * 1.41.0/1.42.0 batched the four per-zone loops in collector/dnsMonitor.js and were
 * believed to have closed the 2026-11-25 DC auth flood. They had not. Measured against
 * the live database on 2026-11-27, two loops of the same shape survived in two OTHER
 * files, and between them they still issued ~472 credentialed WinRM calls an hour:
 *
 *   collector/haMonitor.js  pollDnsSoa -> ps.getDnsZoneSoa    every 15 min, 258 zones
 *   collector/collector.js  syncDns    -> ps.getDnsRecords    every 60 min, 214 zones
 *
 * That is the documented trap in .ai-codex/gotchas.md ("fixing one pass is not fixing
 * the class") landing on the very change that quoted it — the first fix covered one
 * FILE's class, not the codebase's.
 *
 * ⛔ THE REGRESSION THIS PINS is "N zones became N calls again", so the assertions are
 * on CALL COUNTS, not only on data. The fake `ps` objects here deliberately DO NOT
 * define the single-zone readers (`getDnsZoneSoa`, `getDnsRecords`): reverting either
 * loop makes these tests throw rather than quietly pass.
 *
 * Nothing here touches PowerShell, a database or a network. There is no Windows DNS
 * server available to this project, so string-level and behavioural tests plus live
 * production measurement are the verification for this path.
 *
 * Run: node --test tests/dnsCollectionBatch.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');

// ── execFile seam, installed BEFORE powershellRunner is required ─────────────
const calls = [];
let impl = (file, args, opts, cb) => { process.nextTick(() => cb(null, '', '')); };
childProcess.execFile = function fakeExecFile(file, args, opts, cb) {
  calls.push({ file, args, opts });
  impl(file, args, opts, cb);
  return { pid: -1 };
};

const ps = require('../collector/powershellRunner');
const writers = require('../collector/writers');
const ha = require('../collector/haMonitor');

const IP = '10.0.0.9';
const KERB = { auth_mode: 'kerberos' };

function reset() { calls.length = 0; impl = (f, a, o, cb) => process.nextTick(() => cb(null, '', '')); }
function cmdOf(c) {
  const i = c.args.indexOf('-Command');
  assert.ok(i >= 0 && c.args.length === i + 2, `expected one -Command arg, got ${JSON.stringify(c.args)}`);
  return c.args[i + 1];
}
const zones = (n, p = 'z') => Array.from({ length: n }, (_, i) => `${p}${i}.example.test`);

// ════════════════════════════════════════════════════════════════════════════
// A. getDnsRecordsBatch — the replacement for syncDns's per-zone reader
// ════════════════════════════════════════════════════════════════════════════

test('45 zones cost 3 calls, not 45, and every zone appears exactly once', async () => {
  reset();
  const names = zones(45);
  await ps.getDnsRecordsBatch(IP, KERB, names);
  assert.strictEqual(calls.length, 3, `expected ceil(45/20)=3 spawns, got ${calls.length}`);
  const joined = calls.map(cmdOf).join('\n');
  for (const n of names) {
    const hits = joined.split(`'${n}'`).length - 1;
    assert.strictEqual(hits, 1, `${n} appeared ${hits} times, expected exactly 1`);
  }
});

test('records use a SMALLER chunk than the aggregate readers (20, not 40)', async () => {
  reset();
  await ps.getDnsRecordsBatch(IP, KERB, zones(20));
  assert.strictEqual(calls.length, 1, 'exactly 20 zones must fit one chunk');
  reset();
  await ps.getDnsRecordsBatch(IP, KERB, zones(21));
  assert.strictEqual(calls.length, 2, '21 zones must split — a chunk of 40 would not');
});

test('zero zones spawns nothing at all', async () => {
  reset();
  const r = await ps.getDnsRecordsBatch(IP, KERB, []);
  assert.strictEqual(calls.length, 0, 'an empty zone list must not spawn powershell');
  assert.deepStrictEqual(r, {});
});

/**
 * Decode the single-quoted literals of a PowerShell fragment the way the PARSER does:
 * inside '...' the one and only escape is a doubled quote. A substring match is not
 * good enough here — correctly-escaped output ('') still CONTAINS the dangerous-looking
 * ('), which is exactly the false alarm the first version of this test raised.
 */
function psLiterals(fragment) {
  const out = [];
  let i = 0;
  while (i < fragment.length) {
    if (fragment[i] !== "'") { i++; continue; }
    i++;
    let buf = '';
    for (;;) {
      if (i >= fragment.length) throw new Error('unterminated literal — the quote escaped');
      if (fragment[i] === "'") {
        if (fragment[i + 1] === "'") { buf += "'"; i += 2; continue; }
        i++; break;
      }
      buf += fragment[i++];
    }
    out.push(buf);
  }
  return out;
}

test('a hostile zone name stays ONE inert literal and cannot break out', async () => {
  reset();
  const attack = "x'; Remove-Item C:\\ -Recurse; $(whoami) #";
  await ps.getDnsRecordsBatch(IP, KERB, [attack, 'ok.test']);
  const cmd = cmdOf(calls[0]);
  const zoneArray = cmd.match(/\$zones = @\((.*?)\); \$out/);
  assert.ok(zoneArray, 'could not locate the zone array literal');
  const decoded = psLiterals(zoneArray[1]);
  assert.deepStrictEqual(decoded, [attack, 'ok.test'],
    'the payload must survive as a single literal, neither split nor executable');
  assert.strictEqual((cmd.match(/'/g) || []).length % 2, 0, 'unbalanced single quotes');
});

test('the generated script respects all five documented PowerShell traps', async () => {
  reset();
  await ps.getDnsRecordsBatch(IP, KERB, zones(2));
  const cmd = cmdOf(calls[0]);
  assert.ok(/\$out = @\(\)/.test(cmd), 'trap 3: $out must be seeded as an array');
  assert.ok(/ConvertTo-Json -InputObject \$out/.test(cmd), 'trap 3: must use -InputObject, not a pipe');
  assert.ok(/-Depth 5/.test(cmd), 'trap 2: -Depth 5 is mandatory for the nested Records array');
  assert.ok(!/\}\s*\|\s*ConvertTo-Json/.test(cmd), 'trap 1: try/catch must not head a pipeline');
  assert.ok(!/-Parallel/.test(cmd), 'trap 5: PS 5.1 has no ForEach-Object -Parallel');
  assert.ok(/foreach \(\$z in \$zones\)/.test(cmd), 'must iterate server-side in one call');
});

test('the batch timeout is the long one — a 20-zone records read cannot fit 60s', async () => {
  reset();
  await ps.getDnsRecordsBatch(IP, KERB, zones(1));
  assert.strictEqual(calls[0].opts.timeout, 240000);
  assert.ok(calls[0].opts.maxBuffer >= 32 * 1024 * 1024, 'records need the 32MB buffer');
});

test('credential mode keeps the password out of argv', async () => {
  reset();
  const secret = 'S3cr3t-NotInArgv';
  await ps.getDnsRecordsBatch(IP, { auth_mode: 'credential', ps_username: 'd\\u', ps_password: secret }, zones(1));
  assert.ok(!JSON.stringify(calls[0].args).includes(secret), 'password must never reach the command line');
  assert.ok(cmdOf(calls[0]).includes('$env:DDI_PS_PASSWORD'), 'password must arrive via the child environment');
});

test('a wholly failed chunk marks every zone in it unreadable, never empty', async () => {
  reset();
  impl = (f, a, o, cb) => process.nextTick(() => cb(null, '', '')); // empty stdout => runPS null
  const r = await ps.getDnsRecordsBatch(IP, KERB, zones(3));
  for (const n of zones(3)) {
    assert.strictEqual(r[n].ok, false, `${n} must report ok:false`);
    assert.ok(r[n].error, `${n} must carry a reason`);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// B. recordsByZoneFromBatch — omission is the contract
// ════════════════════════════════════════════════════════════════════════════

test('batch: a zone read successfully with zero records is PRESENT in the map', () => {
  const { recordsByZone, unread } = writers.recordsByZoneFromBatch(
    { 'a.test': { ok: true, Records: [] } }, ['a.test']);
  assert.ok('a.test' in recordsByZone, 'read-and-empty must be distinguishable from unread');
  assert.deepStrictEqual(recordsByZone['a.test'], []);
  assert.strictEqual(unread, 0, 'empty is not the same as unreadable');
});

test('batch: a zone that could not be read is still ABSENT from the map (omitted, counted) — its stored records survive', () => {
  const { recordsByZone, unread } = writers.recordsByZoneFromBatch(
    { 'big.test': { ok: false, error: 'batch read failed' } }, ['big.test']);
  assert.ok(!('big.test' in recordsByZone),
    'an unread zone must be ABSENT: writeDnsZones only inserts for present zones, so [] would read as "emptied"');
  assert.strictEqual(unread, 1);
});

test('a zone missing entirely from the response is treated as unread, not empty', () => {
  const { recordsByZone, unread } = writers.recordsByZoneFromBatch({}, ['gone.test']);
  assert.deepStrictEqual(recordsByZone, {});
  assert.strictEqual(unread, 1);
});

test('one failed zone does not cost the others', () => {
  const { recordsByZone, unread } = writers.recordsByZoneFromBatch({
    'bad.test': { ok: false, error: 'x' },
    'good.test': { ok: true, Records: [{ HostName: 'www', RecordType: 'A', TTL: 3600, RecordData: '10.0.0.1' }] },
  }, ['bad.test', 'good.test']);
  assert.strictEqual(unread, 1);
  assert.strictEqual(recordsByZone['good.test'].length, 1);
  assert.ok(!('bad.test' in recordsByZone));
});

test('a single-record zone survives JSON object/array collapse', () => {
  const one = { HostName: 'solo', RecordType: 'A', TTL: 60, RecordData: '10.0.0.2' };
  const { recordsByZone } = writers.recordsByZoneFromBatch(
    { 'one.test': { ok: true, Records: one } }, ['one.test']);
  assert.deepStrictEqual(recordsByZone['one.test'], [one],
    'ConvertTo-Json may emit a lone record as an object, not an array');
});

test('a null batch (total failure) loses nothing', () => {
  const { recordsByZone, unread } = writers.recordsByZoneFromBatch(null, ['a.test', 'b.test']);
  assert.deepStrictEqual(recordsByZone, {});
  assert.strictEqual(unread, 2);
});

// ════════════════════════════════════════════════════════════════════════════
// C. pollDnsSoa — protocol first, zero WinRM on the happy path
// ════════════════════════════════════════════════════════════════════════════

const SERVER = { id: 3, hostname: 'dc01', ip_address: IP, role: 'dns', dns_platform: 'windows' };

function fakeDb(zoneRows, peerMax = null) {
  const queries = [];
  return {
    queries,
    count: (needle) => queries.filter(q => q.sql.includes(needle)).length,
    paramsFor: (needle) => queries.filter(q => q.sql.includes(needle)).map(q => q.params),
    query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM dns_zones WHERE server_id')) return Promise.resolve({ rows: zoneRows });
      if (sql.includes('maxserial')) return Promise.resolve({ rows: [{ maxserial: peerMax }] });
      return Promise.resolve({ rows: [{}] });
    },
  };
}

/** ⛔ getDnsZoneSoa is deliberately ABSENT — a reverted per-zone loop must throw. */
function fakePs() {
  const n = { soaBatch: 0 };
  return { n, getDnsZoneSoaDetailBatch(ip, auth, zs) { n.soaBatch++; return Promise.resolve({}); } };
}

const soaUp = (serial) => ({
  querySoa: () => Promise.resolve({ serial, primary: 'ns1', email: 'a@b', refresh: 900, retry: 600, expire: 86400, minimum: 3600, ttl: 3600 }),
});
const SOA_DOWN = { querySoa: () => Promise.reject(new Error('ETIMEDOUT')) };

test('when port 53 answers, 40 zones cost ZERO WinRM calls', async () => {
  const rows = zones(40).map((zn, i) => ({ id: i + 1, zone_name: zn }));
  const db = fakeDb(rows);
  const p = fakePs();
  await ha.pollDnsSoa(db, p, SERVER, KERB, { soa: soaUp(99) });
  assert.strictEqual(p.n.soaBatch, 0, 'protocol SOA must make no WinRM call at all');
  assert.strictEqual(db.count('UPDATE dns_zones SET soa_serial'), 40, 'every zone must still be written');
});

test('when port 53 is dead, 40 zones cost ONE batched call, not 40', async () => {
  const rows = zones(40).map((zn, i) => ({ id: i + 1, zone_name: zn }));
  const p = fakePs();
  await ha.pollDnsSoa(fakeDb(rows), p, SERVER, KERB, { soa: SOA_DOWN });
  assert.strictEqual(p.n.soaBatch, 1, 'the fallback must be ONE batched call for all zones');
});

test('the circuit breaker probes a handful, not every zone, when port 53 is dead', async () => {
  let asked = 0;
  const rows = zones(40).map((zn, i) => ({ id: i + 1, zone_name: zn }));
  const soa = { querySoa: () => { asked++; return Promise.reject(new Error('ETIMEDOUT')); } };
  await ha.pollDnsSoa(fakeDb(rows), fakePs(), SERVER, KERB, { soa });
  assert.ok(asked <= 3, `breaker must stop after the probe, asked ${asked} of 40`);
});

test('an unreadable zone is skipped and never written with a null serial', async () => {
  const rows = [{ id: 1, zone_name: 'good.test' }, { id: 2, zone_name: 'bad.test' }];
  const soa = { querySoa: (h, p, zone) => zone === 'bad.test'
    ? Promise.reject(new Error('NXDOMAIN'))
    : Promise.resolve({ serial: 5, primary: 'ns1', email: 'a@b', refresh: 1, retry: 1, expire: 1, minimum: 1, ttl: 1 }) };
  const db = fakeDb(rows);
  const p = fakePs();
  await ha.pollDnsSoa(db, p, SERVER, KERB, { soa });
  const written = db.paramsFor('UPDATE dns_zones SET soa_serial');
  assert.strictEqual(written.length, 1, 'only the readable zone may be written');
  assert.strictEqual(written[0][0], 1, 'and it must be the good zone');
});

test('no zones means no reads of any kind', async () => {
  let asked = 0;
  const p = fakePs();
  await ha.pollDnsSoa(fakeDb([]), p, SERVER, KERB, { soa: { querySoa: () => { asked++; return Promise.reject(new Error('x')); } } });
  assert.strictEqual(asked, 0);
  assert.strictEqual(p.n.soaBatch, 0, 'a quiet tick must cost nothing');
});

test('a protocol-platform server is left entirely alone', async () => {
  const p = fakePs();
  let asked = 0;
  await ha.pollDnsSoa(fakeDb([{ id: 1, zone_name: 'a.test' }]), p,
    Object.assign({}, SERVER, { dns_platform: 'bind' }), KERB,
    { soa: { querySoa: () => { asked++; return Promise.resolve({ serial: 1 }); } } });
  assert.strictEqual(asked, 0);
  assert.strictEqual(p.n.soaBatch, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// D. writeDnsZones — the proof stamp (records_collected_at) and stored counts
// ════════════════════════════════════════════════════════════════════════════

const PZONE = { ZoneName: 'p.test', ZoneType: 'Primary', IsReverseLookupZone: false, IsDsIntegrated: false, IsAutoCreated: false };
const WSERVER = { id: 7, ip_address: IP };
const QUIET = { log() {}, warn() {} };

// failOn: indexes (0-based among record upserts) that reject. rowCountFor: override.
function writerDb({ failOn = [], rowCount = 1, prior = 0 } = {}) {
  const q = [];
  let n = 0;
  return {
    q,
    query(sql, params) {
      q.push({ sql, params });
      // `prior` is the zone's record_count BEFORE this collection: the upsert does not
      // touch that column, so RETURNING gives the pre-existing value (0 for a new zone).
      if (sql.includes('INSERT INTO dns_zones')) return Promise.resolve({ rows: [{ id: 42, record_count: prior }] });
      if (sql.includes('INSERT INTO dns_records')) {
        const i = n++;
        if (failOn.includes(i)) return Promise.reject(new Error('boom'));
        return Promise.resolve({ rowCount, rows: [] });
      }
      return Promise.resolve({ rows: [{}], rowCount: 1 });
    },
    zoneUpdate() { return q.filter(x => /UPDATE dns_zones SET record_count/.test(x.sql)); },
    upserts() { return q.filter(x => x.sql.includes('INSERT INTO dns_records')); },
  };
}
const rec = (h) => ({ HostName: h, RecordType: 'A', TimeToLive: 300, RecordData: '10.0.0.1' });

test('writer: a verified-empty zone stamps records_collected_at', async () => {
  const db = writerDb();
  await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [] } }, QUIET);
  const u = db.zoneUpdate();
  assert.strictEqual(u.length, 1, 'a read-and-empty zone must still be written');
  assert.match(u[0].sql, /records_collected_at\s*=\s*NOW\(\)/);
  assert.strictEqual(u[0].params[0], 0);
  assert.strictEqual(db.upserts().length, 0);
});

test('writer: an unread zone (absent from the map) is NOT stamped', async () => {
  const db = writerDb();
  await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: {} }, QUIET);
  assert.strictEqual(db.zoneUpdate().length, 0);
});

test('writer: a zone with a failed row write does NOT stamp records_collected_at', async () => {
  const db = writerDb({ failOn: [1] });
  await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b'), rec('c')] } }, QUIET);
  const u = db.zoneUpdate();
  assert.strictEqual(u.length, 1);
  assert.ok(!/records_collected_at/.test(u[0].sql), 'incomplete write must not claim completeness');
  assert.strictEqual(u[0].params[0], 2, 'record_count still reports what was stored');
});

test('writer: record_count is the number STORED, not the array length', async () => {
  const db = writerDb({ rowCount: 0 });
  await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b')] } }, QUIET);
  const u = db.zoneUpdate();
  assert.strictEqual(u[0].params[0], 0);
  const ok = writerDb({ rowCount: 1 });
  await writers.writeDnsZones(ok, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b')] } }, QUIET);
  assert.strictEqual(ok.zoneUpdate()[0].params[0], 2, 'ON CONFLICT DO UPDATE rowCount 1 = touched, insert or update');
  assert.match(ok.zoneUpdate()[0].sql, /records_collected_at/);
});

test('writer: a record carrying a TTL stores it instead of NULL', async () => {
  const db = writerDb();
  await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a')] } }, QUIET);
  assert.strictEqual(db.upserts()[0].params[4], 300);
});

test('TTL: the batched Windows emitter and the writer use the same field name', async () => {
  reset();
  await ps.getDnsRecordsBatch(IP, KERB, zones(1));
  assert.ok(/TimeToLive=\[int\]/.test(cmdOf(calls[0])), 'emitter must name the field TimeToLive');
  assert.ok(!/[ {;]TTL=\[int\]/.test(cmdOf(calls[0])), 'emitter must not emit TTL=');
});

// ════════════════════════════════════════════════════════════════════════════
// E. Ruling 11 — the agent ingest path must NOT stamp records_collected_at
// ════════════════════════════════════════════════════════════════════════════

const fs = require('node:fs');
const path = require('node:path');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('writer: ctx.trustRecordCompleteness === false suppresses the stamp but still writes record_count', async () => {
  const db = writerDb();
  await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b')] } },
    { log() {}, warn() {}, trustRecordCompleteness: false });
  const u = db.zoneUpdate();
  assert.strictEqual(u.length, 1);
  assert.ok(!/records_collected_at/.test(u[0].sql), 'agent-supplied records are not proof of completeness');
  assert.strictEqual(u[0].params[0], 2, 'record_count is still the descriptive stored value');
  assert.strictEqual(db.upserts().length, 2, 'rows are still stored');
});

test('writer: the DEFAULT (no flag, or undefined ctx) stamps — a forgotten call site gets the safe-for-correctness behaviour', async () => {
  for (const ctx of [undefined, { log() {}, warn() {} }, { trustRecordCompleteness: true, log() {}, warn() {} }]) {
    const db = writerDb();
    await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a')] } }, ctx);
    assert.match(db.zoneUpdate()[0].sql, /records_collected_at/);
  }
});

test('call sites: central Windows path (collector.js) and protocol path (dns/sync.js) never opt out', () => {
  for (const f of ['collector/collector.js', 'collector/dns/sync.js']) {
    const t = src(f);
    assert.ok(/writeDnsZones\(/.test(t), `${f} must still call writeDnsZones`);
    assert.ok(!/trustRecordCompleteness/.test(t), `${f} must not mention the opt-out, so it stamps`);
  }
});

test('call sites: BOTH agent ingest calls in ws-server.js opt out of the stamp', () => {
  const t = src('api/ws-server.js');
  const calls = t.match(/writers\.writeDnsZones\([\s\S]*?\n\s*\}, [^)]*\)/g) || [];
  assert.strictEqual(calls.length, 2, 'expected exactly the two agent writeDnsZones calls');
  for (const c of calls) assert.match(c, /trustRecordCompleteness:\s*false/, `call lacks opt-out: ${c}`);
});

// ════════════════════════════════════════════════════════════════════════════
// F. The partial-read belt — the one live-deletion path the cap cannot catch
// ════════════════════════════════════════════════════════════════════════════
//
// getDnsRecordsBatch emits Ok=$true with whatever Get-DnsServerResourceRecord
// returned, and indexZoneBatch trusts r.Ok. A Windows DNS server that returned a
// SUBSET of a zone without a terminating error would be written as a complete
// enumeration and stamped. Eight consecutive days of that and the missing 40% ages
// past the 7-day grace and is deleted as orphaned.
//
// ⛔ The per-zone cap CANNOT catch it: measured on production the highest real orphan
// fraction is 0.889 against a 0.98 cap, and a 40% partial read moves a big zone to
// roughly 0.93 — still under. The belt therefore lives at the STAMP, not the delete.

test('belt: a collapse to under half the previous count withholds the stamp and says so', async () => {
  const db = writerDb({ prior: 1000 });
  const warns = [];
  await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b')] } },
    { log() {}, warn: (m) => warns.push(m) });
  const u = db.zoneUpdate();
  assert.strictEqual(u.length, 1);
  assert.ok(!/records_collected_at/.test(u[0].sql), 'a suspected partial read must not be stamped as complete');
  assert.strictEqual(u[0].params[0], 2, 'record_count still reports what was actually stored');
  assert.ok(warns.some(w => /p\.test/.test(w) && /1000/.test(w)), `the drop must be logged: ${JSON.stringify(warns)}`);
});

test('belt: a legitimate large deletion self-recovers on the next cycle', async () => {
  // record_count is written even when the stamp is withheld, so the lower count
  // becomes the new baseline and the following collection stamps normally.
  const first = writerDb({ prior: 1000 });
  await writers.writeDnsZones(first, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b')] } }, QUIET);
  assert.ok(!/records_collected_at/.test(first.zoneUpdate()[0].sql), 'cycle 1 withholds');
  assert.strictEqual(first.zoneUpdate()[0].params[0], 2, 'cycle 1 still lowers the baseline to 2');

  const second = writerDb({ prior: 2 });   // what cycle 1 wrote
  await writers.writeDnsZones(second, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b')] } }, QUIET);
  assert.match(second.zoneUpdate()[0].sql, /records_collected_at/, 'cycle 2 stamps against the new baseline');
});

test('belt: a zone with no prior count is never blocked', async () => {
  for (const prior of [0, null, undefined]) {
    const db = writerDb({ prior });
    await writers.writeDnsZones(db, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a')] } }, QUIET);
    assert.match(db.zoneUpdate()[0].sql, /records_collected_at/, `prior=${prior}: a first-ever collection must stamp`);
  }
});

test('belt: a verified-empty zone still stamps, and a mild drop is not a partial read', async () => {
  const empty = writerDb({ prior: 0 });
  await writers.writeDnsZones(empty, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [] } }, QUIET);
  assert.match(empty.zoneUpdate()[0].sql, /records_collected_at/, 'read-and-empty is proof, not a drop');

  // 2 of 3 is a 33% drop — ordinary churn, well inside the coarse threshold.
  const mild = writerDb({ prior: 3 });
  await writers.writeDnsZones(mild, WSERVER, { zones: [PZONE], recordsByZone: { 'p.test': [rec('a'), rec('b')] } }, QUIET);
  assert.match(mild.zoneUpdate()[0].sql, /records_collected_at/, 'a mild drop must not withhold the stamp');
});
