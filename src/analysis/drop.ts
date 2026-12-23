import type { AnalyticsRow } from '../tools/analytics.js';
import { addDays } from '../tools/analytics.js';
import type { Mover } from './compare.js';
import { daysIn, type Period } from './periods.js';

export interface DayClicks {
  date: string;
  clicks: number;
}

/** One entry per day of the period; Google omits days on which nothing was shown. */
export function zeroFill(dateRows: AnalyticsRow[], period: Period): DayClicks[] {
  const byDate = new Map(dateRows.map((r) => [r.keys[0] ?? '', r.clicks]));
  return Array.from({ length: Math.max(0, daysIn(period)) }, (_, i) => {
    const date = addDays(period.startDate, i);
    return { date, clicks: byDate.get(date) ?? 0 };
  });
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/**
 * Expected clicks for a date: the earlier period's mean for that weekday,
 * so an ordinary weak weekend is not read as a drop. Weekdays the earlier
 * period does not contain fall back to its overall daily mean.
 */
export function weekdayBaseline(earlier: DayClicks[]): (date: string) => number {
  const sums = new Array<number>(7).fill(0);
  const counts = new Array<number>(7).fill(0);
  let total = 0;
  for (const d of earlier) {
    sums[weekday(d.date)]! += d.clicks;
    counts[weekday(d.date)]! += 1;
    total += d.clicks;
  }
  const overall = earlier.length > 0 ? total / earlier.length : 0;
  return (date) => (counts[weekday(date)]! > 0 ? sums[weekday(date)]! / counts[weekday(date)]! : overall);
}

/**
 * First day of the run of days that stay below `baseline × threshold`
 * through to the end of the series. Null when that final run is shorter
 * than `minRun` — the decline is gradual, uneven, or has recovered.
 */
export function findOnset(
  daily: DayClicks[],
  baselineFor: (date: string) => number,
  o: { threshold: number; minRun: number },
): string | null {
  const series = [...daily].sort((a, b) => a.date.localeCompare(b.date));
  let start = series.length;
  while (start > 0) {
    const day = series[start - 1]!;
    const baseline = baselineFor(day.date);
    if (baseline <= 0 || day.clicks >= baseline * o.threshold) break;
    start--;
  }
  return series.length - start >= o.minRun ? series[start]!.date : null;
}

export interface LossShare {
  key: string;
  clickChange: number;
  /** Part of all clicks lost by losing items that this one accounts for, 0..1. */
  share: number;
}

/** Clicks lost by the items that fell, and clicks gained by the ones that grew. */
export function lossTotals(movers: Mover[]): { lost: number; gained: number } {
  let lost = 0;
  let gained = 0;
  for (const m of movers) {
    if (m.clickChange < 0) lost -= m.clickChange;
    else gained += m.clickChange;
  }
  return { lost, gained };
}

/** The `top` items that lost the most clicks, with their share of everything lost. */
export function lossShare(movers: Mover[], top: number): LossShare[] {
  const { lost } = lossTotals(movers);
  if (lost <= 0) return [];
  return movers
    .filter((m) => m.clickChange < 0)
    .sort((a, b) => a.clickChange - b.clickChange)
    .slice(0, top)
    .map((m) => ({ key: m.key, clickChange: m.clickChange, share: -m.clickChange / lost }));
}

/** Whether three items explain most of the loss. Pass every losing item, worst first. */
export function concentration(shares: Array<{ share: number }>): 'concentrated' | 'broad' {
  return topShare(shares, 3) >= 0.6 ? 'concentrated' : 'broad';
}

export function topShare(shares: Array<{ share: number }>, n: number): number {
  return shares.slice(0, n).reduce((s, x) => s + x.share, 0);
}
