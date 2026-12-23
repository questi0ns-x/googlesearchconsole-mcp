import { describe, expect, it } from 'vitest';
import { analyticsBodies, analyticsRoute, call, connect, EXAMPLE_SITES, gscRow, testCtx, type AnalyticsBody } from '../helpers.js';

const NOW = new Date('2026-12-23T20:00:00Z');
const isAi = (b: AnalyticsBody) => b.scope === 'generativeAi';
const isCurrent = (b: AnalyticsBody) => b.startDate >= '2026-11-25';

function standard(b: AnalyticsBody) {
  if (!isAi(b)) return [gscRow([], 900, 30000, 7)];
  if (b.dimensions.join() === 'date') return [isCurrent(b) ? gscRow([b.startDate], 60, 4000) : gscRow([b.startDate], 40, 5000)];
  return isCurrent(b) ? [gscRow(['/guide'], 45, 2500), gscRow(['/new'], 15, 1500)] : [gscRow(['/guide'], 30, 3000), gscRow(['/old'], 10, 2000)];
}
const run = async (args: Record<string, unknown> = {}, rows = standard) => {
  const ctx = testCtx({ routes: [EXAMPLE_SITES, analyticsRoute(rows)], now: NOW });
  const res = await call(await connect(ctx), 'ai_performance', { site: 'example.com', ...args });
  return { ctx, res };
};

describe('ai_performance', () => {
  it('asks Google for the generative AI scope and never for queries', async () => {
    const { ctx, res } = await run();
    expect(res.isError).toBe(false);
    const ai = analyticsBodies(ctx).filter(isAi);
    expect(ai.length).toBeGreaterThanOrEqual(3);
    expect(ai.every((b) => !b.dimensions.includes('query'))).toBe(true);
  });

  it('shows AI totals against the previous period and the top pages with their change', async () => {
    const { res } = await run();
    expect(res.text).toContain('| clicks | 40 | 60 | +20 | +50.0% |');
    expect(res.text).toContain('| impressions | 5,000 | 4,000 | -1,000 | -20.0% |');
    expect(res.text).toContain('| /guide | 45 | 2,500 | 1.80% | +15 |');
    expect(res.text).toContain('| /new | 15 | 1,500 | 1.00% | new |');
  });

  it('gives overall search totals as separate context without mixing the two', async () => {
    const { res } = await run();
    expect(res.text).toMatch(/All search results.*900 clicks.*30,000 impressions/s);
    expect(res.text).toMatch(/do not add/i);
  });

  it('states what the numbers mean', async () => {
    const { res } = await run();
    expect(res.text).toMatch(/AI Overviews and AI Mode.*combined/i);
    expect(res.text).toMatch(/no quer/i);
  });

  it('clamps a range that starts before Google has AI data', async () => {
    const { ctx, res } = await run({ start_date: '2026-04-01', end_date: '2026-06-30' });
    expect(res.text).toMatch(/shortened to start on 2026-05-18/);
    expect(analyticsBodies(ctx).filter(isAi).every((b) => b.startDate >= '2026-05-18')).toBe(true);
  });

  it('skips the comparison when the earlier period predates AI data', async () => {
    const { ctx, res } = await run({ start_date: '2026-05-18', end_date: '2026-06-14' });
    expect(analyticsBodies(ctx).filter(isAi).every((b) => b.startDate >= '2026-05-18')).toBe(true);
    expect(res.text).toMatch(/no earlier period/i);
    expect(res.text).not.toContain('NaN');
  });

  it('refuses a range entirely before AI data exists', async () => {
    const { ctx, res } = await run({ start_date: '2026-01-01', end_date: '2026-03-31' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('2026-05-18');
    expect(analyticsBodies(ctx)).toHaveLength(0);
  });

  it('explains an absence of AI data', async () => {
    const { res } = await run({}, (b) => (isAi(b) ? [] : [gscRow([], 900, 30000, 7)]));
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/no AI Overview or AI Mode data/i);
    expect(res.text).toMatch(/canonical/i);
  });

  it('can break down by date', async () => {
    const { ctx } = await run({ dimension: 'date', compare: false });
    const ai = analyticsBodies(ctx).filter(isAi);
    expect(ai.some((b) => b.dimensions.join() === 'date')).toBe(true);
    expect(ai.every(isCurrent)).toBe(true);
  });

  it('says from which date the figures are provisional', async () => {
    expect((await run()).res.text).toMatch(/from 2026-12-20 onwards are provisional/);
    expect((await run({ start_date: '2026-10-01', end_date: '2026-10-28' })).res.text).not.toMatch(/provisional/);
  });
});
