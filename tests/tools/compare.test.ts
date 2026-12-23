import { describe, expect, it } from 'vitest';
import { analyticsBodies, analyticsRoute, call, connect, EXAMPLE_SITES, gscRow, testCtx, type AnalyticsBody } from '../helpers.js';

const NOW = new Date('2026-12-23T20:00:00Z');
const CURRENT = '2026-11-25'; // default 28 days ending 2026-12-22
const isCurrent = (b: AnalyticsBody) => b.startDate >= CURRENT;

function standard(b: AnalyticsBody) {
  if (b.dimensions.length === 0) return [isCurrent(b) ? gscRow([], 320, 8000, 6) : gscRow([], 500, 10000, 5)];
  return isCurrent(b)
    ? [gscRow(['/a'], 100, 3000, 4), gscRow(['/c'], 60, 900, 7), gscRow(['/new'], 40, 500, 9)]
    : [gscRow(['/a'], 300, 5000, 3), gscRow(['/c'], 50, 900, 7), gscRow(['/gone'], 90, 1000, 6)];
}
const run = async (args: Record<string, unknown> = {}, rows = standard, now = NOW) => {
  const ctx = testCtx({ routes: [EXAMPLE_SITES, analyticsRoute(rows)], now });
  const res = await call(await connect(ctx), 'compare_periods', { site: 'example.com', ...args });
  return { ctx, res };
};

describe('compare_periods', () => {
  it('compares with the previous period of equal length by default', async () => {
    const { ctx, res } = await run();
    expect(res.isError).toBe(false);
    const ranges = [...new Set(analyticsBodies(ctx).map((b) => `${b.startDate}..${b.endDate}`))].sort();
    expect(ranges).toEqual(['2026-10-28..2026-11-24', '2026-11-25..2026-12-22']);
    expect(res.text).toContain('2026-11-25 to 2026-12-22');
    expect(res.text).toContain('2026-10-28 to 2026-11-24');
  });

  it('shows totals with change and percent change', async () => {
    const { res } = await run();
    expect(res.text).toContain('| clicks | 500 | 320 | -180 | -36.0% |');
    expect(res.text).toContain('| impressions | 10,000 | 8,000 | -2,000 | -20.0% |');
    expect(res.text).toContain('| position | 5.0 | 6.0 | +1.0 |');
  });

  it('splits the click change between impressions and CTR, summing to the change', async () => {
    const { res } = await run();
    // Δimp -2000 × mean CTR 0.045 = -90; ΔCTR -0.01 × mean imp 9000 = -90
    expect(res.text).toMatch(/-90 from impressions/);
    expect(res.text).toMatch(/-90 from CTR/);
  });

  it('lists movers by absolute click change, including new and lost items', async () => {
    const { res } = await run();
    const order = ['/a', '/gone', '/new', '/c'].map((k) => res.text.indexOf(`| ${k} |`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(res.text).toMatch(/\| \/gone \| lost \|/);
    expect(res.text).toMatch(/\| \/new \| new \|/);
    expect(res.text).toMatch(/\| \/a \| – \| 300 \| 100 \| -200 \|/);
  });

  it('can show only losses or only gains', async () => {
    const losses = (await run({ show: 'losses' })).res.text;
    expect(losses).toContain('| /gone |');
    expect(losses).not.toContain('| /new |');
    const gains = (await run({ show: 'gains' })).res.text;
    expect(gains).toContain('| /new |');
    expect(gains).not.toContain('| /a |');
  });

  it('skips the breakdown when dimension is none', async () => {
    const { ctx, res } = await run({ dimension: 'none' });
    expect(analyticsBodies(ctx).every((b) => b.dimensions.length === 0)).toBe(true);
    expect(res.text).not.toContain('| /a |');
  });

  it('compares with the same weeks a year earlier', async () => {
    const { ctx } = await run({ compare_to: 'previous_year' });
    expect(analyticsBodies(ctx).some((b) => b.startDate === '2025-11-26' && b.endDate === '2025-12-23')).toBe(true);
  });

  it('needs both dates for a custom comparison', async () => {
    const { res } = await run({ compare_to: 'custom', previous_start: '2026-09-01' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('previous_end');
  });

  it('warns when the periods differ in length', async () => {
    const { res } = await run({ compare_to: 'custom', previous_start: '2026-09-01', previous_end: '2026-09-10' });
    expect(res.text).toMatch(/different lengths/i);
  });

  it('warns that provisional days can look like a drop', async () => {
    expect((await run()).res.text).toMatch(/provisional/);
    const old = await run({ start_date: '2026-10-01', end_date: '2026-10-28' });
    expect(old.res.text).not.toMatch(/provisional/);
  });

  it('says when the breakdown hit the row cap', async () => {
    const big = (b: AnalyticsBody) =>
      b.dimensions.length === 0 ? [gscRow([], 100, 1000, 5)] : Array.from({ length: b.rowLimit }, (_, i) => gscRow([`/p${i}`], 1, 2, 3));
    const { res } = await run({}, big);
    expect(res.text).toMatch(/25,000/);
    expect(res.text).toMatch(/top rows by clicks/i);
  });

  it('says there is not enough data instead of printing zeros', async () => {
    const { res } = await run({}, (b) => (b.dimensions.length === 0 ? [gscRow([], 0, 0, 0)] : []));
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/not enough data/i);
    expect(res.text).not.toContain('NaN');
    expect(res.text).not.toContain('Infinity');
  });

  it('handles growth from nothing without dividing by zero', async () => {
    const { res } = await run({}, (b) =>
      b.dimensions.length === 0 ? [isCurrent(b) ? gscRow([], 40, 800, 5) : gscRow([], 0, 0, 0)] : isCurrent(b) ? [gscRow(['/a'], 40, 800, 5)] : [],
    );
    expect(res.text).not.toContain('NaN');
    expect(res.text).not.toContain('Infinity');
    expect(res.text).toContain('| clicks | 0 | 40 | +40 | new |');
  });

  it('applies min_impressions to the larger of the two periods', async () => {
    const { res } = await run({ min_impressions: 950 });
    expect(res.text).toContain('| /a |');
    expect(res.text).toContain('| /gone |');
    expect(res.text).not.toContain('| /c |');
    expect(res.text).not.toContain('| /new |');
  });
});
