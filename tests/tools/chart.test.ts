import { describe, expect, it } from 'vitest';
import { analyticsBodies, analyticsRoute, call, connect, EXAMPLE_SITES, gscRow, testCtx } from '../helpers.js';

function setup(rows: unknown[]) {
  const ctx = testCtx({ routes: [EXAMPLE_SITES, analyticsRoute(() => rows)] });
  return { ctx, run: async (args: Record<string, unknown>) => call(await connect(ctx), 'search_chart', { site: 'example.com', ...args }) };
}

const WEEK = [
  gscRow(['2026-12-01'], 40, 1000, 6),
  gscRow(['2026-12-02'], 80, 1600, 5),
  gscRow(['2026-12-03'], 20, 500, 7),
  gscRow(['2026-12-05'], 60, 1200, 5.5),
];
const RANGE = { start_date: '2026-12-01', end_date: '2026-12-05' };

describe('search_chart', () => {
  it('draws clicks by day, including days with nothing', async () => {
    const { run, ctx } = setup(WEEK);
    const res = await run(RANGE);
    expect(res.isError).toBe(false);
    expect(res.text).toContain('sc-domain:example.com');
    expect(res.text).toContain(`2026-12-02  ${'█'.repeat(30)} 80`);
    expect(res.text).toContain(`2026-12-01  ${'█'.repeat(15)} 40`);
    expect(res.text).toContain('2026-12-04   0');
    expect(res.text).toMatch(/Total: 200 clicks/);
    expect(res.text).toMatch(/Highest: 80 on 2026-12-02/);
    expect(res.text).toMatch(/Lowest: 0 on 2026-12-04/);
    expect(analyticsBodies(ctx)[0]!.dimensions).toEqual(['date']);
  });

  it('returns the series as data a client can plot', async () => {
    const { run } = setup(WEEK);
    const data = (await run(RANGE)).data as { metric: string; granularity: string; series: Array<Record<string, unknown>> };
    expect(data.metric).toBe('clicks');
    expect(data.granularity).toBe('day');
    expect(data.series).toHaveLength(5);
    expect(data.series[1]).toMatchObject({ start: '2026-12-02', clicks: 80, impressions: 1600, ctr: 0.05, position: 5 });
    expect(data.series[3]).toMatchObject({ start: '2026-12-04', clicks: 0, ctr: null, position: null });
  });

  it('charts CTR as a percentage and position with a note that lower is better', async () => {
    const { run } = setup(WEEK);
    const ctr = await run({ ...RANGE, metric: 'ctr' });
    expect(ctr.text).toContain(`2026-12-02  ${'█'.repeat(30)} 5.0%`);
    expect(ctr.text).toContain('2026-12-04   –');
    expect(ctr.text).toMatch(/Overall: 4\.7% CTR/);
    const pos = await run({ ...RANGE, metric: 'position' });
    expect(pos.text).toContain(`2026-12-03  ${'█'.repeat(30)} 7.0`);
    expect(pos.text).toMatch(/lower (number|position|is better)|shorter bar/i);
    expect(pos.text).toMatch(/Best: 5\.0 on 2026-12-02/);
  });

  it('groups a long range by week and marks incomplete weeks', async () => {
    const { run } = setup([gscRow(['2026-09-01'], 10, 100, 3), gscRow(['2026-09-08'], 30, 100, 3)]);
    const res = await run({ start_date: '2026-09-01', end_date: '2026-11-29' });
    expect((res.data as { granularity: string }).granularity).toBe('week');
    // 2026-09-01 is a Tuesday: the first week is short.
    expect(res.text).toMatch(/2026-09-01  █+ 10 \*/);
    expect(res.text).toContain(`2026-09-07  ${'█'.repeat(30)} 30`);
    expect(res.text).toMatch(/\* (an )?incomplete/i);
  });

  it('honours an explicit granularity', async () => {
    const { run } = setup(WEEK);
    const res = await run({ ...RANGE, granularity: 'month' });
    expect(res.text).toMatch(/2026-12  █+ 200 \*/);
  });

  it('warns when the range reaches days Google is still counting', async () => {
    const { run } = setup([gscRow(['2026-12-22'], 5, 100, 3)]);
    expect((await run({ days: 7 })).text).toMatch(/provisional/);
    const settled = setup(WEEK);
    expect((await settled.run(RANGE)).text).not.toMatch(/provisional/);
  });

  it('says so when there is nothing to draw', async () => {
    const { run } = setup([]);
    const res = await run(RANGE);
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/no impressions/i);
    expect(res.text).not.toContain('█');
  });

  it('passes filters through', async () => {
    const { run, ctx } = setup(WEEK);
    await run({ ...RANGE, filters: [{ dimension: 'page', operator: 'contains', expression: '/blog/' }], devices: ['MOBILE'] });
    expect(JSON.stringify(analyticsBodies(ctx)[0])).toContain('/blog/');
    expect(JSON.stringify(analyticsBodies(ctx)[0])).toContain('MOBILE');
  });
});
