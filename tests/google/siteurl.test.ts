import { describe, expect, it } from 'vitest';
import { isUnderSite, listSites, normalizeSiteUrl, resolveSite, sitePath } from '../../src/google/siteurl.js';
import { caught, route, testCtx } from '../helpers.js';

const SITES = {
  siteEntry: [
    { siteUrl: 'https://example.com/', permissionLevel: 'siteOwner' },
    { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
    { siteUrl: 'https://www.shop.test/', permissionLevel: 'siteFullUser' },
    { siteUrl: 'https://blog.test/en/', permissionLevel: 'siteRestrictedUser' },
  ],
};
const ctxWithSites = () => testCtx({ routes: [route('GET', '/webmasters/v3/sites', SITES)] });

describe('normalizeSiteUrl', () => {
  it('adds the trailing slash and lowercases the host of a URL-prefix property', () => {
    expect(normalizeSiteUrl('https://Example.com')).toBe('https://example.com/');
    expect(normalizeSiteUrl(' https://Example.com/Blog ')).toBe('https://example.com/Blog/');
  });

  it('lowercases a domain property', () => {
    expect(normalizeSiteUrl('SC-Domain:Example.com')).toBe('sc-domain:example.com');
    expect(normalizeSiteUrl('sc-domain:example.com/')).toBe('sc-domain:example.com');
  });

  it('leaves a bare host as a lowercased host', () => {
    expect(normalizeSiteUrl('Example.com')).toBe('example.com');
  });
});

describe('sitePath', () => {
  it('encodes the property identifier', () => {
    expect(sitePath('sc-domain:example.com')).toBe('sites/sc-domain%3Aexample.com');
    expect(sitePath('https://example.com/')).toBe('sites/https%3A%2F%2Fexample.com%2F');
  });
});

describe('isUnderSite', () => {
  it('accepts any host of a domain property', () => {
    expect(isUnderSite('https://a.example.com/x', 'sc-domain:example.com')).toBe(true);
    expect(isUnderSite('http://example.com/', 'sc-domain:example.com')).toBe(true);
    expect(isUnderSite('https://notexample.com/', 'sc-domain:example.com')).toBe(false);
  });

  it('requires the URL prefix for a URL-prefix property', () => {
    expect(isUnderSite('https://example.com/blog/post', 'https://example.com/blog/')).toBe(true);
    expect(isUnderSite('https://example.com/x', 'https://example.com/blog/')).toBe(false);
    expect(isUnderSite('http://example.com/blog/x', 'https://example.com/blog/')).toBe(false);
  });

  it('rejects things that are not web URLs', () => {
    expect(isUnderSite('not a url', 'sc-domain:example.com')).toBe(false);
    expect(isUnderSite('ftp://example.com/', 'sc-domain:example.com')).toBe(false);
  });
});

describe('resolveSite', () => {
  it('returns an exact match untouched', async () => {
    expect(await resolveSite('https://example.com/', ctxWithSites())).toBe('https://example.com/');
  });

  it('fixes a missing slash or wrong case', async () => {
    expect(await resolveSite('https://EXAMPLE.com', ctxWithSites())).toBe('https://example.com/');
    expect(await resolveSite('SC-DOMAIN:example.com', ctxWithSites())).toBe('sc-domain:example.com');
  });

  it('prefers the domain property for a bare host', async () => {
    expect(await resolveSite('example.com', ctxWithSites())).toBe('sc-domain:example.com');
  });

  it('finds the www URL-prefix property for a bare host', async () => {
    expect(await resolveSite('shop.test', ctxWithSites())).toBe('https://www.shop.test/');
  });

  it('lists the available properties when nothing matches', async () => {
    const err = await caught(resolveSite('https://unknown.test/', ctxWithSites()));
    expect(err.code).toBe('SITE_NOT_FOUND');
    expect(err.message).toContain('unknown.test');
    expect(err.action).toContain('sc-domain:example.com');
    expect(err.action).toContain('https://www.shop.test/');
  });

  it('does not silently swap a URL-prefix request for a different property', async () => {
    const err = await caught(resolveSite('https://blog.test/', ctxWithSites()));
    expect(err.code).toBe('SITE_NOT_FOUND');
    expect(err.action).toContain('https://blog.test/en/');
  });
});

describe('listSites', () => {
  it('asks Google once and reuses the answer', async () => {
    const ctx = ctxWithSites();
    await listSites(ctx);
    await listSites(ctx);
    expect(ctx.fetch.calls).toHaveLength(1);
  });
});

describe('listSites cache across tool calls', () => {
  it('survives the per-call copy of the context', async () => {
    const ctx = ctxWithSites();
    await listSites({ ...ctx });
    await listSites({ ...ctx });
    expect(ctx.fetch.calls).toHaveLength(1);
  });
});
