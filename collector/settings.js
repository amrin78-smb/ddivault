'use strict';
/**
 * Integer app-setting reader with a floor, used by the retention policies.
 *
 * NOTE: collector/anomalyDetector.js has a private, unexported equivalent
 * (getSettingInt). It is deliberately left alone: consolidating the two would
 * put the alerting path in the blast radius of the retention change.
 */

/** Read an integer app setting; returns `def` on no row, non-numeric value, or any error. Never throws. */
async function getSettingInt(db, key, def) {
  try {
    const r = await db.query(`SELECT value FROM app_settings WHERE key = $1 LIMIT 1`, [key]);
    if (r.rows.length === 0) return def;
    const n = parseInt(r.rows[0].value, 10);
    return Number.isFinite(n) ? n : def;
  } catch (_) {
    return def;
  }
}

/**
 * Raise `value` to `floor`. Any value <= 0 means keep-forever and returns 0:
 * 0 is the product's only off switch, so a typed -1 must not become pruning.
 */
function applyFloor(value, floor) {
  if (value <= 0) return 0;
  return Math.max(value, floor);
}

module.exports = { getSettingInt, applyFloor };
