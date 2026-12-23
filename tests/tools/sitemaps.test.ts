import { describe, expect, it } from 'vitest';
import { call, callsOf, connect, route, testCtx, type FakeRoute } from '../helpers.js';

const SITE = 'sc-domain:example.com';
const MAP = 'https://example.com/sitemap.xml';
const MAP_PATH = '/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml';
const WRITE = { GSC_ALLOW_WRITE: '1' };
const DESTRUCTIVE = { GSC_ALLOW_DESTRUCTIVE: '1' };

const entry = {
  path: MAP,
  lastSubmitted: '2026-12-01T08:00:00Z',
  lastDownloaded: '2026-12-20T09:30:00Z',
  isPending: false,
  isSitemapsIndex: false,
  type: 'sitemap',
  warnings: '2',
  errors: '1',
  contents: [
    { type: 'web', submitted: '120' },
    { type: 'image', submitted: '30' },
  ],
};
const routes = (): FakeRoute[] => [
  route('PUT', '/sitemaps/', () => new Response(null, { status: 204 })),
  route('DELETE', '/sitemaps/', () => new Response(null, { status: 204 })),
  route('GET', '/sitemaps/', entry),
  route('GET', '/sitemaps', { sitemap: [entry, { path: 'https://example.com/news.xml', isPending: true, type: 'sitemap' }] }),
  route('GET', '/webmasters/v3/sites', { siteEntry: [{ siteUrl: SITE, permissionLevel: 'siteOwner' }] }),
];

describe('list_sitemaps', () => {
  it('shows status and the total of submitted URLs', async () => {
    const ctx = testCtx({ routes: routes() });
    const res = await call(await connect(ctx), 'list_sitemaps', { site: 'example.com' });
    expect(res.isError).toBe(false);
    expect(res.text).toContain(`| ${MAP} | sitemap | 2026-12-01 | 2026-12-20 | no | 1 | 2 | 150 |`);
    expect(res.text).toContain('| https://example.com/news.xml | sitemap | – | – | yes | 0 | 0 | 0 |');
    expect(res.text).toMatch(/1 sitemap .*error/i);
  });

  it('passes a sitemap index through', async () => {
    const ctx = testCtx({ routes: routes() });
    await call(await connect(ctx), 'list_sitemaps', { site: 'example.com', sitemap_index: 'https://example.com/index.xml' });
    expect(ctx.fetch.calls.at(-1)!.url).toContain('sitemapIndex=https%3A%2F%2Fexample.com%2Findex.xml');
  });

  it('says so when nothing was submitted', async () => {
    const ctx = testCtx({ routes: [route('GET', '/sitemaps', {}), ...routes()] });
    const res = await call(await connect(ctx), 'list_sitemaps', { site: 'example.com' });
    expect(res.text).toMatch(/no sitemaps/i);
  });
});

describe('get_sitemap', () => {
  it('reads one sitemap by its encoded path', async () => {
    const ctx = testCtx({ routes: routes() });
    const res = await call(await connect(ctx), 'get_sitemap', { site: 'example.com', sitemap_url: MAP });
    expect(ctx.fetch.calls.at(-1)!.url).toBe(`https://www.googleapis.com${MAP_PATH}`);
    expect(res.text).toContain('web: 120');
    expect(res.text).toContain('image: 30');
  });
});

describe('tiers', () => {
  const names = async (env: Record<string, string>) =>
    (await (await connect(testCtx({ env, routes: routes() }))).listTools()).tools.map((t) => t.name);

  it('hides both write tools by default', async () => {
    const list = await names({});
    expect(list).toContain('list_sitemaps');
    expect(list).not.toContain('submit_sitemap');
    expect(list).not.toContain('delete_sitemap');
  });

  it('exposes submit but not delete with write access', async () => {
    const list = await names(WRITE);
    expect(list).toContain('submit_sitemap');
    expect(list).not.toContain('delete_sitemap');
  });

  it('exposes delete with destructive access', async () => {
    expect(await names(DESTRUCTIVE)).toContain('delete_sitemap');
  });
});

