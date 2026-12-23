import { describe, expect, it } from 'vitest';
import { INSPECT_PER_DAY, inspectUrl } from '../../src/tools/inspection.js';
import { call, callsOf, caught, connect, route, testCtx, type FakeRoute } from '../helpers.js';

const SITE = 'sc-domain:example.com';
const DAY = '2026-12-23';
const sitesRoute = route('GET', '/webmasters/v3/sites', { siteEntry: [{ siteUrl: SITE, permissionLevel: 'siteOwner' }] });

const indexed = {
  inspectionResult: {
    inspectionResultLink: 'https://search.google.com/search-console/inspect?resource_id=x',
    indexStatusResult: {
      verdict: 'PASS',
      coverageState: 'Submitted and indexed',
      robotsTxtState: 'ALLOWED',
      indexingState: 'INDEXING_ALLOWED',
      lastCrawlTime: '2026-12-20T10:00:00Z',
      pageFetchState: 'SUCCESSFUL',
      googleCanonical: 'https://example.com/a',
      userCanonical: 'https://example.com/a/',
      sitemap: ['https://example.com/sitemap.xml'],
      referringUrls: ['https://example.com/'],
      crawledAs: 'MOBILE',
    },
    richResultsResult: {
      verdict: 'FAIL',
      detectedItems: [{ richResultType: 'FAQ', items: [{ name: 'q1', issues: [{ issueMessage: 'Missing field "name"', severity: 'ERROR' }] }] }],
    },
  },
};
const inspectRoute = (body: unknown): FakeRoute => route('POST', '/v1/urlInspection/index:inspect', body);
const status = (over: Record<string, unknown>) => ({
  inspectionResult: { indexStatusResult: { ...indexed.inspectionResult.indexStatusResult, verdict: 'NEUTRAL', ...over } },
});

describe('inspectUrl', () => {
  it('posts the URL and property to the inspection endpoint and counts one unit of quota', async () => {
    const ctx = testCtx({ routes: [inspectRoute(indexed)] });
    const out = await inspectUrl(SITE, 'https://example.com/a', ctx);
    const post = callsOf(ctx, 'POST')[0]!;
    expect(post.url).toBe('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect');
    expect(post.body).toEqual({ inspectionUrl: 'https://example.com/a', siteUrl: SITE, languageCode: 'en-US' });
    expect(ctx.store.quotaUsed(`inspect:${SITE}`, DAY)).toBe(1);
    expect(out).toMatchObject({
      url: 'https://example.com/a',
      verdict: 'PASS',
      coverageState: 'Submitted and indexed',
      lastCrawlTime: '2026-12-20T10:00:00Z',
      crawledAs: 'MOBILE',
      sitemaps: ['https://example.com/sitemap.xml'],
      referringUrls: ['https://example.com/'],
      inspectionLink: 'https://search.google.com/search-console/inspect?resource_id=x',
    });
    expect(out.richResults).toEqual([{ type: 'FAQ', issues: ['Missing field "name"'] }]);
  });

  it('does not treat a trailing slash as a canonical mismatch', async () => {
    const ctx = testCtx({ routes: [inspectRoute(indexed)] });
    expect((await inspectUrl(SITE, 'https://example.com/a', ctx)).canonicalMismatch).toBe(false);
  });

  it('flags a different Google-selected canonical', async () => {
    const ctx = testCtx({ routes: [inspectRoute(status({ googleCanonical: 'https://example.com/other' }))] });
    expect((await inspectUrl(SITE, 'https://example.com/a', ctx)).canonicalMismatch).toBe(true);
  });

  it('refuses a URL outside the property before calling Google', async () => {
    const ctx = testCtx({ routes: [inspectRoute(indexed)] });
    const err = await caught(inspectUrl(SITE, 'https://other.test/a', ctx));
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(err.message).toContain(SITE);
    expect(callsOf(ctx, 'POST')).toHaveLength(0);
  });

  it('refuses when today\'s budget is spent and says when it resets', async () => {
    const ctx = testCtx({ routes: [inspectRoute(indexed)] });
    ctx.store.quotaAdd(`inspect:${SITE}`, DAY, INSPECT_PER_DAY);
    const err = await caught(inspectUrl(SITE, 'https://example.com/a', ctx));
    expect(err.code).toBe('QUOTA_EXCEEDED');
    expect(err.action).toMatch(/midnight Pacific/i);
    expect(callsOf(ctx, 'POST')).toHaveLength(0);
  });

  it('does not count quota when Google rejects the request', async () => {
    const ctx = testCtx({ routes: [route('POST', 'index:inspect', () => Response.json({ error: { message: 'bad' } }, { status: 400 }))] });
    await caught(inspectUrl(SITE, 'https://example.com/a', ctx));
    expect(ctx.store.quotaUsed(`inspect:${SITE}`, DAY)).toBe(0);
  });

  it('survives a response with no index status', async () => {
    const ctx = testCtx({ routes: [inspectRoute({ inspectionResult: {} })] });
    const out = await inspectUrl(SITE, 'https://example.com/a', ctx);
    expect(out.verdict).toBe('UNKNOWN');
    expect(out.coverageState).toBeNull();
    expect(out.sitemaps).toEqual([]);
    expect(out.richResults).toEqual([]);
  });
});

