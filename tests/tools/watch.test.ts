import { describe, expect, it } from 'vitest';
import { call, connect, EXAMPLE_SITES, inspectionCalls, inspectRoute, route, sitemapRoutes, testCtx, type FakeIndexState } from '../helpers.js';

const u = (p: string) => `https://example.com/${p}`;

function setup(initial: string[] = [u('a'), u('b'), u('c'), u('d')]) {
  const world = { urls: initial, states: {} as Record<string, FakeIndexState>, time: Date.parse('2026-12-23T20:00:00Z') };
  const ctx = testCtx({ routes: [...sitemapRoutes(() => world.urls), EXAMPLE_SITES, inspectRoute(world.states)] });
  ctx.now = () => new Date(world.time);
  const tool = async (name: string, args: Record<string, unknown> = {}) => call(await connect(ctx), name, { site: 'example.com', ...args });
  return { world, ctx, tool };
}
const DAY_MS = 86_400_000;

describe('index watch', () => {
  it('starts from the property sitemaps and counts what it will watch', async () => {
    const { tool, world } = setup([u('a'), u('b'), 'https://elsewhere.net/x']);
    const res = await tool('index_watch_start');
    expect(res.isError).toBe(false);
    expect(res.text).toContain('Watching 2 URLs');
    expect(res.text).toMatch(/1 URL in the sitemaps is outside this property/);
    world.urls = [u('a'), u('c'), u('d')];
    const again = await tool('index_watch_start');
    expect(again.text).toContain('Watching 3 URLs');
    expect(again.text).toMatch(/2 added, 1 removed/);
  });

  it('explains what to do when the property has no sitemaps', async () => {
    const ctx = testCtx({ routes: [route('GET', '/sitemaps', {}), EXAMPLE_SITES] });
    const res = await call(await connect(ctx), 'index_watch_start', { site: 'example.com' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/no sitemaps/i);
    expect(res.text).toMatch(/sitemaps/);
  });

  it('refuses to run before it was started', async () => {
    const { tool } = setup();
    const res = await tool('index_watch_run');
    expect(res.isError).toBe(true);
    expect(res.text).toContain('index_watch_start');
  });

  it('inspects never-seen URLs first, then the stalest, within the budget', async () => {
    const { tool, ctx, world } = setup();
    await tool('index_watch_start');
    const first = await tool('index_watch_run', { budget: 3 });
    expect(first.text).toContain('Inspected 3 of 4 watched URLs');
    expect(first.text).toMatch(/1 has never been inspected/);
    expect(inspectionCalls(ctx).sort()).toEqual([u('a'), u('b'), u('c')]);
    world.time += DAY_MS;
    await tool('index_watch_run', { budget: 2 });
    expect(inspectionCalls(ctx).slice(3)[0]).toBe(u('d'));
    expect(inspectionCalls(ctx)).toHaveLength(5);
  });

  it('reports pages that entered or left the index since the previous pass', async () => {
    const { tool, world } = setup();
    world.states[u('b')] = 'crawled';
    await tool('index_watch_start');
    const first = await tool('index_watch_run');
    expect(first.text).not.toMatch(/left the index|entered the index/);
    world.time += DAY_MS;
    world.states[u('a')] = 'noindex';
    world.states[u('b')] = 'indexed';
    const second = await tool('index_watch_run');
    expect(second.text).toMatch(/1 left the index:\s+- https:\/\/example\.com\/a/);
    expect(second.text).toMatch(/1 entered the index:\s+- https:\/\/example\.com\/b/);
    const report = await tool('index_report');
    expect(report.text).toMatch(/Left the index[\s\S]*https:\/\/example\.com\/a/);
    expect(report.text).toMatch(/Entered the index[\s\S]*https:\/\/example\.com\/b/);
  });

  it('builds the page indexing report Google has no API for', async () => {
    const { tool, world } = setup([u('a'), u('b'), u('c'), u('d'), u('e'), u('f')]);
    Object.assign(world.states, { [u('b')]: 'noindex', [u('c')]: 'crawled', [u('d')]: 'crawled', [u('e')]: 'canonical' });
    await tool('index_watch_start');
    await tool('index_watch_run', { budget: 5 });
    const res = await tool('index_report');
    expect(res.isError).toBe(false);
    expect(res.text).toContain('6 URLs watched · 5 inspected · 1 never inspected');
    expect(res.text).toContain('Indexed: 2 (40.0% of inspected)');
    expect(res.text).toContain('Not indexed: 3');
    expect(res.text).toMatch(/\| Crawled - currently not indexed \| 2 \|/);
    expect(res.text).toMatch(/\| Excluded by 'noindex' tag \| 1 \|/);
    expect(res.text.indexOf('Crawled - currently')).toBeLessThan(res.text.indexOf("Excluded by 'noindex'"));
    expect(res.text).toMatch(/Google chose a different canonical[\s\S]*https:\/\/example\.com\/e[\s\S]*https:\/\/example\.com\/other/);
    expect(res.text).toMatch(/partial/i);
    const data = res.data as { indexed: number; notIndexed: number; reasons: Array<{ coverage: string; count: number }> };
    expect(data).toMatchObject({ indexed: 2, notIndexed: 3 });
  });

  it('lists every URL behind one reason on request', async () => {
    const { tool, world } = setup();
    Object.assign(world.states, { [u('c')]: 'crawled', [u('d')]: 'crawled', [u('b')]: 'noindex' });
    await tool('index_watch_start');
    await tool('index_watch_run');
    const res = await tool('index_report', { reason: 'crawled' });
    expect(res.text).toContain(u('c'));
    expect(res.text).toContain(u('d'));
    expect(res.text).not.toContain(u('b'));
  });

  it('keeps the last known status when an inspection fails, and says so', async () => {
    const { tool, world } = setup([u('a'), u('b')]);
    await tool('index_watch_start');
    await tool('index_watch_run');
    world.time += DAY_MS;
    world.states[u('a')] = 'error';
    const run = await tool('index_watch_run');
    expect(run.text).toMatch(/1 could not be inspected/);
    const report = await tool('index_report');
    expect(report.text).toContain('Indexed: 2');
    expect(report.text).toMatch(/1 URL could not be inspected on its last attempt/);
  });

  it('stops at the daily quota and is resumable', async () => {
    const { tool, ctx } = setup();
    await tool('index_watch_start');
    ctx.store.quotaAdd('inspect:sc-domain:example.com', '2026-12-23', 1998);
    const res = await tool('index_watch_run');
    expect(res.isError).toBe(false);
    expect(res.text).toContain('Inspected 2 of 4 watched URLs');
    expect(res.text).toMatch(/quota/i);
    expect(inspectionCalls(ctx)).toHaveLength(2);
  });

  it('says there is nothing to report before the first run', async () => {
    const { tool } = setup();
    expect((await tool('index_report')).text).toMatch(/index_watch_start/);
    await tool('index_watch_start');
    expect((await tool('index_report')).text).toMatch(/index_watch_run/);
  });

  it('stops watching, keeping history unless asked to purge', async () => {
    const { tool } = setup();
    await tool('index_watch_start');
    await tool('index_watch_run');
    const stopped = await tool('index_watch_stop');
    expect(stopped.text).toMatch(/stopped/i);
    expect((await tool('index_watch_run')).isError).toBe(true);
    expect((await tool('index_report')).text).toContain('Indexed: 4');
    const purged = await tool('index_watch_stop', { purge: true });
    expect(purged.text).toMatch(/deleted/i);
    expect((await tool('index_report')).text).toMatch(/index_watch_start/);
  });

  it('marks the tools that change local data as not read-only', async () => {
    const { ctx } = setup();
    const { tools } = await (await connect(ctx)).listTools();
    const hint = (name: string) => tools.find((t) => t.name === name)!.annotations!.readOnlyHint;
    expect(hint('index_watch_start')).toBe(false);
    expect(hint('index_watch_stop')).toBe(false);
    expect(hint('index_report')).toBe(true);
  });
});
