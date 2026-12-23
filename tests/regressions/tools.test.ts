import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crawlSitemaps } from '../../src/sitemap/parse.js';
import { inspectMany } from '../../src/tools/inspection.js';
import { runWatch, startWatch } from '../../src/watch/watch.js';
import { analyticsRoute, call, connect, EXAMPLE_SITES, gscRow, inspectionCalls, inspectRoute, route, sitemapRoutes, testCtx, type FakeCall, type TestCtxOptions } from '../helpers.js';

const SITE = 'sc-domain:example.com';
const DAY = '2026-12-23';
const u = (p: string) => `https://example.com/${p}`;
const run = async (name: string, args: Record<string, unknown>, opts: TestCtxOptions = {}) => call(await connect(testCtx(opts)), name, args);
const xml = (locs: string[], tag = 'url', root = 'urlset') => `<${root}>${locs.map((l) => `<${tag}><loc>${l}</loc></${tag}>`).join('')}</${root}>`;
const html = (body: string, headers: Record<string, string> = {}) => () => new Response(body, { headers: { 'content-type': 'text/html', ...headers } });
const pageRoute = (body: string) => ({ routes: [route('GET', u('a'), html(body))] });

describe('refreshing a watch list', () => {
  const setup = () => {
    const world = { bStatus: 200, b: [u('3'), u('4')] };
    const ctx = testCtx({
      routes: [
        route('GET', '/sitemaps', { sitemap: [{ path: u('index.xml') }] }),
        route('GET', u('index.xml'), () => new Response(xml([u('a.xml'), u('b.xml')], 'sitemap', 'sitemapindex'))),
        route('GET', u('a.xml'), () => new Response(xml([u('1'), u('2')]))),
        route('GET', u('b.xml'), () => new Response(xml(world.b), { status: world.bStatus })),
        EXAMPLE_SITES,
        inspectRoute({}),
      ],
    });
    return { ctx, world };
  };
  it('keeps saved results when one of the sitemaps fails, and says why', async () => {
    const { ctx, world } = setup();
    await startWatch(ctx, SITE);
    await runWatch(ctx, SITE, { budget: 10, maxSeconds: 60 });
    world.bStatus = 503;
    const res = await call(await connect(ctx), 'index_watch_start', { site: SITE });
    expect(res.data).toMatchObject({ total: 4, removed: 0, kept: 2 });
    expect(res.text).toMatch(/2 URLs .*kept/i);
    expect((await call(await connect(ctx), 'index_report', { site: SITE })).data).toMatchObject({ watched: 4, indexed: 4 });
  });
  it('still removes URLs once every sitemap was read', async () => {
    const { ctx, world } = setup();
    await startWatch(ctx, SITE);
    world.b = [u('3')];
    expect(await startWatch(ctx, SITE)).toMatchObject({ total: 3, removed: 1, kept: 0 });
  });
});

