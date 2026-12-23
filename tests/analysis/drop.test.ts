import { describe, expect, it } from 'vitest';
import type { Mover } from '../../src/analysis/compare.js';
import { concentration, findOnset, lossShare, lossTotals, weekdayBaseline, zeroFill } from '../../src/analysis/drop.js';

const days = (clicks: number[], start = 1) => clicks.map((c, i) => ({ date: `2026-12-${String(i + start).padStart(2, '0')}`, clicks: c }));
const mover = (key: string, clickChange: number): Mover => ({
  key,
  status: 'both',
  before: { clicks: 0, impressions: 0, ctr: 0, position: null },
  after: { clicks: 0, impressions: 0, ctr: 0, position: null },
  clickChange,
  impressionChange: 0,
  ctrChange: 0,
  positionChange: null,
});
const row = (date: string, clicks: number) => ({ keys: [date], clicks, impressions: clicks * 10, ctr: 0.1, position: 5 });

describe('zeroFill', () => {
  it('adds the days Google leaves out because nothing was shown', () => {
    const filled = zeroFill([row('2026-12-03', 7), row('2026-12-01', 5)], { startDate: '2026-12-01', endDate: '2026-12-04' });
    expect(filled).toEqual([
      { date: '2026-12-01', clicks: 5 },
      { date: '2026-12-02', clicks: 0 },
      { date: '2026-12-03', clicks: 7 },
      { date: '2026-12-04', clicks: 0 },
    ]);
  });
});

describe('weekdayBaseline', () => {
  it('averages the earlier period per weekday', () => {
    // 2026-12-01 is a Tuesday; two weeks with weak Saturdays (the 5th and 12th)
    const base = weekdayBaseline(days([100, 100, 100, 100, 40, 100, 100, 120, 100, 100, 100, 60, 100, 100]));
    expect(base('2026-12-19')).toBe(50); // a Saturday
    expect(base('2026-12-15')).toBe(110); // a Tuesday
  });
  it('falls back to the overall mean for weekdays it has not seen', () => {
    expect(weekdayBaseline(days([10, 30]))('2026-12-05')).toBe(20);
  });
});

describe('findOnset', () => {
  const o = { threshold: 0.8, minRun: 3 };
  const flat = () => 100;
  it('returns the first day of the run that stays below the baseline until the end', () => {
    expect(findOnset(days([100, 95, 70, 105, 60, 55, 50, 58]), flat, o)).toBe('2026-12-05');
  });
  it('finds nothing when clicks recovered by the end', () => {
    expect(findOnset(days([100, 60, 60, 50, 55, 70, 100]), flat, o)).toBeNull();
  });
  it('finds nothing when the final run is too short', () => {
    expect(findOnset(days([100, 100, 100, 60, 60]), flat, o)).toBeNull();
  });
  it('finds nothing in a gradual decline that stays above the threshold', () => {
    expect(findOnset(days([98, 95, 92, 90, 88, 85, 82]), flat, o)).toBeNull();
  });
  it('does not mistake an ordinary weak weekend for a drop', () => {
    const base = (date: string) => (date === '2026-12-05' || date === '2026-12-06' || date === '2026-12-07' ? 40 : 100);
    expect(findOnset(days([100, 100, 100, 100, 40, 40, 40]), base, o)).toBeNull();
  });
  it('copes with no baseline and unsorted input', () => {
    expect(findOnset(days([0, 0, 0]), () => 0, o)).toBeNull();
    expect(findOnset(days([100, 95, 70, 105, 60, 55, 50, 58]).reverse(), flat, o)).toBe('2026-12-05');
  });
});

describe('lossShare', () => {
  const movers = [mover('a', -60), mover('b', 25), mover('c', -30), mover('d', -10)];
  it('ranks the biggest losers with their share of everything that was lost', () => {
    expect(lossShare(movers, 2)).toEqual([
      { key: 'a', clickChange: -60, share: 0.6 },
      { key: 'c', clickChange: -30, share: 0.3 },
    ]);
  });
  it('never gives shares above 100% when other items grew', () => {
    const offset = [mover('a', -70), mover('b', -70), mover('c', -70), mover('d', -70), mover('up', 250)];
    expect(lossShare(offset, 10).map((s) => s.share)).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect(lossTotals(offset)).toEqual({ lost: 280, gained: 250 });
  });
  it('returns nothing when there is no loss', () => {
    expect(lossShare([mover('a', 5)], 3)).toEqual([]);
  });
});

describe('concentration', () => {
  it('is concentrated when three items explain most of the loss', () => {
    expect(concentration([{ share: 0.4 }, { share: 0.15 }, { share: 0.1 }, { share: 0.05 }])).toBe('concentrated');
    expect(concentration([{ share: 0.1 }, { share: 0.08 }, { share: 0.07 }])).toBe('broad');
  });
});
