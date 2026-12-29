// Pure sorting for the Reports preview table (no React, so it is unit-testable).
export type SortDir = 'asc' | 'desc';

// Only treat a cell as a number when the WHOLE cell is one - parseFloat would
// read "192.168.1.5" as 192.168 and mis-sort IPs/CIDRs/dates by prefix.
function toNum(v: unknown): number {
  const s = String(v ?? '').trim();
  return s !== '' && !isNaN(Number(s)) ? Number(s) : NaN;
}

// Numeric-ness is a property of the COLUMN, decided from the cells that are
// numeric: at least one numeric cell, and every other cell is numeric or a
// not-available placeholder (blank, or a single non-alphanumeric glyph such as
// '—'). One placeholder must not demote the whole column to lexical order.
export function isNumericColumn(values: unknown[]): boolean {
  let numeric = 0;
  for (const v of values) {
    if (Number.isFinite(toNum(v))) { numeric++; continue; }
    const s = String(v ?? '').trim();
    if (s === '' || /^[^\p{L}\p{N}]{1,3}$/u.test(s)) continue;
    return false;
  }
  return numeric > 0;
}

export function sortReportRows<T extends Record<string, unknown>>(rows: T[], key: string, dir: SortDir): T[] {
  const numericCol = isNumericColumn(rows.map(r => r[key]));
  const sign = dir === 'asc' ? 1 : -1;
  return rows.slice().sort((a, b) => {
    if (numericCol) {
      const an = toNum(a[key]);
      const bn = toNum(b[key]);
      const aNA = !Number.isFinite(an);
      const bNA = !Number.isFinite(bn);
      // Not-available sorts last in BOTH directions, so no sign flip here.
      if (aNA || bNA) return aNA === bNA ? 0 : aNA ? 1 : -1;
      return sign * (an - bn);
    }
    const as = String(a[key] ?? '').trim();
    const bs = String(b[key] ?? '').trim();
    return sign * as.localeCompare(bs, undefined, { numeric: true });
  });
}
