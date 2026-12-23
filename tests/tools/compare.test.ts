import { describe, expect, it } from 'vitest';
import { addDays } from '../../src/tools/analytics.js';
import { analyticsBodies, analyticsRoute, call, connect, EXAMPLE_SITES, gscRow, testCtx, type AnalyticsBody } from '../helpers.js';

const NOW = new Date('2026-12-23T20:00:00Z');
const CURRENT = '2026-11-25'; // default 28 days ending 2026-12-22
const isCurrent = (b: AnalyticsBody) => b.startDate >= CURRENT;
const isDate = (b: AnalyticsBody) => b.dimensions.join() === 'date';

function standard(b: AnalyticsBody) {
  if (isDate(b)) return [isCurrent(b) ? gscRow([b.startDate], 320, 8000, 6) : gscRow([b.startDate], 500, 10000, 5)];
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
    expect(analyticsBodies(ctx).every(isDate)).toBe(true);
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
      isDate(b) ? [gscRow([b.startDate], 100, 1000, 5)] : Array.from({ length: b.rowLimit }, (_, i) => gscRow([`/p${i}`], 1, 2, 3));
    const { res } = await run({}, big);
    expect(res.text).toMatch(/25,000/);
    expect(res.text).toMatch(/top rows by clicks/i);
  });

  it('says there is not enough data instead of printing zeros', async () => {
    const { res } = await run({}, (b) => (isDate(b) ? [gscRow([b.startDate], 0, 0, 0)] : []));
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/not enough data/i);
    expect(res.text).not.toContain('NaN');
    expect(res.text).not.toContain('Infinity');
  });

  it('handles growth from nothing without dividing by zero', async () => {
    const { res } = await run({}, (b) =>
      isDate(b) ? [isCurrent(b) ? gscRow([b.startDate], 40, 800, 5) : gscRow([b.startDate], 0, 0, 0)] : isCurrent(b) ? [gscRow(['/a'], 40, 800, 5)] : [],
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

  it('names the date from which figures are provisional and does not recommend final data', async () => {
    const { res } = await run();
    expect(res.text).toMatch(/from 2026-12-20 onwards are provisional/);
    expect(res.text).not.toContain('data_state: "final"');
  });

  it('compares only days Google has settled when final data stops short', async () => {
    const flat = (b: AnalyticsBody) => {
      if (!isDate(b)) return isCurrent(b) ? [gscRow(['/a'], 2500, 25000, 5)] : [gscRow(['/a'], 2500, 25000, 5)];
      const days = isCurrent(b) ? 25 : 28; // final data: the last 3 days are not there yet
      return Array.from({ length: days }, (_, i) => gscRow([addDays(b.startDate, i)], 100, 1000, 5));
    };
    const { ctx, res } = await run({ data_state: 'final' }, flat);
    expect(res.text).toContain('| clicks | 2,500 | 2,500 | 0 |');
    expect(res.text).toMatch(/shortened by 3 days/);
    const pages = analyticsBodies(ctx).filter((b) => b.dimensions.join() === 'page').map((b) => `${b.startDate}..${b.endDate}`).sort();
    expect(pages).toEqual(['2026-10-28..2026-11-21', '2026-11-25..2026-12-19']);
  });

  it('does not analyse a property with almost no traffic', async () => {
    const tiny = (b: AnalyticsBody) => (isDate(b) ? [gscRow([b.startDate], isCurrent(b) ? 1 : 2, 30, 8)] : [gscRow(['/a'], 1, 30, 8)]);
    const { ctx, res } = await run({}, tiny);
    expect(res.text).toMatch(/not enough data/i);
    expect(res.text).toMatch(/noise/);
    expect(res.text).not.toMatch(/from impressions/);
    expect(analyticsBodies(ctx)).toHaveLength(2);
  });

  it('does not split the change when one period has too few impressions for a CTR', async () => {
    const jump = (b: AnalyticsBody) => (isDate(b) ? [isCurrent(b) ? gscRow([b.startDate], 200, 10000, 5) : gscRow([b.startDate], 1, 3, 5)] : []);
    const { res } = await run({ dimension: 'none' }, jump);
    expect(res.text).toMatch(/not split/);
    expect(res.text).toMatch(/too few impressions \(3\)/);
    expect(res.text).not.toMatch(/from CTR \(/);
  });

  it('words the split by the direction of each part', async () => {
    const better = (b: AnalyticsBody) => (isDate(b) ? [isCurrent(b) ? gscRow([b.startDate], 500, 10000, 5) : gscRow([b.startDate], 300, 10000, 5)] : []);
    const { res } = await run({ dimension: 'none' }, better);
    expect(res.text).toContain('+200 from CTR (clicked more often when shown)');
    expect(res.text).toContain('0 from impressions (shown as often)');
  });

  it('rejects earlier-period dates given without compare_to custom', async () => {
    const { res } = await run({ previous_start: '2026-09-01', previous_end: '2026-09-28' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/compare_to/);
  });

  it('rejects an earlier period that does not end before the later one starts', async () => {
    const { res } = await run({ compare_to: 'custom', previous_start: '2026-11-20', previous_end: '2026-12-17' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/must end before/);
  });

  it('refuses a comparison that reaches past the 16 months Search Console keeps', async () => {
    const { ctx, res } = await run({ days: 270 });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/16 months/);
    expect(analyticsBodies(ctx)).toHaveLength(0);
  });

  it('notes a different weekday mix for equal-length periods that start on different weekdays', async () => {
    const shifted = await run({ compare_to: 'custom', previous_start: '2026-10-01', previous_end: '2026-10-28' });
    expect(shifted.res.text).toMatch(/weekday/i);
    expect((await run()).res.text).not.toMatch(/weekday/i);
  });

  it('does not call an item lost when the other period was cut off at the row cap', async () => {
    const capped = (b: AnalyticsBody) => {
      if (isDate(b)) return [gscRow([b.startDate], 30000, 90000, 5)];
      return isCurrent(b) ? Array.from({ length: b.rowLimit }, (_, i) => gscRow([`/p${i}`], 1, 2, 3)) : [gscRow(['/only-earlier'], 90, 900, 4)];
    };
    const { res } = await run({}, capped);
    expect(res.text).not.toContain('/only-earlier');
    expect(res.text).toMatch(/left out/);
  });
});
