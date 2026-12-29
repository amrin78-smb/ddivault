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
  const r = interpretDeleteResult('Access is denied');
  assert.strictEqual(r.outcome, 'failed', 'only a clearly recognised marker may count as success');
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