describe('index watch runs', () => {
  const setup = (states = {}) => testCtx({ routes: [...sitemapRoutes(() => [u('a'), u('b'), u('c')]), EXAMPLE_SITES, inspectRoute(states)] });
  it('does not claim anything about changes on a first run', async () => {
    const ctx = setup();
    const client = await connect(ctx);
    await call(client, 'index_watch_start', { site: SITE });
    expect((await call(client, 'index_watch_run', { site: SITE })).text).not.toMatch(/No page changed/);
    expect((await call(client, 'index_watch_run', { site: SITE })).text).toMatch(/No page changed/);
  });
  it('does not inspect a URL again that an overlapping run has just done', async () => {
    const urls = Array.from({ length: 8 }, (_, i) => u(`p${i}`));
    const ctx = testCtx({ routes: [...sitemapRoutes(() => urls), EXAMPLE_SITES, inspectRoute({})] });
    await startWatch(ctx, SITE);
    let t = Date.parse('2026-12-23T20:00:00Z');
    ctx.now = () => new Date((t += 5));
    const original = ctx.client.request.bind(ctx.client);
    let started = false;
    ctx.client.request = (async (o: never) => {
      if (!started) {
        started = true;
        await runWatch(ctx, SITE, { budget: 8, maxSeconds: 600 });
      }
      return original(o);
    }) as typeof ctx.client.request;
    await runWatch(ctx, SITE, { budget: 8, maxSeconds: 600 });
    expect(inspectionCalls(ctx).length).toBeLessThan(16);
    expect(new Set(inspectionCalls(ctx)).size).toBe(8);
  });
  it('continues after an interruption without repeating what was saved', async () => {
    const ctx = setup();
    await startWatch(ctx, SITE);
    let t = Date.parse('2026-12-23T20:00:00Z');
    ctx.now = () => new Date((t += 1000));
    const first = await runWatch(ctx, SITE, { budget: 3, maxSeconds: 3 });
    expect(first.stoppedBy).toBe('time');
    await runWatch(ctx, SITE, { budget: 3 - first.inspected, maxSeconds: 600 });
    expect(inspectionCalls(ctx).sort()).toEqual([u('a'), u('b'), u('c')]);
  });
  it('gives a common cause for a reason only when all its URLs share it', async () => {
    const canon = route('POST', 'index:inspect', (c: FakeCall) => {
      const url = (c.body as { inspectionUrl: string }).inspectionUrl;
      return Response.json({ inspectionResult: { indexStatusResult: { verdict: 'NEUTRAL', coverageState: 'Duplicate, Google chose different canonical than user', googleCanonical: `${url}-other`, userCanonical: url } } });
    });
    const ctx = testCtx({ routes: [...sitemapRoutes(() => [u('a'), u('b')]), EXAMPLE_SITES, canon] });
    const client = await connect(ctx);
    await call(client, 'index_watch_start', { site: SITE });
    await call(client, 'index_watch_run', { site: SITE });
    const reasons = ((await call(client, 'index_report', { site: SITE })).data as { reasons: Array<{ cause: string }> }).reasons;
    expect(reasons[0]!.cause).toMatch(/different canonical/);
    expect(reasons[0]!.cause).not.toContain('a-other');
  });
});

describe('Google rate limits', () => {
  const limited = (message: string) => {
    let n = 0;
    return testCtx({ routes: [EXAMPLE_SITES, route('POST', 'index:inspect', () => (++n <= 2 ? Response.json({ inspectionResult: { indexStatusResult: { verdict: 'PASS' } } }) : Response.json({ error: { message } }, { status: 429 })))] });
  };
  it('does not call a per-minute limit the daily quota', async () => {
    const ctx = limited('Quota exceeded: Queries per minute');
    const res = await call(await connect(ctx), 'inspect_urls', { site: SITE, urls: ['a', 'b', 'c', 'd'].map(u) });
    expect(res.text).not.toMatch(/midnight/);
    expect(res.text).toContain('Queries per minute');
    expect(res.data).toMatchObject({ stoppedBy: 'rate_limit' });
    expect(ctx.store.quotaUsed(`inspect:${SITE}`, DAY)).toBe(2);
  });
  it('believes Google when it says the day is used up', async () => {
    const ctx = limited('Quota exceeded: Queries per day per site');
    const out = await inspectMany(ctx, SITE, ['a', 'b', 'c'].map(u), { concurrency: 1 });
    expect(out.stoppedBy).toBe('quota');
    expect(ctx.store.quotaUsed(`inspect:${SITE}`, DAY)).toBe(2000);
  });
});

describe('check_page verdicts', () => {
  it('treats a canonical to another URL as a hint, not as a block', async () => {
    const res = await run('check_page', { url: u('a') }, pageRoute('<head><link rel="canonical" href="/b"></head>'));
    expect(res.text).toMatch(/Indexable: probably not/);
    expect(res.text).toMatch(/hint/);
    expect(res.data).toMatchObject({ indexable: null });
  });
  it('is not misled by a canonical in the body, and mentions it', async () => {
    const res = await run('check_page', { url: u('a') }, pageRoute('<head><title>T</title></head><body><link rel="canonical" href="https://spam.example/">'));
    expect(res.text).toMatch(/Indexable: yes/);
    expect(res.text).toMatch(/outside the <head>.*ignores/i);
  });
  it('reads a page sent without a content type', async () => {
    const res = await run('check_page', { url: u('a') }, { routes: [route('GET', u('a'), () => { const r = new Response(new TextEncoder().encode('<!doctype html><title>Hi</title>')); r.headers.delete('content-type'); return r; })] });
    expect(res.text).toContain('Title (2 characters): Hi');
    expect(res.text).toMatch(/no Content-Type/i);
  });
});