describe('inspect_url tool', () => {
  async function run(body: unknown, url = 'https://example.com/a') {
    const ctx = testCtx({ routes: [sitesRoute, inspectRoute(body)] });
    return call(await connect(ctx), 'inspect_url', { site: 'example.com', url });
  }

  it('reports an indexed page plainly', async () => {
    const res = await run(indexed);
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/is indexed/i);
    expect(res.text).toContain('Submitted and indexed');
    expect(res.text).toContain('2026-12-20');
    expect(res.text).toContain('FAQ');
    expect(res.text).toContain('Missing field "name"');
  });

  it('explains a robots.txt block', async () => {
    const res = await run(status({ coverageState: 'Blocked by robots.txt', robotsTxtState: 'DISALLOWED', pageFetchState: 'BLOCKED_ROBOTS_TXT' }));
    expect(res.text).toMatch(/not indexed/i);
    expect(res.text).toMatch(/Likely cause: .*robots\.txt/);
  });

  it('explains a noindex', async () => {
    const res = await run(status({ coverageState: "Excluded by 'noindex' tag", indexingState: 'BLOCKED_BY_META_TAG' }));
    expect(res.text).toMatch(/Likely cause: .*noindex/);
  });

  it('explains a canonical chosen by Google', async () => {
    const res = await run(status({ coverageState: 'Duplicate, Google chose different canonical than user', googleCanonical: 'https://example.com/other' }));
    expect(res.text).toMatch(/Likely cause: .*canonical/);
    expect(res.text).toContain('https://example.com/other');
  });

  it('explains a page Google has not seen', async () => {
    const res = await run(status({ coverageState: 'URL is unknown to Google', lastCrawlTime: undefined, pageFetchState: 'PAGE_FETCH_STATE_UNSPECIFIED' }));
    expect(res.text).toMatch(/Likely cause: .*(never|not) .*(seen|discovered)/i);
  });

  it('rejects a URL from another site with a usable message', async () => {
    const res = await run(indexed, 'https://other.test/x');
    expect(res.isError).toBe(true);
    expect(res.text).toContain('sc-domain:example.com');
  });
});

describe('partially indexed pages', () => {
  it('does not call an indexed page "not indexed"', async () => {
    const ctx = testCtx({
      routes: [sitesRoute, inspectRoute(status({ verdict: 'PARTIAL', coverageState: 'Indexed, though blocked by robots.txt', robotsTxtState: 'DISALLOWED' }))],
    });
    const res = await call(await connect(ctx), 'inspect_url', { site: 'example.com', url: 'https://example.com/a' });
    expect(res.text).not.toMatch(/is not indexed/);
    expect(res.text).toMatch(/is indexed, with issues/);
    expect(res.text).toMatch(/robots\.txt/);
  });

  it('keeps the inspection result when the quota counter cannot be saved', async () => {
    const ctx = testCtx({ routes: [inspectRoute(indexed)] });
    ctx.store.quotaAdd = () => {
      throw new Error('database is locked');
    };
    expect((await inspectUrl(SITE, 'https://example.com/a', ctx)).verdict).toBe('PASS');
  });
});
