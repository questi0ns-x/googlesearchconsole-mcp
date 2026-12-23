import { describe, expect, it } from 'vitest';
import type { Mover } from '../../src/analysis/compare.js';
import { concentration, findOnset, lossShare } from '../../src/analysis/drop.js';

const days = (clicks: number[]) => clicks.map((c, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, clicks: c }));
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

describe('findOnset', () => {
  const o = { threshold: 0.8, minRun: 3 };
  it('returns the first day of a sustained run below the baseline', () => {
    expect(findOnset(days([100, 95, 70, 105, 60, 55, 50, 58]), 100, o)).toBe('2026-12-05');
  });
  it('ignores short dips', () => {
    expect(findOnset(days([100, 60, 60, 100, 100, 70, 100]), 100, o)).toBeNull();
  });
  it('finds nothing in a gradual decline that stays above the threshold', () => {
    expect(findOnset(days([98, 95, 92, 90, 88, 85, 82]), 100, o)).toBeNull();
  });
  it('copes with no baseline', () => {
    expect(findOnset(days([0, 0, 0]), 0, o)).toBeNull();
  });
});

describe('lossShare', () => {
  it('ranks the biggest losers with their share of the total loss', () => {
    const out = lossShare([mover('a', -60), mover('b', 25), mover('c', -30), mover('d', -10)], 100, 2);
    expect(out).toEqual([
      { key: 'a', clickChange: -60, share: 0.6 },
      { key: 'c', clickChange: -30, share: 0.3 },
    ]);
  });
  it('returns nothing when there is no loss', () => {
    expect(lossShare([mover('a', 5)], 0, 3)).toEqual([]);
  });
});

describe('concentration', () => {
  it('is concentrated when three items explain most of the loss', () => {
    expect(concentration([{ share: 0.4 }, { share: 0.15 }, { share: 0.1 }, { share: 0.05 }])).toBe('concentrated');
    expect(concentration([{ share: 0.1 }, { share: 0.08 }, { share: 0.07 }])).toBe('broad');
  });
});
