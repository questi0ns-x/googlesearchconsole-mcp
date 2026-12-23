import { describe, expect, it } from 'vitest';
import { call, callsOf, connect, route, testCtx, type FakeRoute } from '../helpers.js';

const SITES = {
  siteEntry: [
    { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
    { siteUrl: 'https://www.shop.test/', permissionLevel: 'siteFullUser' },
    { siteUrl: 'https://pending.test/', permissionLevel: 'siteUnverifiedUser' },
  ],
};
const routes = (): FakeRoute[] => [
  route('DELETE', '/webmasters/v3/sites/', () => new Response(null, { status: 204 })),
  route('PUT', '/webmasters/v3/sites/', () => new Response(null, { status: 204 })),
  route('GET', '/webmasters/v3/sites/', { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }),
  route('GET', '/webmasters/v3/sites', SITES),
];
const DESTRUCTIVE = { GSC_ALLOW_DESTRUCTIVE: '1' };

describe('list_sites', () => {
  it('lists verified properties with their type and permission', async () => {
    const res = await call(await connect(testCtx({ routes: routes() })), 'list_sites');
    expect(res.isError).toBe(false);
    expect(res.text).toContain('sc-domain:example.com');
    expect(res.text).toContain('domain');
    expect(res.text).toContain('https://www.shop.test/');
    expect(res.text).not.toContain('pending.test');
    expect(res.text).toMatch(/1 unverified/);
  });

  it('includes unverified properties on request', async () => {
    const res = await call(await connect(testCtx({ routes: routes() })), 'list_sites', { include_unverified: true });
    expect(res.text).toContain('https://pending.test/');
  });

  it('explains what to do when the account has no properties', async () => {
    const ctx = testCtx({ routes: [route('GET', '/webmasters/v3/sites', {})] });
    const res = await call(await connect(ctx), 'list_sites');
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/no .*properties/i);
  });
});

describe('get_site', () => {
  it('resolves a near-miss identifier before asking Google', async () => {
    const ctx = testCtx({ routes: routes() });
    const res = await call(await connect(ctx), 'get_site', { site: 'example.com' });
    expect(res.text).toContain('sc-domain:example.com');
    expect(ctx.fetch.calls.at(-1)!.url).toContain('/sites/sc-domain%3Aexample.com');
  });
});

describe('write tools are hidden unless enabled', () => {
  it('does not expose add_site or delete_site by default', async () => {
    const names = (await (await connect(testCtx({ routes: routes() }))).listTools()).tools.map((t) => t.name);
    expect(names).toContain('list_sites');
    expect(names).not.toContain('add_site');
    expect(names).not.toContain('delete_site');
  });
});

describe('delete_site', () => {
  it('previews without calling Google and records the preview', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com', dry_run: true });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('DELETE');
    expect(res.text).toContain('sc-domain%3Aexample.com');
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
    expect(ctx.store.auditTail(1)[0]).toMatchObject({ tool: 'delete_site', outcome: 'dry_run', site: 'sc-domain:example.com' });
  });

  it('refuses without the confirm value and names it', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('confirm');
    expect(res.text).toContain('sc-domain:example.com');
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
    expect(ctx.store.auditTail(1)[0]!.outcome).toBe('blocked');
  });

  it('refuses a confirm value that names something else', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com', confirm: 'example.com' });
    expect(res.isError).toBe(true);
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
  });

  it('explains re-authentication when the sign-in is read-only', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes(), auth: { canWrite: false } });
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('gsc-mcp auth');
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
  });

  it('deletes with the exact confirm value and records it', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(false);
    const deletes = callsOf(ctx, 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toBe('https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com');
    expect(ctx.store.auditTail(1)[0]).toMatchObject({ tool: 'delete_site', outcome: 'success' });
  });

  it('asks the person when the client can, and stops if they decline', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const client = await connect(ctx, undefined, { elicit: 'decline' });
    const res = await call(client, 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/declined/i);
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
    expect(ctx.store.auditTail(1)[0]!.outcome).toBe('blocked');
  });

  it('proceeds when the person accepts the prompt', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const client = await connect(ctx, undefined, { elicit: 'accept' });
    const res = await call(client, 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(false);
    expect(callsOf(ctx, 'DELETE')).toHaveLength(1);
  });

  it('records a failure from Google', async () => {
    const ctx = testCtx({
      env: DESTRUCTIVE,
      routes: [route('DELETE', '/sites/', () => Response.json({ error: { message: 'nope' } }, { status: 403 })), ...routes()],
    });
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(true);
    expect(ctx.store.auditTail(1)[0]!.outcome).toBe('error');
  });
});

describe('add_site', () => {
  it('adds a normalised URL-prefix property', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'add_site', { site_url: 'https://New.test' });
    expect(res.isError).toBe(false);
    expect(callsOf(ctx, 'PUT')[0]!.url).toBe('https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fnew.test%2F');
    expect(res.text).toMatch(/verif/i);
  });

  it('rejects an identifier that is neither a URL nor a domain property', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'add_site', { site_url: 'new.test' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('sc-domain:new.test');
    expect(callsOf(ctx, 'PUT')).toHaveLength(0);
  });

  it('refuses platform profile properties', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const res = await call(await connect(ctx), 'add_site', { site_url: 'sc-creator-profile:abc' });
    expect(res.isError).toBe(true);
    expect(callsOf(ctx, 'PUT')).toHaveLength(0);
  });
});

describe('destructive actions fail closed', () => {
  it('does not delete when the confirmation prompt breaks', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const client = await connect(ctx, undefined, { elicit: 'throw' });
    const res = await call(client, 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(true);
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
    expect(ctx.store.auditTail(1)[0]!.outcome).toBe('blocked');
  });

  it('writes an attempt row before the change and a success row after', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    await call(await connect(ctx), 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(ctx.store.auditTail(2).map((r) => r.outcome)).toEqual(['success', 'attempt']);
  });

  it('still reports success when the audit log fails after the change', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    const real = ctx.store.audit.bind(ctx.store);
    ctx.store.audit = (entry) => {
      if (entry.outcome === 'success') throw new Error('database is locked');
      real(entry);
    };
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('Deleted');
    expect(callsOf(ctx, 'DELETE')).toHaveLength(1);
  });

  it('does not make the change when the attempt cannot be recorded', async () => {
    const ctx = testCtx({ env: DESTRUCTIVE, routes: routes() });
    ctx.store.audit = () => {
      throw new Error('database is locked');
    };
    const res = await call(await connect(ctx), 'delete_site', { site: 'example.com', confirm: 'sc-domain:example.com' });
    expect(res.isError).toBe(true);
    expect(callsOf(ctx, 'DELETE')).toHaveLength(0);
  });
});