describe('submit_sitemap', () => {
  it('submits, records it and shows the resulting status', async () => {
    const ctx = testCtx({ env: WRITE, routes: routes() });
    const res = await call(await connect(ctx), 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    expect(res.isError).toBe(false);
    const puts = callsOf(ctx, 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0]!.url).toBe(`https://www.googleapis.com${MAP_PATH}`);
    expect(ctx.store.auditTail(1)[0]).toMatchObject({ tool: 'submit_sitemap', outcome: 'success', site: SITE, target: MAP });
    expect(res.text).toMatch(/submitted/i);
  });

  it('skips a repeat within 24 hours unless forced', async () => {
    const ctx = testCtx({ env: WRITE, routes: routes() });
    const client = await connect(ctx);
    await call(client, 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    const again = await call(client, 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    expect(again.isError).toBe(false);
    expect(again.text).toMatch(/already submitted/i);
    expect(callsOf(ctx, 'PUT')).toHaveLength(1);
    await call(client, 'submit_sitemap', { site: 'example.com', sitemap_url: MAP, force: true });
    expect(callsOf(ctx, 'PUT')).toHaveLength(2);
  });

  it('previews without sending', async () => {
    const ctx = testCtx({ env: WRITE, routes: routes() });
    const res = await call(await connect(ctx), 'submit_sitemap', { site: 'example.com', sitemap_url: MAP, dry_run: true });
    expect(res.text).toContain('PUT');
    expect(callsOf(ctx, 'PUT')).toHaveLength(0);
  });

  it('refuses a sitemap hosted outside the property', async () => {
    const ctx = testCtx({ env: WRITE, routes: routes() });
    const res = await call(await connect(ctx), 'submit_sitemap', { site: 'example.com', sitemap_url: 'https://other.test/sitemap.xml' });
    expect(res.isError).toBe(true);
    expect(callsOf(ctx, 'PUT')).toHaveLength(0);
  });

  it('explains re-authentication when the sign-in is read-only', async () => {
    const ctx = testCtx({ env: WRITE, routes: routes(), auth: { canWrite: false } });
    const res = await call(await connect(ctx), 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('gsc-mcp auth');
    expect(callsOf(ctx, 'PUT')).toHaveLength(0);
  });

  it('does not remember a submit that failed', async () => {
    const failing = route('PUT', '/sitemaps/', () => Response.json({ error: { message: 'nope' } }, { status: 403 }));
    const ctx = testCtx({ env: WRITE, routes: [failing, ...routes()] });
    const client = await connect(ctx);
    await call(client, 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    const again = await call(client, 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    expect(again.text).not.toMatch(/already submitted/i);
    expect(callsOf(ctx, 'PUT')).toHaveLength(2);
  });
});

describe('delete_sitemap', () => {
  it('needs the sitemap URL as confirmation', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'delete_sitemap', { site: 'example.com', sitemap_url: MAP });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`"${MAP}"`);
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
  });

  it('deletes with the exact confirmation', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'delete_sitemap', { site: 'example.com', sitemap_url: MAP, confirm: MAP });
    expect(res.isError).toBe(false);
    expect(callsOf(ctx, 'DELETE')[0]!.url).toBe(`https://www.googleapis.com${MAP_PATH}`);
    expect(ctx.store.auditTail(1)[0]).toMatchObject({ tool: 'delete_sitemap', outcome: 'success' });
  });

  it('lets the sitemap be submitted again right after a delete', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const client = await connect(ctx);
    await call(client, 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    await call(client, 'delete_sitemap', { site: 'example.com', sitemap_url: MAP, confirm: MAP });
    await call(client, 'submit_sitemap', { site: 'example.com', sitemap_url: MAP });
    expect(callsOf(ctx, 'PUT')).toHaveLength(2);
  });
});
