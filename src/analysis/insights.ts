import type { AnalyticsRow } from '../tools/analytics.js';

/** Buckets with fewer impressions than this are too thin to be a baseline. */
export const BASELINE_MIN_IMPRESSIONS = 500;
const FIRST_PAGE = 10;

export interface StrikingQuery {
  query: string;
  position: number;
  impressions: number;
  clicks: number;
  ctr: number;
}

/** Queries ranking just off (or at the bottom of) the first page, with real demand. */
export function strikingDistance(
  queryRows: AnalyticsRow[],
  o: { minPosition: number; maxPosition: number; minImpressions: number },
): StrikingQuery[] {
  return queryRows
    .filter((r) => r.position !== null && r.position >= o.minPosition && r.position <= o.maxPosition && r.impressions >= o.minImpressions)
    .map((r) => ({ query: r.keys[0] ?? '', position: r.position as number, impressions: r.impressions, clicks: r.clicks, ctr: r.ctr }))
    .sort((a, b) => b.impressions - a.impressions);
}

/**
 * The property's own CTR at each first-page position: clicks over
 * impressions pooled across all rows that round to that position.
 */
export function ctrBaseline(queryRows: AnalyticsRow[]): Map<number, number> {
  const pooled = new Map<number, { clicks: number; impressions: number }>();
  for (const r of queryRows) {
    if (r.position === null) continue;
    const bucket = Math.max(1, Math.round(r.position));
    if (bucket > FIRST_PAGE) continue;
    const p = pooled.get(bucket) ?? { clicks: 0, impressions: 0 };
    p.clicks += r.clicks;
    p.impressions += r.impressions;
    pooled.set(bucket, p);
  }
  const baseline = new Map<number, number>();
  for (const [bucket, p] of pooled) {
    if (p.impressions >= BASELINE_MIN_IMPRESSIONS) baseline.set(bucket, p.clicks / p.impressions);
  }
  return baseline;
}

export interface LowCtrRow {
  key: string;
  position: number;
  impressions: number;
  ctr: number;
  /** The property's own pooled CTR at this position. */
  expectedCtr: number;
  /** impressions × (expected − actual): an estimate against the site's own average. */
  missedClicks: number;
}

export function lowCtr(rows: AnalyticsRow[], baseline: Map<number, number>, o: { minImpressions: number; ratio: number }): LowCtrRow[] {
  const out: LowCtrRow[] = [];
  for (const r of rows) {
    if (r.position === null || r.impressions < o.minImpressions) continue;
    const expectedCtr = baseline.get(Math.max(1, Math.round(r.position)));
    if (expectedCtr === undefined || r.ctr >= expectedCtr * o.ratio) continue;
    out.push({
      key: r.keys[0] ?? '',
      position: r.position,
      impressions: r.impressions,
      ctr: r.ctr,
      expectedCtr,
      missedClicks: r.impressions * (expectedCtr - r.ctr),
    });
  }
  return out.sort((a, b) => b.missedClicks - a.missedClicks);
}

export interface CannibalizedQuery {
  query: string;
  impressions: number;
  pages: Array<{ page: string; clicks: number; impressions: number; share: number; position: number | null }>;
}

/** Queries where at least two pages each take a meaningful share of the impressions. Rows are [query, page]. */
export function cannibalization(queryPageRows: AnalyticsRow[], o: { minImpressions: number; minShare: number }): CannibalizedQuery[] {
  const byQuery = new Map<string, AnalyticsRow[]>();
  for (const r of queryPageRows) {
    const q = r.keys[0] ?? '';
    const list = byQuery.get(q);
    if (list) list.push(r);
    else byQuery.set(q, [r]);
  }
  const out: CannibalizedQuery[] = [];
  for (const [query, rows] of byQuery) {
    const impressions = rows.reduce((s, r) => s + r.impressions, 0);
    if (impressions < o.minImpressions) continue;
    const pages = rows
      .map((r) => ({ page: r.keys[1] ?? '', clicks: r.clicks, impressions: r.impressions, share: r.impressions / impressions, position: r.position }))
      .filter((p) => p.share >= o.minShare)
      .sort((a, b) => b.impressions - a.impressions);
    if (pages.length >= 2) out.push({ query, impressions, pages });
  }
  return out.sort((a, b) => b.impressions - a.impressions);
}

export interface DecayingPage {
  page: string;
  /** Clicks per period, oldest first. */
  clicks: number[];
  /** Share of the first period's clicks that is gone, 0..1. */
  drop: number;
}

/** Pages whose clicks fell in every consecutive period. `periods` is oldest first. */
export function contentDecay(periods: AnalyticsRow[][], o: { minClicks: number; minDrop: number }): DecayingPage[] {
  const [first, ...rest] = periods;
  if (!first || rest.length === 0) return [];
  const later = rest.map((rows) => new Map(rows.map((r) => [r.keys[0] ?? '', r.clicks])));
  const out: DecayingPage[] = [];
  for (const r of first) {
    if (r.clicks < o.minClicks) continue;
    const page = r.keys[0] ?? '';
    const clicks = [r.clicks, ...later.map((m) => m.get(page) ?? 0)];
    const falling = clicks.every((c, i) => i === 0 || c < clicks[i - 1]!);
    const drop = (clicks[0]! - clicks[clicks.length - 1]!) / clicks[0]!;
    if (falling && drop >= o.minDrop) out.push({ page, clicks, drop });
  }
  return out.sort((a, b) => b.clicks[0]! - b.clicks[b.clicks.length - 1]! - (a.clicks[0]! - a.clicks[a.clicks.length - 1]!));
}

export interface ContentGap {
  query: string;
  impressions: number;
  /** Position of the best-ranking page. */
  position: number;
  page: string;
}

const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function pathOf(url: string): string {
  try {
    return plain(decodeURIComponent(new URL(url).pathname));
  } catch {
    return plain(url);
  }
}

/**
 * Heuristic: queries with demand whose best page ranks beyond `minPosition`
 * and whose URL path shares no word of four or more letters with the query —
 * a sign the site ranks by accident, with no page written for that need.
 */
export function contentGaps(queryPageRows: AnalyticsRow[], o: { minImpressions: number; minPosition: number }): ContentGap[] {
  const byQuery = new Map<string, { impressions: number; best: AnalyticsRow | undefined }>();
  for (const r of queryPageRows) {
    const q = r.keys[0] ?? '';
    const entry = byQuery.get(q) ?? { impressions: 0, best: undefined };
    entry.impressions += r.impressions;
    if (r.position !== null && (entry.best === undefined || r.position < (entry.best.position as number))) entry.best = r;
    byQuery.set(q, entry);
  }
  const out: ContentGap[] = [];
  for (const [query, { impressions, best }] of byQuery) {
    if (!best || impressions < o.minImpressions || (best.position as number) <= o.minPosition) continue;
    const page = best.keys[1] ?? '';
    const path = pathOf(page);
    const words = plain(query).split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
    if (words.some((w) => path.includes(w))) continue;
    out.push({ query, impressions, position: best.position as number, page });
  }
  return out.sort((a, b) => b.impressions - a.impressions);
}
