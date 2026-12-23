import { addDays, type AnalyticsRow } from '../tools/analytics.js';
import { daysIn, type Period } from './periods.js';

export type Granularity = 'day' | 'week' | 'month';
export type Metric = 'clicks' | 'impressions' | 'ctr' | 'position';

export interface Point {
  /** First and last day of the bucket that fall inside the requested range. */
  start: string;
  end: string;
  clicks: number;
  impressions: number;
  /** Null when nothing was shown, so there is no ratio to report. */
  ctr: number | null;
  /** Average position weighted by impressions. Null without impressions. */
  position: number | null;
  /** The range covers only part of this week or month, so its totals are not comparable with full ones. */
  partial: boolean;
}

const weekdayMondayFirst = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;

function bucketBounds(date: string, granularity: Granularity): { first: string; last: string } {
  if (granularity === 'day') return { first: date, last: date };
  if (granularity === 'week') {
    const first = addDays(date, -weekdayMondayFirst(date));
    return { first, last: addDays(first, 6) };
  }
  const [y, m] = date.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { first: `${date.slice(0, 7)}-01`, last: `${date.slice(0, 7)}-${String(lastDay).padStart(2, '0')}` };
}

/** Rows grouped by date, turned into one point per day, week (Monday first) or calendar month. */
export function buildSeries(dateRows: AnalyticsRow[], period: Period, granularity: Granularity): Point[] {
  const byDate = new Map(dateRows.map((r) => [r.keys[0] ?? '', r]));
  const points: Point[] = [];
  const weight: number[] = [];
  let currentKey = '';
  for (let i = 0; i < Math.max(0, daysIn(period)); i++) {
    const date = addDays(period.startDate, i);
    const bounds = bucketBounds(date, granularity);
    if (bounds.first !== currentKey) {
      currentKey = bounds.first;
      const end = bounds.last < period.endDate ? bounds.last : period.endDate;
      points.push({ start: date, end, clicks: 0, impressions: 0, ctr: null, position: null, partial: date !== bounds.first || end !== bounds.last });
      weight.push(0);
    }
    const row = byDate.get(date);
    if (!row) continue;
    const point = points[points.length - 1]!;
    point.clicks += row.clicks;
    point.impressions += row.impressions;
    if (typeof row.position === 'number' && row.impressions > 0) weight[weight.length - 1]! += row.position * row.impressions;
    else if (row.impressions > 0) weight[weight.length - 1] = Number.NaN;
  }
  points.forEach((p, i) => {
    if (p.impressions > 0) {
      p.ctr = p.clicks / p.impressions;
      p.position = Number.isNaN(weight[i]!) ? null : weight[i]! / p.impressions;
    }
  });
  return points;
}

/** Days up to about six weeks, weeks up to about six months, then months. */
export function autoGranularity(days: number): Granularity {
  if (days <= 45) return 'day';
  if (days <= 200) return 'week';
  return 'month';
}

export function metricValue(point: Point, metric: Metric): number | null {
  return point[metric];
}

export function formatMetric(value: number | null, metric: Metric): string {
  if (value === null) return '–';
  if (metric === 'ctr') return `${(value * 100).toFixed(1)}%`;
  if (metric === 'position') return value.toFixed(1);
  return Math.round(value).toLocaleString('en-US');
}

export function pointLabel(point: Point, granularity: Granularity): string {
  return granularity === 'month' ? point.start.slice(0, 7) : point.start;
}

/**
 * A horizontal bar per point, scaled to the largest value. Text only, so it
 * reads the same in every client. Partial buckets carry a trailing "*".
 */
export function barChart(points: Point[], metric: Metric, width = 30, granularity: Granularity = 'day'): string {
  const max = Math.max(0, ...points.map((p) => metricValue(p, metric) ?? 0));
  return points
    .map((p) => {
      const value = metricValue(p, metric);
      let bar = '';
      if (value !== null && value > 0 && max > 0) {
        const cells = Math.round((value / max) * width);
        bar = cells === 0 ? '▏' : '█'.repeat(cells);
      }
      return `${pointLabel(p, granularity)}  ${bar} ${formatMetric(value, metric)}${p.partial ? ' *' : ''}`;
    })
    .join('\n');
}
