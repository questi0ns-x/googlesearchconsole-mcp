import { describe, expect, it } from 'vitest';
import { analyticsRoute, call, connect, gscRow, route, testCtx, type FakeCall } from './helpers.js';

const bearer = (c: FakeCall) => c.headers.authorization ?? '';
const SITES = route('GET', '/webmasters/v3/sites', (c: FakeCall) =>
  Response.json({
    siteEntry: bearer(c).endsWith('-work')
      ? [{ siteUrl: 'sc-domain:client.org', permissionLevel: 'siteFullUser' }]
      : [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }],
  }),
);
const routes = [SITES, analyticsRoute(() => [gscRow(['q'], 5, 50, 3)])];

describe('several Google accounts', () => {
  it('lists the properties of every stored account and says which account each belongs to', async () => {
    const ctx = testCtx({ routes, profiles: ['default', 'work'] });
    const res = await call(await connect(ctx), 'list_sites', {});
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/\| sc-domain:example\.com \| domain \| owner \| default \|/);
    expect(res.text).toMatch(/\| sc-domain:client\.org \| domain \| full \| work \|/);
    expect(res.text).toMatch(/account: "work"/);
    expect((res.data as { sites: Array<{ site: string; account: string }> }).sites).toContainEqual(expect.objectContaining({ site: 'sc-domain:client.org', account: 'work' }));
  });

  it('keeps the single-account output unchanged', async () => {
    const res = await call(await connect(testCtx({ routes })), 'list_sites', {});
    expect(res.text).not.toMatch(/account/i);
    expect(res.text).toContain('| sc-domain:example.com | domain | owner |');
  });

  it('runs a tool as the account named in the call', async () => {
    const ctx = testCtx({ routes, profiles: ['default', 'work'] });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'client.org', account: 'work', dimensions: ['query'] });
    expect(res.isError).toBe(false);
    const query = ctx.fetch.calls.find((c) => c.url.includes('/searchAnalytics/query'))!;
    expect(bearer(query)).toBe('Bearer test-access-token-work');
    expect(query.url).toContain(encodeURIComponent('sc-domain:client.org'));
  });

  it('does not find another account\'s property without naming the account', async () => {
    const ctx = testCtx({ routes, profiles: ['default', 'work'] });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'client.org', dimensions: ['query'] });
    expect(res.isError).toBe(true);
  });

  it('rejects an account that has no stored sign-in and lists the ones that do', async () => {
    const ctx = testCtx({ routes, profiles: ['default', 'work'] });
    const res = await call(await connect(ctx), 'search_analytics', { site: 'example.com', account: 'nobody' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('"nobody"');
    expect(res.text).toMatch(/default, work/);
    expect(ctx.fetch.calls).toHaveLength(0);
  });

  it('rejects an account name that could be a file path', async () => {
    const ctx = testCtx({ routes, profiles: ['default'] });
    const res = await call(await connect(ctx), 'auth_login', { account: '../../etc/passwd' });
    expect(res.isError).toBe(true);
  });

  it('can start a sign-in for a new account', async () => {
    const ctx = testCtx({ routes, profiles: ['default'] });
    const res = await call(await connect(ctx), 'auth_login', { account: 'agency' });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('https://accounts.google.com/');
    expect(res.text).toContain('agency');
  });

  it('offers the account argument on Google tools only', async () => {
    const { tools } = await (await connect(testCtx({ routes }))).listTools();
    const has = (name: string) => 'account' in ((tools.find((t) => t.name === name)!.inputSchema.properties ?? {}) as object);
    expect(['search_analytics', 'inspect_url', 'index_report', 'list_sites', 'auth_login', 'add_note'].map(has)).toEqual([true, true, true, true, true, true]);
    expect(['check_page', 'sitemap_urls', 'read_skill', 'delete_note'].map(has)).toEqual([false, false, false, false]);
  });
});
