import { describe, expect, it } from 'vitest';
import { inspectMany } from '../../src/tools/inspection.js';
import { call, connect, EXAMPLE_SITES, inspectionCalls, inspectRoute, testCtx } from '../helpers.js';

const SITE = 'sc-domain:example.com';
const DAY = '2026-12-23';
const u = (p: string) => `https://example.com/${p}`;

describe('inspectMany', () => {
  it('sends only as many inspections as the daily budget has left, even when they race', async () => {
    const ctx = testCtx({ routes: [inspectRoute({})] });
    ctx.store.quotaAdd(`inspect:${SITE}`, DAY, 1999);
    const out = await inspectMany(ctx, SITE, [u('a'), u('b'), u('c')], { concurrency: 3 });
    expect(inspectionCalls(ctx)).toHaveLength(1);
    expect(out.results).toHaveLength(1);
    expect(out.skipped).toHaveLength(2);
    expect(out.stoppedBy).toBe('quota');
    expect(ctx.store.quotaUsed(`inspect:${SITE}`, DAY)).toBe(2000);
  });

  it('keeps going after a URL fails and reports the failure', async () => {
    const ctx = testCtx({ routes: [inspectRoute({ [u('bad')]: 'error' })] });
    const out = await inspectMany(ctx, SITE, [u('a'), u('bad'), u('c')], { concurrency: 1 });
    expect(out.results.map((r) => [r.url, r.summary ? 'ok' : 'failed'])).toEqual([[u('a'), 'ok'], [u('bad'), 'failed'], [u('c'), 'ok']]);
    expect(out.results[1]!.error).toMatch(/Invalid URL/);
    expect(ctx.store.quotaUsed(`inspect:${SITE}`, DAY)).toBe(2);
  });

  it('stops when time is up and says what is left', async () => {
    let t = Date.parse('2026-12-23T20:00:00Z');
    const ctx = testCtx({ routes: [inspectRoute({})] });
    ctx.now = () => new Date((t += 10_000));
    const out = await inspectMany(ctx, SITE, [u('a'), u('b'), u('c'), u('d')], { concurrency: 1, deadline: Date.parse('2026-12-23T20:00:45Z') });
    expect(out.stoppedBy).toBe('time');
    expect(out.results.length).toBeLessThan(4);
    expect(out.results.length + out.skipped.length).toBe(4);
  });
});

describe('inspect_urls', () => {
  const routes = [EXAMPLE_SITES, inspectRoute({ [u('hidden')]: 'noindex', [u('thin')]: 'crawled', [u('odd')]: 'unknown', [u('bad')]: 'error' })];

  it('reports the index status of each URL with counts and causes', async () => {
    const ctx = testCtx({ routes });
    const res = await call(await connect(ctx), 'inspect_urls', { site: 'example.com', urls: [u('ok'), u('hidden'), u('thin'), u('odd'), u('bad')] });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('5 URLs: 1 indexed, 2 not indexed, 1 unknown, 1 failed');
    expect(res.text).toMatch(/\| https:\/\/example\.com\/hidden \| not indexed \| Excluded by 'noindex' tag \| the page has a noindex robots meta tag\. \|/);
    expect(res.text).toMatch(/\| https:\/\/example\.com\/ok \| indexed \|/);
    expect(res.text).toMatch(/\| https:\/\/example\.com\/bad \| failed \|/);
    expect(res.text).toMatch(/Inspections left today for this property: 1,996/);
  });

  it('says which URLs were left out when the budget runs out', async () => {
    const ctx = testCtx({ routes });
    ctx.store.quotaAdd(`inspect:${SITE}`, DAY, 1999);
    const res = await call(await connect(ctx), 'inspect_urls', { site: 'example.com', urls: [u('a'), u('b'), u('c')] });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/2 URLs were not inspected: today's inspection quota/);
    expect(res.text).toContain(u('c'));
  });

  it('removes duplicates and rejects URLs outside the property before spending quota', async () => {
    const ctx = testCtx({ routes });
    const dup = await call(await connect(ctx), 'inspect_urls', { site: 'example.com', urls: [u('a'), u('a')] });
    expect(dup.text).toContain('1 URL: 1 indexed');
    const outside = await call(await connect(ctx), 'inspect_urls', { site: 'example.com', urls: [u('a'), 'https://other.net/x'] });
    expect(outside.isError).toBe(true);
    expect(outside.text).toContain('https://other.net/x');
    expect(inspectionCalls(ctx)).toHaveLength(1);
  });
});
