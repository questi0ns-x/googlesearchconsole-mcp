import { describe, expect, it } from 'vitest';
import { addDays } from '../../src/tools/analytics.js';
import { analyticsBodies, analyticsRoute, call, connect, EXAMPLE_SITES, gscRow, route, testCtx, type AnalyticsBody, type FakeCall } from '../helpers.js';

const NOW = new Date('2026-12-23T20:00:00Z');
const CURRENT = '2026-11-25';
const isCurrent = (b: AnalyticsBody) => b.startDate >= CURRENT;
const daily = (start: string, clicks: (i: number) => number, impressions: (i: number) => number, position: number) =>
  Array.from({ length: 28 }, (_, i) => gscRow([addDays(start, i)], clicks(i), impressions(i), position));

function dropped(b: AnalyticsBody) {
  const now = isCurrent(b);
  switch (b.dimensions.join(',')) {
    case 'date':
      return now ? daily(CURRENT, (i) => (i < 10 ? 100 : 40), (i) => (i < 10 ? 1000 : 400), 5) : daily('2026-10-28', () => 100, () => 1000, 5);
    case 'page':
      return now
        ? [gscRow(['https://example.com/a'], 500, 6000, 6), gscRow(['https://example.com/b'], 750, 7000, 4), gscRow(['https://example.com/c'], 470, 4200, 5)]
        : [gscRow(['https://example.com/a'], 1500, 15000, 3), gscRow(['https://example.com/b'], 800, 8000, 4), gscRow(['https://example.com/c'], 500, 5000, 5)];
    case 'query':
      return now ? [gscRow(['main term'], 300, 5000, 6)] : [gscRow(['main term'], 900, 12000, 3)];
    case 'device':
      return now ? [gscRow(['MOBILE'], 1000, 10000, 5), gscRow(['DESKTOP'], 720, 7200, 5)] : [gscRow(['MOBILE'], 2000, 20000, 5), gscRow(['DESKTOP'], 800, 8000, 5)];
    case 'country':
      return now ? [gscRow(['esp'], 1100, 11000, 5), gscRow(['mex'], 620, 6200, 5)] : [gscRow(['esp'], 2000, 20000, 5), gscRow(['mex'], 800, 8000, 5)];
    default:
      return [];
  }
}
const steady = (b: AnalyticsBody) => (b.dimensions.join() === 'date' ? daily(isCurrent(b) ? CURRENT : '2026-10-28', () => 100, () => 1000, 5) : []);

const noindex = route('POST', 'index:inspect', {
  inspectionResult: { indexStatusResult: { verdict: 'NEUTRAL', coverageState: "Excluded by 'noindex' tag", indexingState: 'BLOCKED_BY_META_TAG', robotsTxtState: 'ALLOWED', pageFetchState: 'SUCCESSFUL' } },
});
const inspections = (ctx: ReturnType<typeof testCtx>) => ctx.fetch.calls.filter((c) => c.url.includes('index:inspect'));

const run = async (
  args: Record<string, unknown> = {},
  rows: (b: AnalyticsBody) => unknown[] = dropped,
  prepare?: (ctx: ReturnType<typeof testCtx>) => void,
  routes = [analyticsRoute(rows), noindex],
) => {
  const ctx = testCtx({ routes: [EXAMPLE_SITES, ...routes], now: NOW });
  prepare?.(ctx);
  const res = await call(await connect(ctx), 'diagnose_traffic_drop', { site: 'example.com', ...args });
  return { ctx, res };
};

