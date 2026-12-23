import { describe, expect, it } from 'vitest';
import { cannibalization, contentDecay, contentGaps, ctrBaseline, lowCtr, strikingDistance } from '../../src/analysis/insights.js';
import type { AnalyticsRow } from '../../src/tools/analytics.js';

const r = (keys: string[], clicks: number, impressions: number, position: number | null): AnalyticsRow => ({
  keys,
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  position,
});

describe('strikingDistance', () => {
  const rows = [r(['near'], 5, 900, 11.4), r(['top'], 50, 800, 3), r(['far'], 0, 700, 34), r(['small'], 0, 10, 12), r(['edge'], 2, 300, 8), r(['none'], 1, 500, null)];
  it('keeps queries just off the first page with enough impressions, biggest first', () => {
    const out = strikingDistance(rows, { minPosition: 8, maxPosition: 20, minImpressions: 50 });
    expect(out.map((x) => x.query)).toEqual(['near', 'edge']);
    expect(out[0]).toEqual({ query: 'near', position: 11.4, impressions: 900, clicks: 5, ctr: 5 / 900 });
  });
});

describe('ctrBaseline', () => {
  it('pools CTR per rounded position and skips thin buckets', () => {
    const base = ctrBaseline([r(['a'], 100, 1000, 1.2), r(['b'], 50, 1000, 0.8), r(['c'], 30, 600, 3.4), r(['d'], 9, 100, 5), r(['e'], 1, 5000, 14)]);
    expect(base.get(1)).toBeCloseTo(150 / 2000, 9);
    expect(base.get(3)).toBeCloseTo(0.05, 9);
    expect(base.has(5)).toBe(false); // under 500 impressions
    expect(base.has(14)).toBe(false); // beyond the first page
  });
});

describe('lowCtr', () => {
  const o = { minImpressions: 50, ratio: 0.5 };
  it('judges a query against the other queries at its position and estimates missed clicks', () => {
    const rows = [r(['weak'], 20, 1000, 2.2), r(['fine'], 80, 1000, 1.9), r(['other'], 120, 1000, 2.4), r(['tiny'], 0, 20, 7)];
    const out = lowCtr(rows, o);
    expect(out.map((x) => x.key)).toEqual(['weak']);
    expect(out[0]).toMatchObject({ key: 'weak', position: 2.2, impressions: 1000, expectedCtr: 0.1 });
    expect(out[0]!.missedClicks).toBeCloseTo(80, 9);
  });
  it('needs at least two other queries with enough impressions at that position', () => {
    expect(lowCtr([r(['lonely'], 0, 5000, 6)], o)).toEqual([]);
    expect(lowCtr([r(['weak4'], 5, 2000, 4.1), r(['p4'], 80, 2000, 4)], o)).toEqual([]);
    expect(lowCtr([r(['weak'], 1, 1000, 3), r(['a'], 20, 200, 3), r(['b'], 20, 200, 3)], o)).toEqual([]); // others have 400 impressions
  });
  it('ignores rows where a zero would be unremarkable', () => {
    // 60 impressions at a 5% baseline is 3 expected clicks: none is ordinary luck
    expect(lowCtr([r(['fluke'], 0, 60, 3), r(['a'], 50, 1000, 3), r(['b'], 50, 1000, 3)], o)).toEqual([]);
  });
});

describe('cannibalization', () => {
  const rows = [
    r(['split', '/a'], 30, 600, 4),
    r(['split', '/b'], 10, 400, 7),
    r(['lopsided', '/a'], 50, 900, 2),
    r(['lopsided', '/c'], 1, 100, 15),
    r(['small', '/a'], 1, 10, 3),
    r(['small', '/b'], 1, 10, 4),
  ];
  it('finds queries where two pages each take a real share', () => {
    const out = cannibalization(rows, { minImpressions: 50, minShare: 0.2 });
    expect(out).toHaveLength(1);
    expect(out[0]!.query).toBe('split');
    expect(out[0]!.impressions).toBe(1000);
    expect(out[0]!.pages).toEqual([
      { page: '/a', clicks: 30, impressions: 600, share: 0.6, position: 4 },
      { page: '/b', clicks: 10, impressions: 400, share: 0.4, position: 7 },
    ]);
  });
});

describe('contentDecay', () => {
  const p1 = [r(['/falling'], 100, 0, null), r(['/bounce'], 100, 0, null), r(['/slow'], 100, 0, null), r(['/small'], 5, 0, null), r(['/vanished'], 80, 0, null)];
  const p2 = [r(['/falling'], 80, 0, null), r(['/bounce'], 60, 0, null), r(['/slow'], 95, 0, null), r(['/small'], 3, 0, null), r(['/vanished'], 40, 0, null)];
  const p3 = [r(['/falling'], 50, 0, null), r(['/bounce'], 70, 0, null), r(['/slow'], 90, 0, null), r(['/small'], 1, 0, null)];
  it('needs clicks to fall in every step, by enough, from a meaningful start', () => {
    const out = contentDecay([p1, p2, p3], { minClicks: 20, minDrop: 0.3 });
    expect(out).toEqual([
      { page: '/vanished', clicks: [80, 40, 0], drop: 1 },
      { page: '/falling', clicks: [100, 80, 50], drop: 0.5 },
    ]);
  });
  it('can require a page to be present in every period, for data cut off at the row cap', () => {
    const out = contentDecay([p1, p2, p3], { minClicks: 20, minDrop: 0.3, requirePresent: true });
    expect(out.map((x) => x.page)).toEqual(['/falling']);
  });
});

describe('contentGaps', () => {
  const rows = [
    r(['best running shoes', 'https://x.test/blog/trail-guide'], 0, 400, 32),
    r(['best running shoes', 'https://x.test/'], 0, 100, 45),
    r(['trail guide tips', 'https://x.test/blog/trail-guide'], 0, 300, 28),
    r(['ranks fine', 'https://x.test/other'], 10, 500, 6),
    r(['rare', 'https://x.test/other'], 0, 5, 50),
    r(['zapatillas montaña', 'https://x.test/blog/zapatillas-montana'], 0, 300, 40),
  ];
  it('lists demand the site ranks poorly for with a page that is about something else', () => {
    const out = contentGaps(rows, { minImpressions: 50, minPosition: 20 });
    expect(out).toEqual([{ query: 'best running shoes', impressions: 500, position: 32, page: 'https://x.test/blog/trail-guide' }]);
  });
  it('skips what it cannot test: other scripts match, and queries or URLs without a long word are left alone', () => {
    const o = { minImpressions: 50, minPosition: 20 };
    expect(contentGaps([r(['купить кроссовки', 'https://x.test/купить-кроссовки'], 0, 300, 30)], o)).toEqual([]);
    expect(contentGaps([r(['vpn mac', 'https://x.test/vpn-mac'], 0, 300, 30)], o)).toEqual([]);
    expect(contentGaps([r(['blue widgets', 'https://x.test/p/12345'], 0, 300, 30)], o)).toEqual([]);
    expect(contentGaps([r(['blue widgets', 'https://x.test/'], 0, 300, 30)], o)).toHaveLength(1);
  });
});
