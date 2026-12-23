import { describe, expect, it } from 'vitest';
import { resolveDateRange, runAnalytics, type AnalyticsQuery } from '../../src/tools/analytics.js';
import { call, caught, connect, route, testCtx, type FakeCall, type FakeRoute } from '../helpers.js';

const SITES = { siteEntry: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }] };
const sitesRoute = route('GET', '/webmasters/v3/sites', SITES);
const NOW = new Date('2026-12-23T20:00:00Z');

function queryRoute(respond: (call: FakeCall) => unknown): FakeRoute {
  return route('POST', '/searchAnalytics/query', (c: FakeCall) => Response.json(respond(c)));
}
const row = (keys: string[], clicks: number, impressions: number, position?: number) => ({
  keys,
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  ...(position === undefined ? {} : { position }),
});
function baseQuery(over: Partial<AnalyticsQuery> = {}): AnalyticsQuery {
  return {
    site: 'sc-domain:example.com',
    startDate: '2026-12-01',
    endDate: '2026-12-07',
    dimensions: ['query'],
    type: 'web',
    scope: 'overall',
    filters: [],
    dataState: 'all',
    rowLimit: 100,
    startRow: 0,
    fetchAll: false,
    maxRows: 50000,
    ...over,
  };
}
const posts = (ctx: ReturnType<typeof testCtx>) => ctx.fetch.calls.filter((c) => c.method === 'POST');

describe('resolveDateRange', () => {
  it('ends yesterday in Pacific Time and spans the requested days', () => {
    expect(resolveDateRange({ days: 7 }, NOW)).toEqual({ startDate: '2026-12-16', endDate: '2026-12-22' });
  });

  it('uses the Pacific date, not the UTC date', () => {
    expect(resolveDateRange({ days: 1 }, new Date('2026-12-23T05:00:00Z'))).toEqual({
      startDate: '2026-12-21',
      endDate: '2026-12-21',
    });
  });

  it('keeps explicit dates', () => {
    expect(resolveDateRange({ start_date: '2026-11-01', end_date: '2026-11-30' }, NOW)).toEqual({
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });
  });

  it('counts back from an explicit end date', () => {
    expect(resolveDateRange({ end_date: '2026-11-30', days: 30 }, NOW)).toEqual({ startDate: '2026-11-01', endDate: '2026-11-30' });
  });

  it('rejects malformed, impossible and reversed dates', () => {
    expect(() => resolveDateRange({ start_date: '01/11/2026', end_date: '2026-11-30' }, NOW)).toThrow(/YYYY-MM-DD/);
    expect(() => resolveDateRange({ start_date: '2026-02-30', end_date: '2026-03-01' }, NOW)).toThrow(/YYYY-MM-DD/);
    expect(() => resolveDateRange({ start_date: '2026-12-02', end_date: '2026-12-01' }, NOW)).toThrow(/before/);
  });
});

