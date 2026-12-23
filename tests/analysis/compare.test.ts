import { describe, expect, it } from 'vitest';
import { decompose, joinPeriods, totalsOf } from '../../src/analysis/compare.js';
import { daysIn, previousPeriod, yearBefore } from '../../src/analysis/periods.js';
import type { AnalyticsRow } from '../../src/tools/analytics.js';

const r = (key: string, clicks: number, impressions: number, position: number | null = null): AnalyticsRow => ({
  keys: [key],
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  position,
});

describe('periods', () => {
  const p = { startDate: '2026-12-01', endDate: '2026-12-28' };
  it('counts days inclusively', () => expect(daysIn(p)).toBe(28));
  it('finds the period of equal length just before', () => {
    expect(previousPeriod(p)).toEqual({ startDate: '2026-11-03', endDate: '2026-11-30' });
  });
  it('shifts a year back by 52 weeks to keep weekdays aligned', () => {
    expect(yearBefore(p)).toEqual({ startDate: '2025-12-02', endDate: '2025-12-29' });
  });
});

describe('totalsOf', () => {
  it('sums and weights position by impressions', () => {
    const t = totalsOf([r('a', 10, 100, 2), r('b', 0, 300, 10)]);
    expect(t).toEqual({ clicks: 10, impressions: 400, ctr: 0.025, position: 8 });
  });
  it('has no position when no row has one, and a zero CTR without impressions', () => {
    expect(totalsOf([r('a', 0, 0)])).toEqual({ clicks: 0, impressions: 0, ctr: 0, position: null });
    expect(totalsOf([])).toEqual({ clicks: 0, impressions: 0, ctr: 0, position: null });
  });
});

describe('decompose', () => {
  it('splits the click change exactly between impressions and CTR', () => {
    const before = { clicks: 50, impressions: 1000, ctr: 0.05, position: 5 };
    const after = { clicks: 32, impressions: 800, ctr: 0.04, position: 6 };
    const d = decompose(before, after);
    expect(d.clickChange).toBe(-18);
    expect(d.fromImpressions).toBeCloseTo(-9, 9);
    expect(d.fromCtr).toBeCloseTo(-9, 9);
    expect(d.fromImpressions + d.fromCtr).toBeCloseTo(d.clickChange, 9);
  });
  it('attributes everything to impressions when a period had none, since CTR is undefined there', () => {
    const none = { clicks: 0, impressions: 0, ctr: 0, position: null };
    const up = decompose(none, { clicks: 20, impressions: 400, ctr: 0.05, position: 3 });
    expect(up.fromImpressions).toBe(20);
    expect(up.fromCtr).toBe(0);
    const down = decompose({ clicks: 250, impressions: 5000, ctr: 0.05, position: 3 }, none);
    expect(down.fromImpressions).toBe(-250);
    expect(down.fromCtr).toBe(0);
  });
});

describe('joinPeriods', () => {
  it('keeps items that exist in only one period', () => {
    const movers = joinPeriods([r('old', 30, 300, 4), r('both', 10, 100, 5)], [r('both', 25, 200, 3), r('fresh', 7, 70, 9)]);
    const by = Object.fromEntries(movers.map((m) => [m.key, m]));
    expect(by.old).toMatchObject({ status: 'lost', clickChange: -30, after: { clicks: 0, impressions: 0 } });
    expect(by.fresh).toMatchObject({ status: 'new', clickChange: 7, before: { clicks: 0 } });
    expect(by.both).toMatchObject({ status: 'both', clickChange: 15, impressionChange: 100, positionChange: -2 });
    expect(by.both!.ctrChange).toBeCloseTo(0.125 - 0.1, 9);
    expect(by.fresh!.positionChange).toBeNull();
  });
  it('joins multi-dimension keys', () => {
    const before: AnalyticsRow[] = [{ keys: ['q', '/p'], clicks: 1, impressions: 2, ctr: 0.5, position: 1 }];
    expect(joinPeriods(before, [])[0]!.key).toBe('q › /p');
  });
  it('leaves out items missing from a period whose rows were cut off, because their change is unknown', () => {
    const before = [r('old', 30, 300, 4), r('both', 10, 100, 5)];
    const after = [r('both', 25, 200, 3), r('fresh', 7, 70, 9)];
    expect(joinPeriods(before, after, { afterTruncated: true }).map((m) => m.key).sort()).toEqual(['both', 'fresh']);
    expect(joinPeriods(before, after, { beforeTruncated: true }).map((m) => m.key).sort()).toEqual(['both', 'old']);
  });
});
