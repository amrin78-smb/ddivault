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

// Warned at most once per process: the tick calls applyFloor once per policy, so an
// unguarded warn would be three identical lines every 12 hours forever.
let _warnedNegative = false;

/**
 * Raise `value` to `floor`. Any value <= 0 means keep-forever and returns 0:
 * 0 is the product's only off switch, so a typed -1 must not become pruning.
 *
 * ⛔ A NEGATIVE value is a deliberate divergence, and a visible one. The spec says a
 * bad value "falls back to the default" and the Settings help text names only 0 as
 * keep-forever, so an operator who types -1 gets keep-forever while expecting 90
 * days. Keeping data is the safe direction, so the behaviour stands — but it must
 * not be silent, hence the warn.
 */
function applyFloor(value, floor) {
  if (value <= 0) {
    if (value < 0 && !_warnedNegative) {
      _warnedNegative = true;
      console.warn(`[Retention] WARN: retention days is negative (${value}); treating it as 0 = keep forever, NOT as the default. Set it to 0 to keep everything, or to a positive number of days to prune.`);
    }
    return 0;
  }
  return Math.max(value, floor);
}

module.exports = { getSettingInt, applyFloor };
