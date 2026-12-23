import type { Ctx } from '../context.js';
import { pacificDay } from '../google/ratelimit.js';
import { addDays, PROVISIONAL_DAYS, type AnalyticsRow } from '../tools/analytics.js';
import { fetchPeriodRows, totalsOf, type BaseQuery, type Totals } from './compare.js';
import { daysIn, label, type Period } from './periods.js';

/** Final data normally trails by up to this many days. */
const FINAL_LAG_MAX = PROVISIONAL_DAYS + 1;
const RETENTION_MONTHS = 16;

/** First day whose figures Google is still counting. */
export function provisionalStart(now: Date): string {
  return addDays(pacificDay(now), -PROVISIONAL_DAYS);
}

/** Oldest day Search Console still has. */
export function retentionStart(now: Date): string {
  const d = new Date(`${pacificDay(now)}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - RETENTION_MONTHS);
  return d.toISOString().slice(0, 10);
}

/** Says from which date figures are provisional, when the period reaches that far. */
export function provisionalNote(period: Period, dataState: string, now: Date): string | null {
  const from = provisionalStart(now);
  if (dataState === 'final' || period.endDate < from) return null;
  return `Figures from ${from} onwards are provisional: Google is still counting them, so they read low and can look like a drop. End the range on ${addDays(from, -1)} or earlier to use settled days only.`;
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

export interface Comparison {
  /** The later period, shortened when final data has not reached its last days. */
  current: Period;
  earlier: Period | null;
  after: Totals;
  before: Totals | null;
  /** Rows by date, as Google returned them (days with no impressions are absent). */
  dailyAfter: AnalyticsRow[];
  dailyBefore: AnalyticsRow[];
  /** Caveats a reader needs before trusting the comparison. */
  notes: string[];
}

/**
 * Loads two periods day by day and makes them comparable: with final data,
 * days Google has not settled yet are missing from the later period, so both
 * periods are shortened by the same number of days instead of reporting the
 * gap as a drop.
 */
export async function loadComparison(ctx: Ctx, base: BaseQuery, current: Period, earlier: Period | null): Promise<Comparison> {
  const byDate: BaseQuery = { ...base, dimensions: ['date'] };
  const [a, b] = await Promise.all([fetchPeriodRows(ctx, byDate, current), earlier ? fetchPeriodRows(ctx, byDate, earlier) : null]);
  const now = ctx.now();
  const notes: string[] = [];
  let cur = current;
  let ear = earlier;
  let rowsA = a.rows;
  let rowsB = b?.rows ?? [];

  if (base.dataState === 'final' && rowsA.length > 0 && current.endDate >= provisionalStart(now)) {
    const last = rowsA.reduce((max, r) => ((r.keys[0] ?? '') > max ? (r.keys[0] ?? '') : max), '');
    const gap = last ? daysIn({ startDate: last, endDate: current.endDate }) - 1 : 0;
    if (gap > 0 && gap <= FINAL_LAG_MAX && gap < daysIn(current)) {
      cur = { startDate: current.startDate, endDate: last };
      rowsA = rowsA.filter((r) => (r.keys[0] ?? '') <= last);
      if (earlier && gap < daysIn(earlier)) {
        const end = addDays(earlier.endDate, -gap);
        ear = { startDate: earlier.startDate, endDate: end };
        rowsB = rowsB.filter((r) => (r.keys[0] ?? '') <= end);
      }
      notes.push(
        `Google's final data does not cover ${addDays(last, 1)} to ${current.endDate} yet, so ${earlier ? 'both periods were' : 'the period was'} shortened by ${gap} ${gap === 1 ? 'day' : 'days'} to compare like with like${earlier && ear ? ` (${label(ear)} against ${label(cur)})` : ''}.`,
      );
    }
  }

  if (ear) {
    if (daysIn(cur) !== daysIn(ear)) {
      notes.push(`The periods have different lengths (${daysIn(ear)} vs ${daysIn(cur)} days), so totals are not directly comparable.`);
    } else if (weekday(cur.startDate) !== weekday(ear.startDate)) {
      notes.push('The periods start on different weekdays, so they contain a different weekday mix; small differences can come from that alone.');
    }
  }
  const provisional = provisionalNote(cur, base.dataState, now);
  if (provisional) notes.push(provisional);

  return { current: cur, earlier: ear, after: totalsOf(rowsA), before: ear ? totalsOf(rowsB) : null, dailyAfter: rowsA, dailyBefore: rowsB, notes };
}
