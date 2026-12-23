import type { Ctx } from '../context.js';
import { runAnalytics, type AnalyticsQuery, type AnalyticsResult, type AnalyticsRow } from '../tools/analytics.js';
import type { Period } from './periods.js';

export const ROW_CAP = 25_000;
export const KEY_SEPARATOR = ' › ';

export interface Totals {
  clicks: number;
  impressions: number;
  ctr: number;
  /** Impression-weighted mean position; null when Google reported none. */
  position: number | null;
}

export const NO_TOTALS: Totals = { clicks: 0, impressions: 0, ctr: 0, position: null };

export function totalsOf(rows: AnalyticsRow[]): Totals {
  let clicks = 0;
  let impressions = 0;
  let weighted = 0;
  let weight = 0;
  for (const r of rows) {
    clicks += r.clicks;
    impressions += r.impressions;
    if (r.position !== null && r.impressions > 0) {
      weighted += r.position * r.impressions;
      weight += r.impressions;
    }
  }
  return { clicks, impressions, ctr: impressions > 0 ? clicks / impressions : 0, position: weight > 0 ? weighted / weight : null };
}

export interface Decomposition {
  clickChange: number;
  /** Clicks gained or lost because the page was shown more or less often. */
  fromImpressions: number;
  /** Clicks gained or lost because a different share of impressions was clicked. */
  fromCtr: number;
}

/**
 * Exact split of a click change (midpoint method):
 * Δclicks = Δimpressions × mean(CTR) + ΔCTR × mean(impressions).
 */
export function decompose(before: Totals, after: Totals): Decomposition {
  if (before.impressions === 0 || after.impressions === 0) {
    // A period that was never shown has no CTR, so nothing can be credited to it.
    return { clickChange: after.clicks - before.clicks, fromImpressions: after.clicks - before.clicks, fromCtr: 0 };
  }
  return {
    clickChange: after.clicks - before.clicks,
    fromImpressions: (after.impressions - before.impressions) * ((after.ctr + before.ctr) / 2),
    fromCtr: (after.ctr - before.ctr) * ((after.impressions + before.impressions) / 2),
  };
}

export interface Mover {
  key: string;
  /** new: only in the later period. lost: only in the earlier one. */
  status: 'new' | 'lost' | 'both';
  before: Totals;
  after: Totals;
  clickChange: number;
  impressionChange: number;
  ctrChange: number;
  /** Positive means it ranks lower than before. Null unless both periods have a position. */
  positionChange: number | null;
}

const asTotals = (r: AnalyticsRow): Totals => ({ clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position });

/** Below this in both clicks and impressions, a period is too small to tell change from noise. */
export const LOW_VOLUME = { clicks: 50, impressions: 1000 };
/** A period needs this many impressions before its CTR means anything. */
export const MIN_SPLIT_IMPRESSIONS = 100;

export function isLowVolume(t: Totals): boolean {
  return t.clicks < LOW_VOLUME.clicks && t.impressions < LOW_VOLUME.impressions;
}

/**
 * Full outer join of two periods on the row keys. When a period's rows were
 * cut off at the row cap, an item missing from it is not "new" or "lost" —
 * it may simply sit below the cut — so it is left out.
 */
export function joinPeriods(
  before: AnalyticsRow[],
  after: AnalyticsRow[],
  cut: { beforeTruncated?: boolean; afterTruncated?: boolean } = {},
): Mover[] {
  const keyOf = (r: AnalyticsRow) => r.keys.join(KEY_SEPARATOR);
  const earlier = new Map(before.map((r) => [keyOf(r), r]));
  const later = new Map(after.map((r) => [keyOf(r), r]));
  const movers: Mover[] = [];
  for (const key of new Set([...earlier.keys(), ...later.keys()])) {
    const b = earlier.get(key);
    const a = later.get(key);
    if ((!b && cut.beforeTruncated) || (!a && cut.afterTruncated)) continue;
    const bt = b ? asTotals(b) : NO_TOTALS;
    const at = a ? asTotals(a) : NO_TOTALS;
    movers.push({
      key,
      status: b && a ? 'both' : a ? 'new' : 'lost',
      before: bt,
      after: at,
      clickChange: at.clicks - bt.clicks,
      impressionChange: at.impressions - bt.impressions,
      ctrChange: at.ctr - bt.ctr,
      positionChange: bt.position !== null && at.position !== null ? at.position - bt.position : null,
    });
  }
  return movers;
}

export type BaseQuery = Omit<AnalyticsQuery, 'startDate' | 'endDate' | 'rowLimit' | 'startRow' | 'fetchAll' | 'maxRows'>;

/** One request for a period: the top rows by clicks, up to the cap. */
export function fetchPeriodRows(ctx: Ctx, base: BaseQuery, period: Period, rowLimit: number = ROW_CAP): Promise<AnalyticsResult> {
  return runAnalytics({ ...base, ...period, rowLimit, startRow: 0, fetchAll: false, maxRows: rowLimit }, ctx);
}

/** Property totals for a period, including queries Google anonymises in row data. */
export async function fetchTotals(ctx: Ctx, base: BaseQuery, period: Period): Promise<Totals> {
  const res = await fetchPeriodRows(ctx, { ...base, dimensions: [] }, period, 1);
  return totalsOf(res.rows);
}