describe('check_dns wording', () => {
  it('prints CAA records the way DNS writes them', async () => {
    const res = await run('check_dns', { host: 'example.com' }, { dns: { 'example.com CAA': [{ critical: 0, type: 'CAA', issuewild: 'letsencrypt.org' }] } });
    expect(res.text).toContain('CAA: 0 issuewild "letsencrypt.org"');
    expect(res.text).not.toContain('type "CAA"');
  });
  it('does not turn a failed lookup into a missing record', async () => {
    const ctx = testCtx();
    ctx.net.resolve = async () => {
      throw Object.assign(new Error('x'), { code: 'ESERVFAIL' });
    };
    const res = await call(await connect(ctx), 'check_dns', { host: 'example.com' });
    expect(res.text).not.toMatch(/has no A or AAAA/);
    expect(res.text).not.toMatch(/record: not found/);
    expect(res.text).toMatch(/could not be determined/);
    expect(res.data).toMatchObject({ resolves: null, googleSiteVerification: null });
  });
});

describe('check_tls details', () => {
  const cert = { authorized: true, authorizationError: null, protocol: 'TLSv1.3', subject: 'example.com', issuer: 'X', validFrom: '2026-11-01T00:00:00.000Z', validTo: '2027-06-30T00:00:00.000Z', altNames: ['example.com'] };
  const text = async (host: string, over: object) => (await run('check_tls', { host }, { tls: { [host]: { ...cert, ...over } } })).text;
  it('counts the last day in hours', async () => {
    expect(await text('example.com', { validTo: '2026-12-24T19:00:00.000Z' })).toMatch(/expires in 23 hours/);
    expect(await text('example.com', { validTo: '2026-12-23T08:00:00.000Z' })).toMatch(/expired 12 hours ago/);
  });
  it('matches addresses, and the subject only when there are no alternative names', async () => {
    expect(await text('93.184.216.34', { altNames: ['IP Address:93.184.216.34'] })).not.toMatch(/does not cover/);
    expect(await text('example.com', { altNames: ['other.com'] })).toMatch(/does not cover example\.com/);
    expect(await text('example.com', { altNames: [] })).not.toMatch(/does not cover/);
  });
});

describe('check_redirects with a port', () => {
  it('does not test variants on another port', async () => {
    const res = await run('check_redirects', { url: 'https://example.com:8443/' }, { routes: [route('GET', 'https://example.com:8443/', html('x'))] });
    expect(res.text).toMatch(/non-standard port/);
    expect((res.data as { variants: unknown[] }).variants).toEqual([]);
  });
});

describe('page_speed', () => {
  const metrics = { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2000, category: 'FAST' }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 1, category: 'FAST' } };
  it('says when the figures are for the whole origin', async () => {
    const res = await run('page_speed', { url: u('deep') }, { routes: [route('GET', 'runPagespeed', { loadingExperience: { origin_fallback: true, metrics } })] });
    expect(res.text).toMatch(/whole origin/);
    expect(res.data).toMatchObject({ fieldLevel: 'origin' });
  });
  it('reads savings from newer Lighthouse audits', async () => {
    const audits = { 'render-blocking-insight': { title: 'Render blocking requests', score: 0, metricSavings: { FCP: 600, LCP: 800 } }, 'legacy-javascript-insight': { title: 'Legacy JavaScript', score: 0, metricSavings: { FCP: 0, LCP: 0 } } };
    const res = await run('page_speed', { url: u('a') }, { routes: [route('GET', 'runPagespeed', { lighthouseResult: { categories: { performance: { score: 0.5 } }, audits } })] });
    expect(res.text).toMatch(/Render blocking requests — about 0\.8 s/);
    expect(res.text).not.toContain('Legacy JavaScript');
  });
});

describe('search_chart', () => {
  const rows = [gscRow(['2026-12-18'], 100, 1000, 3), gscRow(['2026-12-19'], 80, 1000, 3)];
  const opts = { routes: [EXAMPLE_SITES, analyticsRoute(() => rows)] };
  it('leaves out recent days Google has not published instead of drawing zeros', async () => {
    const res = await run('search_chart', { site: SITE, start_date: '2026-12-18', end_date: '2026-12-22', data_state: 'final' }, opts);
    expect(res.text).not.toMatch(/2026-12-2\d {2,}/);
    expect(res.text).toMatch(/average 90 per day/);
    expect(res.text).not.toMatch(/Lowest: 0/);
    expect(res.text).toMatch(/no data .*2026-12-20/i);
  });
  it('keeps zeros on days that are settled', async () => {
    const res = await run('search_chart', { site: SITE, start_date: '2026-12-10', end_date: '2026-12-16', data_state: 'final' }, { routes: [EXAMPLE_SITES, analyticsRoute(() => [gscRow(['2026-12-10'], 5, 50, 3)])] });
    expect(res.text).toMatch(/2026-12-16 {3}0/);
  });
});

