'use strict';
/**
 * dnsRecordDelete.test.js — what a PowerShell DNS-record delete result MEANS.
 *
 * A record the DNS server no longer has used to make the delete route return
 * 500/502 and leave the dns_records row behind forever. The decision is a pure
 * function so the route in api/server.js and the versioned route in api/v1.js
 * share it and cannot diverge.
 *
 * Run: node --test tests/dnsRecordDelete.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildRemoveDnsRecordScript } = require('../collector/powershellRunner');
const { interpretDeleteResult, NOT_FOUND_MARKER, DELETE_OK_MARKER, NOT_FOUND_PATTERN } = require('../collector/dnsRecordDelete');

test('delete: a record the DNS server no longer has is a success, not a 500', () => {
  const r = interpretDeleteResult(NOT_FOUND_MARKER);
  assert.strictEqual(r.outcome, 'not_found', 'the not-found marker must be recognised');
  assert.strictEqual(r.removeRow, true, 'the local row must be removed for a record already gone');
  assert.strictEqual(r.ok, true, 'not-found must be reported to the caller as success');
});

test('delete: a normal successful delete removes the row', () => {
  const r = interpretDeleteResult(DELETE_OK_MARKER);
  assert.strictEqual(r.outcome, 'removed', 'ok output is a removal');
  assert.strictEqual(r.removeRow && r.ok, true, 'row removed and success reported');
});

test('delete: a genuine WinRM failure is still an error', () => {
  for (const raw of [null, undefined, '', '   ']) {
    const r = interpretDeleteResult(raw);
    assert.strictEqual(r.outcome, 'failed', `${JSON.stringify(raw)} (runPS returns null on any WinRM/auth error) must fail`);
    assert.strictEqual(r.ok, false, 'a failure must not be reported as success');
    assert.strictEqual(r.removeRow, false, 'a failure must NOT delete the local row');
  }
});

test('delete: unrecognised output is a failure, never silently a success', () => {
  const r = interpretDeleteResult('token ok then error');
  assert.strictEqual(r.outcome, 'failed', 'ok must be the LAST line, not merely present; only a clearly recognised marker may count as success');
  assert.strictEqual(r.removeRow, false, 'row must survive an unrecognised result');
});

test('delete: the not-found pattern matches record/name absence but not zone, auth or network errors', () => {
  const p = new RegExp(NOT_FOUND_PATTERN, 'i');
  assert.ok(p.test('DNS_ERROR_RECORD_DOES_NOT_EXIST'), 'record-missing code');
  assert.ok(p.test('DNS_ERROR_NAME_DOES_NOT_EXIST'), 'name-missing code');
  assert.ok(!p.test('DNS_ERROR_ZONE_DOES_NOT_EXIST'), 'a missing ZONE is not a missing record');
  assert.ok(!p.test('Access is denied'), 'auth failure must not match');
  assert.ok(!p.test('WinRM cannot process the request'), 'transport failure must not match');
});

test('delete: the generated script catches not-found on the error MESSAGE/ID, never the script-echoing ErrorRecord text, and rethrows the rest', () => {
  for (const type of ['A', 'CNAME', 'TXT']) {
    const sc = buildRemoveDnsRecordScript('example.test', 'host1', type, '10.0.0.1');
    assert.ok(/\btry \{/.test(sc) && /\} catch \{/.test(sc), `${type}: must wrap the delete in try/catch`);
    assert.ok(sc.includes('$_.Exception.Message') && sc.includes('$_.FullyQualifiedErrorId'), `${type}: must match on the message and error id`);
    assert.ok(!sc.includes('Out-String'), `${type}: must not match on Out-String, which echoes the interpolated script text (a record NAMED like the error code would match)`);
    assert.ok(sc.includes(NOT_FOUND_PATTERN), `${type}: must use the shared not-found pattern`);
    assert.ok(sc.includes(`Write-Output '${NOT_FOUND_MARKER}'`), `${type}: must emit the not-found marker`);
    assert.ok(/else \{ throw \}/.test(sc), `${type}: anything that is not a recognised not-found must be rethrown`);
    assert.ok(sc.includes(`Write-Output '${DELETE_OK_MARKER}'`), `${type}: must still emit ok on success`);
  }
});

test('delete: a hostile record name cannot reach the match expression', () => {
  const sc = buildRemoveDnsRecordScript('example.test', 'DNS_ERROR_NAME_DOES_NOT_EXIST', 'A', '10.0.0.1');
  const catchPart = sc.slice(sc.indexOf('} catch {'));
  assert.ok(!catchPart.includes('DNS_ERROR_NAME_DOES_NOT_EXIST\''), 'the record name is interpolated only before the catch block');
});

// ---------------------------------------------------------------------------
// The CLASS fix: no caller may take the lossy boolean form of the delete
// ---------------------------------------------------------------------------
const fs = require('node:fs');
const path = require('node:path');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('delete: EVERY route that deletes a DNS record reads the outcome, never a boolean', () => {
  // ⛔ The stale-records cleanup route was missed by the first pass and is the
  // likeliest call site of all: stale records are exactly the ones Windows
  // scavenging has probably already removed, so `not_found` -> false -> `failed`
  // gave an operator "deleted: 0, failed: 40" and a list that never shrank.
  for (const f of ['api/server.js', 'api/v1.js']) {
    const t = src(f);
    const bare = t.match(/removeDnsRecord\s*\(/g) || [];
    assert.strictEqual(bare.length, 0, `${f} must not call the boolean removeDnsRecord(); use removeDnsRecordOutcome()`);
    assert.ok(/removeDnsRecordOutcome\s*\(/.test(t), `${f} must call removeDnsRecordOutcome()`);
  }
});

test('delete: the boolean wrapper is gone from the runner, so it cannot be picked up again', () => {
  const t = src('collector/powershellRunner.js');
  assert.ok(!/async function removeDnsRecord\s*\(/.test(t), 'the lossy boolean wrapper must not exist');
  assert.ok(/async function removeDnsRecordOutcome\s*\(/.test(t), 'the outcome form is the only one');
  assert.ok(!/^\s*removeDnsRecord,\s*$/m.test(t), 'and it must not be exported');
});

test('delete: the stale-records cleanup counts an already-absent record as deleted', () => {
  const t = src('api/server.js');
  const route = t.slice(t.indexOf("'/api/dns/stale-records/cleanup'"));
  const body = route.slice(0, route.indexOf('\n});'));
  assert.ok(/removeDnsRecordOutcome/.test(body), 'the cleanup route must use the shared outcome helper');
  assert.ok(/\.ok\b/.test(body), 'and branch on .ok, which is true for both removed and not_found');
  assert.ok(!/outcome\s*===\s*'removed'/.test(body), 'not-found must not be excluded from success');
});
