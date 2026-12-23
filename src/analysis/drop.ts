import type { Mover } from './compare.js';

/**
 * First day of the first run of at least `minRun` consecutive days whose
 * clicks are below `baseline × threshold`. Null when the decline is gradual
 * or there is no baseline.
 */
export function findOnset(
  daily: Array<{ date: string; clicks: number }>,
  baseline: number,
  o: { threshold: number; minRun: number },
): string | null {
  if (baseline <= 0) return null;
  const floor = baseline * o.threshold;
  let runStart = -1;
  for (let i = 0; i < daily.length; i++) {
    if (daily[i]!.clicks < floor) {
      if (runStart < 0) runStart = i;
      if (i - runStart + 1 >= o.minRun) return daily[runStart]!.date;
    } else {
      runStart = -1;
    }
  }
  return null;
}

export interface LossShare {
  key: string;
  clickChange: number;
  /** Part of the total click loss this item accounts for, 0..1 (can exceed 1 when others grew). */
  share: number;
}

/** The `top` items that lost the most clicks, with their share of the total loss. */
export function lossShare(movers: Mover[], totalLoss: number, top: number): LossShare[] {
  if (totalLoss <= 0) return [];
  return movers
    .filter((m) => m.clickChange < 0)
    .sort((a, b) => a.clickChange - b.clickChange)
    .slice(0, top)
    .map((m) => ({ key: m.key, clickChange: m.clickChange, share: -m.clickChange / totalLoss }));
}

/** Whether a handful of items explain most of the loss. */
export function concentration(shares: Array<{ share: number }>): 'concentrated' | 'broad' {
  const top3 = shares.slice(0, 3).reduce((s, x) => s + x.share, 0);
  return top3 >= 0.6 ? 'concentrated' : 'broad';
}
