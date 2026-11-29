// Fitting log table columns into a narrow table.
//
// Shrinking every column by the same factor cuts timestamps, levels and ids
// in half while the message column still has room to give. Instead the widest
// columns give up space first: every column wider than a common cap is cut to
// that cap, and short columns keep the width their content needs.

/** A long column is never cut below this, so a few words stay readable. */
export const WIDE_COLUMN_FLOOR = 200;
/** Cap used when the columns cannot fit at all and the table scrolls. */
const SCROLL_CAP = 320;

/**
 * Widths for `columns` that fit `available` px where possible. `content` is
 * the width each column needs to show its content in full. When even the
 * floor does not fit, long columns are capped and the table scrolls sideways.
 */
export function shrinkColumnsToFit(
  content: Record<string, number>,
  columns: string[],
  available: number
): Record<string, number> {
  const out: Record<string, number> = {};
  const total = (cap: number) => columns.reduce((sum, c) => sum + Math.min(content[c], cap), 0);
  const widest = columns.reduce((max, c) => Math.max(max, content[c]), 0);
  if (total(widest) <= available) {
    columns.forEach((c) => (out[c] = content[c]));
    return out;
  }
  let cap = SCROLL_CAP;
  if (total(WIDE_COLUMN_FLOOR) <= available) {
    let lo = WIDE_COLUMN_FLOOR;
    let hi = widest;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (total(mid) <= available) lo = mid;
      else hi = mid;
    }
    cap = lo;
  }
  columns.forEach((c) => (out[c] = Math.min(content[c], cap)));
  return out;
}
