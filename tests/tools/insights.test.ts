import { describe, expect, it } from 'vitest';
import { analyticsBodies, analyticsRoute, call, connect, EXAMPLE_SITES, gscRow, testCtx, type AnalyticsBody } from '../helpers.js';

const NOW = new Date('2026-12-23T20:00:00Z');
const dims = (b: AnalyticsBody) => b.dimensions.join(',');

function rich(b: AnalyticsBody) {
  switch (dims(b)) {
    case 'query':
      return [
        gscRow(['brand name'], 400, 2000, 1.1),
        gscRow(['head term'], 20, 2000, 2.2),
        gscRow(['second'], 180, 2000, 1.8),
        gscRow(['third'], 160, 2000, 2.4),
        gscRow(['almost there'], 4, 800, 11.6),
      ];
    case 'page':
      if (b.startDate === '2026-11-25') return [gscRow(['/up'], 90, 900, 4), gscRow(['/down'], 30, 900, 6), gscRow(['/decay'], 40, 500, 5)];
      if (b.startDate === '2026-10-28') return [gscRow(['/up'], 40, 800, 5), gscRow(['/down'], 100, 1000, 4), gscRow(['/decay'], 70, 600, 5)];
      return [gscRow(['/decay'], 100, 700, 4), gscRow(['/down'], 90, 1000, 4)];
    case 'query,page':
      return [
        gscRow(['dup topic', 'https://example.com/a'], 30, 600, 4),
        gscRow(['dup topic', 'https://example.com/b'], 10, 400, 7),
        gscRow(['unserved need', 'https://example.com/pricing-plans'], 0, 700, 38),
      ];
    default:
      return [];
  }
}
const run = async (args: Record<string, unknown> = {}, rows = rich) => {
  const ctx = testCtx({ routes: [EXAMPLE_SITES, analyticsRoute(rows)], now: NOW });
  const res = await call(await connect(ctx), 'search_insights', { site: 'example.com', ...args });
  return { ctx, res };
};

describe('search_insights', () => {
  it('reports every insight with its definition', async () => {
    const { res } = await run();
    expect(res.isError).toBe(false);
    for (const heading of ['Striking distance', 'Low CTR', 'Cannibalisation', 'Rising and falling pages', 'Content decay', 'Content gap candidates']) {
      expect(res.text).toContain(heading);
    }
    expect(res.text).toContain('| almost there | 11.6 | 800 |');
    expect(res.text).toMatch(/\| head term \| 2\.2 \| 2,000 \| 1\.00% \|/);
    expect(res.text).toContain('| dup topic | https://example.com/a | 60% |');
    expect(res.text).toContain('| /up | 40 | 90 | +50 |');
    expect(res.text).toContain('| /down | 100 | 30 | -70 |');
    expect(res.text).toContain('| /decay | 100 → 70 → 40 | -60% |');
    expect(res.text).toContain('| unserved need | 700 | 38.0 | https://example.com/pricing-plans |');
  });

  it('labels estimates and heuristics as such', async () => {
    const { res } = await run();
    expect(res.text).toMatch(/estimate/i);
    expect(res.text).toMatch(/heuristic/i);
    expect(res.text).toMatch(/this property's own/i);
  });

  it('only fetches what the requested insights need', async () => {
    const { ctx, res } = await run({ insights: ['striking_distance'] });
    expect(analyticsBodies(ctx).map(dims)).toEqual(['query']);
    expect(res.text).not.toContain('Cannibalisation');
  });

  it('fetches three periods for decay and two for movers', async () => {
    expect(analyticsBodies((await run({ insights: ['content_decay'] })).ctx).map((b) => b.startDate).sort()).toEqual(['2026-09-30', '2026-10-28', '2026-11-25']);
    expect(analyticsBodies((await run({ insights: ['movers'] })).ctx)).toHaveLength(2);
  });

  it('excludes brand queries at the source when asked', async () => {
    const { ctx, res } = await run({ exclude_queries: 'brand' });
    expect(analyticsBodies(ctx)).toHaveLength(5);
    expect(res.text).toContain('excluding queries matching "brand"');
    for (const b of analyticsBodies(ctx)) {
      expect(JSON.stringify(b.dimensionFilterGroups)).toContain('"operator":"excludingRegex","expression":"brand"');
    }
  });

  it('limits each section', async () => {
    const many = (b: AnalyticsBody) => (dims(b) === 'query' ? Array.from({ length: 30 }, (_, i) => gscRow([`q${i}`], 1, 1000 - i, 12)) : []);
    const { res } = await run({ insights: ['striking_distance'], limit: 3 }, many);
    expect(res.text).toContain('| q2 |');
    expect(res.text).not.toContain('| q3 |');
    expect(res.text).toMatch(/27 more/);
  });

  it('says so when a section finds nothing', async () => {
    const { res } = await run({ insights: ['striking_distance'] }, (b) => (dims(b) === 'query' ? [gscRow(['top'], 50, 800, 2)] : []));
    expect(res.text).toMatch(/none found/i);
  });

  it('gives one clear line for a property without data', async () => {
    const { res } = await run({}, () => []);
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/not enough data/i);
    expect(res.text).not.toContain('Striking distance');
  });

  it('says from which date figures are provisional, whatever the insight', async () => {
    expect((await run({ insights: ['striking_distance'] })).res.text).toMatch(/from 2026-12-20 onwards are provisional/);
  });

  it('does not claim to know why two pages share a query', async () => {
    const { res } = await run({ insights: ['cannibalization'] });
    expect(res.text).not.toContain('Google is switching between them');
    expect(res.text).toMatch(/alternating between them or showing both/);
  });

  it('points to brand queries as the usual reason for an inflated CTR baseline', async () => {
    expect((await run({ insights: ['low_ctr'] })).res.text).toMatch(/exclude_queries/);
  });
});
