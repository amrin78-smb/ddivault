'use strict';
/**
 * dnsRecordDelete.js — what the result of a remote DNS-record delete MEANS.
 *
 * Pure, so the route in api/server.js and the versioned one in api/v1.js share
 * one decision. runPS() swallows every failure (WinRM, auth, timeout) into a
 * null return, so the only way to tell "the server no longer has this record"
 * from a genuine failure is for the PowerShell itself to say so: the delete
 * script catches the DNS cmdlet's record/name-does-not-exist error and prints
 * NOT_FOUND_MARKER; anything else is rethrown and surfaces as null.
 */

const DELETE_OK_MARKER = 'ok';
const NOT_FOUND_MARKER = 'DDI_RECORD_NOT_FOUND';
// Matched inside PowerShell against the caught error text. Deliberately record/name
// only: DNS_ERROR_ZONE_DOES_NOT_EXIST is NOT a missing record. No quote characters
// (it is embedded in a single-quoted PowerShell literal).
const NOT_FOUND_PATTERN = 'DNS_ERROR_(RECORD|NAME)_DOES_NOT_EXIST|The specified (DNS )?(record|name) does not exist';

/**
 * @param {string|null|undefined} raw runPS(..., returnRaw=true) output
 * @returns {{outcome:'removed'|'not_found'|'failed', ok:boolean, removeRow:boolean}}
 */
function interpretDeleteResult(raw) {
  const s = typeof raw === 'string' ? raw : '';
  if (s.includes(NOT_FOUND_MARKER)) return { outcome: 'not_found', ok: true, removeRow: true };
  if (s.trim().split(/\r?\n/).pop().trim() === DELETE_OK_MARKER) return { outcome: 'removed', ok: true, removeRow: true };
  return { outcome: 'failed', ok: false, removeRow: false };
}

module.exports = { interpretDeleteResult, DELETE_OK_MARKER, NOT_FOUND_MARKER, NOT_FOUND_PATTERN };