describe('runAnalytics', () => {
  it('builds the request Google expects', async () => {
    const ctx = testCtx({ routes: [queryRoute(() => ({ rows: [] }))] });
    await runAnalytics(
      baseQuery({
        dimensions: ['page', 'query'],
        filters: [{ dimension: 'query', operator: 'includingRegex', expression: '^how' }],
        countries: ['esp', 'mex'],
        devices: ['MOBILE'],
        aggregationType: 'byPage',
      }),
      ctx,
    );
    const c = posts(ctx)[0]!;
    expect(c.url).toBe('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query');
    expect(c.body).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-07',
      dimensions: ['page', 'query'],
      type: 'web',
      dataState: 'all',
      aggregationType: 'byPage',
      rowLimit: 100,
      startRow: 0,
      dimensionFilterGroups: [
        {
          groupType: 'and',
          filters: [{ dimension: 'query', operator: 'includingRegex', expression: '^how' }],
          filterLists: [
            { dimension: 'country', expressions: ['ESP', 'MEX'] },
            { dimension: 'device', expressions: ['MOBILE'] },
          ],
        },
      ],
    });
  });

  it('omits optional fields it does not need', async () => {
    const ctx = testCtx({ routes: [queryRoute(() => ({ rows: [] }))] });
    await runAnalytics(baseQuery(), ctx);
    const body = posts(ctx)[0]!.body as Record<string, unknown>;
    expect(body).not.toHaveProperty('dimensionFilterGroups');
    expect(body).not.toHaveProperty('aggregationType');
    expect(body).not.toHaveProperty('scope');
  });

  it('pages through everything with fetch_all', async () => {
    const sizes = [25000, 25000, 10];
    const ctx = testCtx({
      routes: [queryRoute((c) => ({ rows: Array.from({ length: sizes[(c.body as { startRow: number }).startRow / 25000]! }, () => row(['q'], 1, 2, 3)) }))],
    });
    const out = await runAnalytics(baseQuery({ fetchAll: true, maxRows: 100000 }), ctx);
    expect(out.requests).toBe(3);
    expect(out.rows).toHaveLength(50010);
    expect(out.truncated).toBe(false);
    expect(posts(ctx).map((c) => (c.body as { startRow: number }).startRow)).toEqual([0, 25000, 50000]);
  });

  it('stops at max_rows and says the result is cut', async () => {
    const ctx = testCtx({ routes: [queryRoute(() => ({ rows: Array.from({ length: 25000 }, () => row(['q'], 1, 2, 3)) }))] });
    const out = await runAnalytics(baseQuery({ fetchAll: true, maxRows: 50000 }), ctx);
    expect(out.requests).toBe(2);
    expect(out.rows).toHaveLength(50000);
    expect(out.truncated).toBe(true);
  });

  it('flags a single page that came back full', async () => {
    const ctx = testCtx({ routes: [queryRoute(() => ({ rows: [row(['a'], 1, 2, 3), row(['b'], 1, 2, 3)] }))] });
    expect((await runAnalytics(baseQuery({ rowLimit: 2 }), ctx)).truncated).toBe(true);
    expect((await runAnalytics(baseQuery({ rowLimit: 3 }), ctx)).truncated).toBe(false);
  });

  it('reads a missing position as null and reports provisional data', async () => {
    const ctx = testCtx({
      routes: [queryRoute(() => ({ rows: [row(['a'], 1, 2)], metadata: { first_incomplete_date: '2026-12-06' }, responseAggregationType: 'byPage' }))],
    });
    const out = await runAnalytics(baseQuery(), ctx);
    expect(out.rows[0]!.position).toBeNull();
    expect(out.firstIncompleteDate).toBe('2026-12-06');
    expect(out.aggregation).toBe('byPage');
  });

  it('handles a response with no rows field', async () => {
    const ctx = testCtx({ routes: [queryRoute(() => ({}))] });
    expect((await runAnalytics(baseQuery(), ctx)).rows).toEqual([]);
  });

  it('forces hourly data state for the hour dimension', async () => {
    const ctx = testCtx({ routes: [queryRoute(() => ({ rows: [] }))] });
    await runAnalytics(baseQuery({ dimensions: ['hour'] }), ctx);
    expect((posts(ctx)[0]!.body as { dataState: string }).dataState).toBe('hourly_all');
  });

  it('sends the generative AI scope', async () => {
    const ctx = testCtx({ routes: [queryRoute(() => ({ rows: [] }))] });
    await runAnalytics(baseQuery({ scope: 'generativeAi', dimensions: ['page'] }), ctx);
    expect((posts(ctx)[0]!.body as { scope: string }).scope).toBe('generativeAi');
  });

  describe('rejects combinations Google does not support, before calling it', () => {
    const cases: Array<[string, Partial<AnalyticsQuery>, RegExp]> = [
      ['AI scope grouped by query', { scope: 'generativeAi', dimensions: ['query'] }, /quer/i],
      ['AI scope filtered by query', { scope: 'generativeAi', dimensions: ['page'], filters: [{ dimension: 'query', operator: 'contains', expression: 'x' }] }, /quer/i],
      ['AI scope on image search', { scope: 'generativeAi', dimensions: ['page'], type: 'image' }, /web/],
      ['brand filter with contains', { filters: [{ dimension: 'brandedClassification', operator: 'contains', expression: 'BRANDED' }] }, /equals/],
      ['brand filter with a wrong value', { filters: [{ dimension: 'brandedClassification', operator: 'equals', expression: 'yes' }] }, /NON_BRANDED/],
      ['brand filter with a query filter', { filters: [{ dimension: 'brandedClassification', operator: 'equals', expression: 'BRANDED' }, { dimension: 'query', operator: 'contains', expression: 'x' }] }, /query filter/],
      ['a repeated dimension', { dimensions: ['page', 'page'] }, /twice/],
      ['country in both filter forms', { countries: ['esp'], filters: [{ dimension: 'country', operator: 'equals', expression: 'esp' }] }, /country/],
      ['a country that is not a 3-letter code', { countries: ['spain'] }, /3-letter/],
    ];
    for (const [name, over, pattern] of cases) {
      it(name, async () => {
        const ctx = testCtx({ routes: [queryRoute(() => ({ rows: [] }))] });
        const err = await caught(runAnalytics(baseQuery(over), ctx));
        expect(err.code).toBe('INVALID_ARGUMENT');
        expect(`${err.message} ${err.action ?? ''}`).toMatch(pattern);
        expect(posts(ctx)).toHaveLength(0);
      });
    }
  });
});