describe('sitemap crawl', () => {
  it('stops at its deadline and reports an incomplete list', async () => {
    let t = 0;
    const ctx = testCtx({ routes: [route('GET', u('i.xml'), () => new Response(xml([u('a.xml'), u('b.xml')], 'sitemap', 'sitemapindex'))), route('GET', u('a.xml'), () => new Response(xml([u('1')]))), route('GET', u('b.xml'), () => new Response(xml([u('2')])))] });
    ctx.now = () => new Date((t += 1000));
    const out = await crawlSitemaps(ctx, [u('i.xml')], { maxSeconds: 2 });
    expect(out).toMatchObject({ truncated: true, incomplete: true });
    expect(out.urls.length).toBeLessThan(2);
  });
  it('marks a failed or unreadable file as incomplete', async () => {
    const ctx = testCtx({ routes: [route('GET', u('i.xml'), () => new Response('<html>'))] });
    expect((await crawlSitemaps(ctx, [u('i.xml')])).incomplete).toBe(true);
  });
  it('reads what it can of a gzip file that was cut short', async () => {
    const many = xml(Array.from({ length: 5000 }, (_, i) => u(`p${i}-${(i * 7919) % 104729}`)));
    const whole = gzipSync(many);
    const ctx = testCtx({ routes: [route('GET', u('s.gz'), () => new Response(whole.subarray(0, Math.floor(whole.length / 2))))] });
    const out = await crawlSitemaps(ctx, [u('s.gz')]);
    expect(out.urls.length).toBeGreaterThan(100);
    expect(out.incomplete).toBe(true);
    expect(out.errors.join()).toMatch(/cut off/);
  });
});

describe('accounts', () => {
  it('lets add_site choose the account', async () => {
    const client = await connect(testCtx({ env: { GSC_ALLOW_DESTRUCTIVE: '1' }, profiles: ['default', 'work'] }));
    const tool = (await client.listTools()).tools.find((t) => t.name === 'add_site')!;
    expect(tool.inputSchema.properties).toHaveProperty('account');
  });
  it('refuses an account when the server runs as a service account', async () => {
    const ctx = testCtx({ env: { GSC_SERVICE_ACCOUNT_FILE: '/sa.json' }, routes: [EXAMPLE_SITES], profiles: ['default', 'work'] });
    const res = await call(await connect(ctx), 'get_site', { site: SITE, account: 'work' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/service account/);
  });
});

describe('keywords', () => {
  const env = { DATAFORSEO_LOGIN: 'a', DATAFORSEO_PASSWORD: 'b-secret' };
  it('does not report an unreadable answer as "no suggestions"', async () => {
    const res = await run('keyword_ideas', { keyword: 'x' }, { routes: [route('GET', 'suggestqueries', () => new Response('<html>captcha</html>'))] });
    expect(res.isError).toBe(true);
  });
  it.each([40200, 40210])('says to add funds when a task fails with %i under HTTP 200', async (code) => {
    const res = await run('backlinks_overview', { domain: 'example.com' }, { env, routes: [route('POST', 'backlinks/summary', { status_code: 20000, tasks: [{ status_code: code, status_message: 'Insufficient Funds.', result: null }] })] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Add funds/);
  });
  it('asks for organic rankings only', async () => {
    const ctx = testCtx({ env, routes: [route('POST', 'ranked_keywords', { status_code: 20000, tasks: [{ status_code: 20000, result: [] }] })] });
    await call(await connect(ctx), 'domain_keywords', { domain: 'example.com' });
    expect((ctx.fetch.calls[0]!.body as object[])[0]).toMatchObject({ item_types: ['organic'] });
  });
  it('describes nofollow domains the way the provider defines them', async () => {
    const res = await run('backlinks_overview', { domain: 'example.com' }, { env, routes: [route('POST', 'backlinks/summary', { status_code: 20000, tasks: [{ status_code: 20000, result: [{ referring_domains_nofollow: 5 }] }] })] });
    expect(res.text).toMatch(/at least one nofollow link: 5/);
  });
});