describe('diagnose_traffic_drop', () => {
  it('quantifies the drop and splits it between impressions and CTR', async () => {
    const { res } = await run();
    expect(res.isError).toBe(false);
    expect(res.text).toContain('| clicks | 2,800 | 1,720 | -1,080 | -38.6% |');
    expect(res.text).toMatch(/-1,080 from impressions/);
    expect(res.text).toMatch(/\+?0 from CTR/);
  });

  it('dates the start of the drop', async () => {
    const { res } = await run();
    expect(res.text).toMatch(/every day since 2026-12-05/);
  });

  it('names the pages, queries, devices and countries that lost the most, with their share', async () => {
    const { res } = await run();
    expect(res.text).toContain('| https://example.com/a | 1,500 | 500 | -1,000 | 93% |');
    expect(res.text).toContain('| main term | 900 | 300 | -600 |');
    expect(res.text).toContain('| MOBILE | 2,000 | 1,000 | -1,000 | 93% |');
    expect(res.text).toContain('| esp | 2,000 | 1,100 | -900 | 83% |');
    expect(res.text).toMatch(/concentrated/i);
  });

  it('inspects the worst pages and reports what it finds', async () => {
    const { ctx, res } = await run({ inspect_top: 2 });
    expect(inspections(ctx)).toHaveLength(2);
    expect((inspections(ctx)[0]!.body as { inspectionUrl: string }).inspectionUrl).toBe('https://example.com/a');
    expect(res.text).toMatch(/https:\/\/example\.com\/a.*not indexed.*noindex/s);
    expect(res.text).toMatch(/Reading:[\s\S]*2 of the 2 inspected pages are not in Google's index now/);
    expect(res.text).not.toMatch(/no longer in Google's index/);
  });

  it('makes no inspection calls when inspect_top is 0', async () => {
    const { ctx, res } = await run({ inspect_top: 0 });
    expect(inspections(ctx)).toHaveLength(0);
    expect(res.isError).toBe(false);
  });

  it('still diagnoses when the inspection budget is spent', async () => {
    const { ctx, res } = await run({}, dropped, (c) => c.store.quotaAdd('inspect:sc-domain:example.com', '2026-12-23', 2000));
    expect(res.isError).toBe(false);
    expect(inspections(ctx)).toHaveLength(0);
    expect(res.text).toMatch(/inspection quota/i);
    expect(res.text).toContain('-38.6%');
  });

  it('stops early when there is no real drop', async () => {
    const { ctx, res } = await run({}, steady);
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/no significant drop/i);
    expect(analyticsBodies(ctx)).toHaveLength(2);
    expect(inspections(ctx)).toHaveLength(0);
  });

  it('warns that provisional days can fake a drop', async () => {
    expect((await run()).res.text).toMatch(/provisional/);
    expect((await run({ start_date: '2026-11-25', end_date: '2026-12-15' })).res.text).not.toMatch(/provisional/);
  });

  it('says there is not enough data for an empty property', async () => {
    const { res } = await run({}, () => []);
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/not enough data/i);
  });

  it('reads a CTR-driven drop differently from an impressions-driven one', async () => {
    const ctrDrop = (b: AnalyticsBody) => {
      if (b.dimensions.join() === 'date') return daily(isCurrent(b) ? CURRENT : '2026-10-28', () => (isCurrent(b) ? 50 : 100), () => 1000, 5);
      return [];
    };
    const { res } = await run({ inspect_top: 0 }, ctrDrop);
    expect(res.text).toMatch(/from CTR/);
    expect(res.text).toMatch(/Reading[\s\S]*(snippet|results page)/i);
  });

  it('dates a drop when Google leaves out the days with no impressions', async () => {
    const vanished = (b: AnalyticsBody) => (b.dimensions.join() === 'date' && isCurrent(b) ? daily(CURRENT, () => 100, () => 1000, 5).slice(0, 10) : dropped(b));
    const { res } = await run({ inspect_top: 0 }, vanished);
    expect(res.text).toMatch(/every day since 2026-12-05/);
  });

  it('does not report an ordinary weak weekend as the start of a uniform decline', async () => {
    const weak = (i: number) => i % 7 >= 2 && i % 7 <= 4; // Friday to Sunday for periods starting on a Wednesday
    const weekly = (b: AnalyticsBody) => {
      if (b.dimensions.join() !== 'date') return dropped(b);
      return isCurrent(b) ? daily(CURRENT, (i) => (weak(i) ? 35 : 88), () => 1000, 5) : daily('2026-10-28', (i) => (weak(i) ? 40 : 100), () => 1000, 5);
    };
    const { res } = await run({ inspect_top: 0 }, weekly);
    expect(res.text).toContain('-12.1%');
    expect(res.text).toMatch(/no start date stands out/);
  });

  it('says when the drop was already there on the first day', async () => {
    const always = (b: AnalyticsBody) => (b.dimensions.join() === 'date' && isCurrent(b) ? daily(CURRENT, () => 40, () => 400, 5) : dropped(b));
    const { res } = await run({ inspect_top: 0 }, always);
    expect(res.text).toMatch(/on or before 2026-11-25/);
  });

  it('does not diagnose a property with almost no traffic', async () => {
    const tiny = (b: AnalyticsBody) => (b.dimensions.join() === 'date' ? [gscRow([b.startDate], isCurrent(b) ? 1 : 2, 30, 8)] : dropped(b));
    const { ctx, res } = await run({}, tiny);
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/not enough data/i);
    expect(res.text).not.toMatch(/Reading/);
    expect(analyticsBodies(ctx)).toHaveLength(2);
    expect(inspections(ctx)).toHaveLength(0);
  });

  it('sees no drop when final data simply has not reached the last days', async () => {
    const flat = (b: AnalyticsBody) => (b.dimensions.join() === 'date' ? daily(b.startDate, () => 100, () => 1000, 5).slice(0, isCurrent(b) ? 25 : 28) : dropped(b));
    const { res } = await run({ data_state: 'final' }, flat);
    expect(res.text).toMatch(/no significant drop/i);
    expect(res.text).toMatch(/shortened by 3 days/);
  });

  it('measures shares against everything that was lost, not the net change', async () => {
    const offset = (b: AnalyticsBody) => {
      const now = isCurrent(b);
      if (b.dimensions.join() === 'date') return daily(b.startDate, () => (now ? 90 : 100), () => 1000, 5);
      if (b.dimensions.join() !== 'page') return [];
      const losers = Array.from({ length: 20 }, (_, i) => gscRow([`https://example.com/p${i}`], now ? 30 : 100, 1000, 5));
      return now ? [...losers, gscRow(['https://example.com/winner'], 1120, 9000, 3)] : losers;
    };
    const { res } = await run({ inspect_top: 0 }, offset);
    expect(res.text).toContain('| https://example.com/p0 | 100 | 30 | -70 | 5% |');
    expect(res.text).toMatch(/gained 1,120/);
    expect(res.text).toMatch(/Spread: broad/);
    expect(res.text).not.toMatch(/concentrated/);
  });

  it('inspects as many pages as asked even when fewer rows are listed', async () => {
    const { ctx } = await run({ inspect_top: 2, limit: 1 });
    expect(inspections(ctx)).toHaveLength(2);
  });

  it('does not call a page unindexed when the inspection says nothing', async () => {
    const silent = route('POST', 'index:inspect', { inspectionResult: {} });
    const { res } = await run({ inspect_top: 1 }, dropped, undefined, [analyticsRoute(dropped), silent]);
    expect(res.text).toMatch(/https:\/\/example\.com\/a: index status unknown/);
    expect(res.text).not.toMatch(/not in Google's index now/);
  });

  it('does not say the site is shown as often when impressions doubled', async () => {
    const mix = (b: AnalyticsBody) => (b.dimensions.join() === 'date' ? daily(b.startDate, () => (isCurrent(b) ? 50 : 100), () => (isCurrent(b) ? 2000 : 1000), 5) : []);
    const { res } = await run({ inspect_top: 0 }, mix);
    expect(res.text).toMatch(/from CTR \(clicked less often when shown\)/);
    expect(res.text).toMatch(/from impressions \(shown more often\)/);
    expect(res.text).not.toMatch(/shown about as often/);
    expect(res.text).toMatch(/Reading:[\s\S]*impressions rose/);
  });

  it('refuses periods of different lengths', async () => {
    const { res } = await run({ compare_to: 'custom', previous_start: '2026-09-01', previous_end: '2026-10-26' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/same length/);
  });

  it('keeps the diagnosis when one breakdown fails', async () => {
    const flaky = route('POST', '/searchAnalytics/query', (c: FakeCall) => {
      const b = c.body as AnalyticsBody;
      if (b.dimensions.join() === 'country') return Response.json({ error: { message: 'bad' } }, { status: 400 });
      return Response.json({ rows: dropped(b) });
    });
    const { res } = await run({ inspect_top: 0 }, dropped, undefined, [flaky]);
    expect(res.isError).toBe(false);
    expect(res.text).toContain('-38.6%');
    expect(res.text).toMatch(/breakdown by country is unavailable/);
    expect(res.text).toContain('| MOBILE |');
  });
});