describe('search_analytics tool', () => {
  const twoRows = queryRoute(() => ({
    rows: [row(['seo tips'], 30, 1000, 4.26), row(['mcp server'], 5, 500)],
    metadata: { first_incomplete_date: '2026-12-21' },
  }));

  it('defaults to the last 28 days by query and prints a readable table', async () => {
    const ctx = testCtx({ routes: [sitesRoute, twoRows], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com' });
    expect(res.isError).toBe(false);
    expect(posts(ctx)[0]!.body).toMatchObject({ startDate: '2026-11-25', endDate: '2026-12-22', dimensions: ['query'], type: 'web', rowLimit: 100 });
    expect(res.text).toContain('2026-11-25 to 2026-12-22');
    expect(res.text).toContain('| seo tips | 30 | 1,000 | 3.00% | 4.3 |');
    expect(res.text).toContain('| mcp server | 5 | 500 | 1.00% | – |');
    expect(res.text).toContain('35 clicks');
  });

  it('warns about provisional data', async () => {
    const ctx = testCtx({ routes: [sitesRoute, twoRows], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com' });
    expect(res.text).toMatch(/provisional/);
    expect(res.text).toContain('2026-12-21');
  });

  it('says when more rows may exist', async () => {
    const ctx = testCtx({ routes: [sitesRoute, twoRows], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', row_limit: 2 });
    expect(res.text).toContain('more may exist');
    const roomy = await call(await connect(ctx), 'search_analytics', { site: 'example.com', row_limit: 3 });
    expect(roomy.text).not.toContain('more may exist');
  });

  it('sorts on request and says the sort only covers fetched rows', async () => {
    const ctx = testCtx({ routes: [sitesRoute, twoRows], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', row_limit: 2, sort_by: 'ctr', sort_dir: 'asc' });
    expect(res.text.indexOf('mcp server')).toBeLessThan(res.text.indexOf('seo tips'));
    expect(res.text).toMatch(/sorted .*fetched rows/i);
  });

  it('returns JSON on request', async () => {
    const ctx = testCtx({ routes: [sitesRoute, twoRows], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', format: 'json' });
    const parsed = JSON.parse(res.text);
    expect(parsed.rows[0]).toEqual({ query: 'seo tips', clicks: 30, impressions: 1000, ctr: 0.03, position: 4.26 });
    expect(parsed.rows[1].position).toBeNull();
  });

  it('gives a property total when no dimension is requested', async () => {
    const ctx = testCtx({ routes: [sitesRoute, queryRoute(() => ({ rows: [row([], 120, 4000, 8.2)] }))], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', dimensions: [] });
    expect(res.text).toContain('120 clicks');
    expect(res.text).toContain('4,000 impressions');
  });

  it('explains an empty result', async () => {
    const ctx = testCtx({ routes: [sitesRoute, queryRoute(() => ({}))], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com' });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/no data/i);
  });

  it('limits how many rows it prints and says how many it left out', async () => {
    const many = queryRoute(() => ({ rows: Array.from({ length: 1500 }, (_, i) => row([`q${i}`], 1, 2, 3)) }));
    const ctx = testCtx({ routes: [sitesRoute, many], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', row_limit: 2000 });
    expect(res.text).toContain('q999');
    expect(res.text).not.toContain('q1000 ');
    expect(res.text).toMatch(/500 more rows not shown/);
  });
});

describe('provisional data without metadata', () => {
  const plain = queryRoute(() => ({ rows: [row(['seo tips'], 30, 1000, 4.26)] }));

  it('warns when the range reaches the last few days', async () => {
    const ctx = testCtx({ routes: [sitesRoute, plain], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com' });
    expect(res.text).toMatch(/provisional/);
  });

  it('stays quiet for an old range or settled data', async () => {
    const ctx = testCtx({ routes: [sitesRoute, plain], now: NOW });
    const client = await connect(ctx);
    const old = await call(client, 'search_analytics', { site: 'example.com', start_date: '2026-10-01', end_date: '2026-10-31' });
    expect(old.text).not.toMatch(/provisional/);
    const settled = await call(client, 'search_analytics', { site: 'example.com', data_state: 'final' });
    expect(settled.text).not.toMatch(/provisional/);
  });
});

describe('rows without impressions', () => {
  it('shows no position instead of 0.0', async () => {
    const ctx = testCtx({ routes: [sitesRoute, queryRoute(() => ({ rows: [row(['2026-12-20'], 0, 0, 0)] }))], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', dimensions: ['date'] });
    expect(res.text).toContain('| 2026-12-20 | 0 | 0 | 0.00% | – |');
  });

  it('says there were no impressions for an empty total', async () => {
    const ctx = testCtx({ routes: [sitesRoute, queryRoute(() => ({ rows: [row([], 0, 0, 0)] }))], now: NOW });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', dimensions: [] });
    expect(res.text).not.toContain('position 0.0');
    expect(res.text).toMatch(/no impressions/i);
  });
});
