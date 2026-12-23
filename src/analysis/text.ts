import { int, pct } from '../format.js';

/** "+1,234" / "-56" / "0". */
export function signed(n: number): string {
  const rounded = Math.round(n) || 0; // never "-0"
  return rounded > 0 ? `+${int(rounded)}` : int(rounded);
}

/** Percent change with one decimal; "new" when growing from zero, null when both are zero. */
export function pctChange(before: number, after: number): string | null {
  if (before === 0) return after === 0 ? null : 'new';
  const v = ((after - before) / before) * 100;
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
}

export function pos(p: number | null): string | null {
  return p === null ? null : p.toFixed(1);
}

export function signedPos(p: number | null): string | null {
  return p === null ? null : `${p > 0 ? '+' : ''}${p.toFixed(1)}`;
}

/** CTR difference in percentage points. */
export function points(delta: number): string {
  const v = delta * 100;
  return `${v > 0 ? '+' : ''}${v.toFixed(2)} pts`;
}

export { int, pct };
