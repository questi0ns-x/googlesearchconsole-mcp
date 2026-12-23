import { describe, expect, it } from 'vitest';
import { call, connect, route, testCtx, type FakeCall } from '../helpers.js';

const SUGGEST = route('GET', 'suggestqueries.google.com', (c: FakeCall) => {
  const q = new URL(c.url).searchParams.get('q') ?? '';
  if (q === 'zapatillas running') return Response.json([q, ['zapatillas running hombre', 'zapatillas running mujer', 'zapatillas running']]);
  if (q === 'zapatillas running a') return Response.json([q, ['zapatillas running asics', 'zapatillas running hombre']]);
  return Response.json([q, []]);
});

const dfs = (result: unknown, extra: Record<string, unknown> = {}) => ({ status_code: 20000, status_message: 'Ok.', cost: 0.075, tasks: [{ status_code: 20000, status_message: 'Ok.', cost: 0.075, result, ...extra }] });
const CREDS = { DATAFORSEO_LOGIN: 'me@example.com', DATAFORSEO_PASSWORD: 'p4ss-very-secret' };

const VOLUME = route('POST', '/v3/keywords_data/google_ads/search_volume/live', dfs([
  { keyword: 'zapatillas running', search_volume: 74000, competition: 'HIGH', competition_index: 100, cpc: 0.42, monthly_searches: [{ year: 2026, month: 11, search_volume: 90500 }, { year: 2026, month: 10, search_volume: 60500 }] },
  { keyword: 'zapatillas trail', search_volume: null, competition: null, cpc: null, monthly_searches: null },
]));
const SERP = route('POST', '/v3/serp/google/organic/live/regular', dfs([{ keyword: 'zapatillas running', se_results_count: 1200000, items: [
  { type: 'organic', rank_group: 1, rank_absolute: 1, domain: 'www.shop.com', title: 'Zapatillas', url: 'https://www.shop.com/running' },
  { type: 'paid', rank_group: 1, rank_absolute: 2, domain: 'ads.com', title: 'Ad', url: 'https://ads.com/' },
  { type: 'organic', rank_group: 2, rank_absolute: 3, domain: 'example.com', title: 'Guía | running', url: 'https://example.com/guia' },
] }]));
const RANKED = route('POST', '/v3/dataforseo_labs/google/ranked_keywords/live', dfs([{ target: 'example.com', total_count: 5321, items: [
  { keyword_data: { keyword: 'guia running', keyword_info: { search_volume: 880, cpc: 0.2 } }, ranked_serp_element: { serp_item: { rank_absolute: 4, url: 'https://example.com/guia', etv: 61.5 } } },
] }]));
const BACKLINKS = route('POST', '/v3/backlinks/summary/live', dfs([{ target: 'example.com', rank: 312, backlinks: 15400, referring_domains: 820, referring_main_domains: 790, referring_ips: 640, broken_backlinks: 12, referring_domains_nofollow: 100 }]));

async function setup(env: Record<string, string> = {}, routes = [SUGGEST, VOLUME, SERP, RANKED, BACKLINKS]) {
  const ctx = testCtx({ routes, env });
  const client = await connect(ctx);
  return { ctx, client, tool: (name: string, args: Record<string, unknown> = {}) => call(client, name, args) };
}

describe('keyword_ideas (free)', () => {
  it('lists Google autocomplete suggestions without a provider key', async () => {
    const { tool, ctx } = await setup();
    const res = await tool('keyword_ideas', { keyword: 'zapatillas running', language: 'es', country: 'es' });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('zapatillas running hombre');
    expect(res.text).toContain('zapatillas running mujer');
    expect(res.text).toMatch(/no search volume/i);
    const url = new URL(ctx.fetch.calls[0]!.url);
    expect(url.searchParams.get('hl')).toBe('es');
    expect(url.searchParams.get('gl')).toBe('es');
    expect((res.data as { ideas: string[] }).ideas).toEqual(['zapatillas running hombre', 'zapatillas running mujer']);
  });

  it('expands with a letter after the keyword and removes repeats', async () => {
    const { tool, ctx } = await setup();
    const res = await tool('keyword_ideas', { keyword: 'zapatillas running', expand: true });
    expect((res.data as { ideas: string[] }).ideas).toEqual(['zapatillas running hombre', 'zapatillas running mujer', 'zapatillas running asics']);
    expect(ctx.fetch.calls).toHaveLength(27);
  });

  it('says so when Google suggests nothing', async () => {
    const { tool } = await setup();
    expect((await tool('keyword_ideas', { keyword: 'xqzv' })).text).toMatch(/no suggestions/i);
  });

  it('asks for provider credentials when volumes are requested without them', async () => {
    const { tool } = await setup();
    const res = await tool('keyword_ideas', { keyword: 'zapatillas running', volumes: true });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('DATAFORSEO_LOGIN');
  });
});

describe('provider tools', () => {
  it('do not exist without credentials', async () => {
    const { client } = await setup();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('keyword_ideas');
    for (const n of ['keyword_data', 'serp_results', 'domain_keywords', 'backlinks_overview']) expect(names).not.toContain(n);
  });

  it('exist with credentials and say they cost money', async () => {
    const { client } = await setup(CREDS);
    const tools = (await client.listTools()).tools;
    for (const n of ['keyword_data', 'serp_results', 'domain_keywords', 'backlinks_overview']) {
      expect(tools.find((t) => t.name === n)?.description).toMatch(/DataForSEO.*(paid|cost|charge)/i);
    }
  });

  it('keyword_data reports volume, CPC and competition, and what the request cost', async () => {
    const { tool, ctx } = await setup(CREDS);
    const res = await tool('keyword_data', { keywords: ['zapatillas running', 'zapatillas trail'], country: 'es', language: 'es' });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/\| zapatillas running \| 74,000 \| 0\.42 \| HIGH \| 90,500 \(2026-11\) \|/);
    expect(res.text).toMatch(/\| zapatillas trail \| – \| – \| – \| – \|/);
    expect(res.text).toContain('$0.075');
    expect(res.text).not.toContain('p4ss-very-secret');
    const sent = ctx.fetch.calls[0]!;
    expect(sent.headers.authorization).toBe(`Basic ${Buffer.from('me@example.com:p4ss-very-secret').toString('base64')}`);
    expect(sent.body).toEqual([{ keywords: ['zapatillas running', 'zapatillas trail'], location_code: 2724, language_code: 'es' }]);
  });

  it('serp_results lists organic results only and marks a domain', async () => {
    const { tool } = await setup(CREDS);
    const res = await tool('serp_results', { keyword: 'zapatillas running', country: 'es', language: 'es', domain: 'example.com' });
    expect(res.text).toMatch(/\| 1 \| www\.shop\.com \| Zapatillas \| https:\/\/www\.shop\.com\/running \|/);
    expect(res.text).toMatch(/\| 2 \| example\.com/);
    expect(res.text).toContain('Guía \\| running');
    expect(res.text).not.toContain('ads.com');
    expect(res.text).toMatch(/example\.com ranks at organic position 2/);
  });

  it('serp_results says when the domain is not in the results', async () => {
    const { tool } = await setup(CREDS);
    expect((await tool('serp_results', { keyword: 'zapatillas running', domain: 'nowhere.org' })).text).toMatch(/nowhere\.org is not in the first/);
  });

  it('domain_keywords lists what a domain ranks for', async () => {
    const { tool, ctx } = await setup(CREDS);
    const res = await tool('domain_keywords', { domain: 'https://www.example.com/page', limit: 10 });
    expect(res.text).toMatch(/\| guia running \| 4 \| 880 \| https:\/\/example\.com\/guia \|/);
    expect(res.text).toMatch(/5,321/);
    expect(res.text).toMatch(/estimate/i);
    expect((ctx.fetch.calls[0]!.body as Array<{ target: string }>)[0]!.target).toBe('example.com');
  });

  it('backlinks_overview summarises links to a domain', async () => {
    const { tool } = await setup(CREDS);
    const res = await tool('backlinks_overview', { domain: 'example.com' });
    expect(res.text).toMatch(/Backlinks: 15,400/);
    expect(res.text).toMatch(/Referring domains: 820/);
    expect(res.text).toMatch(/not Google's/i);
  });

  it('reports a provider error without leaking the credentials', async () => {
    const denied = route('POST', '/v3/keywords_data/google_ads/search_volume/live', () => Response.json({ status_code: 40100, status_message: 'You are not authorized to access this resource.', tasks: [] }, { status: 401 }));
    const { tool } = await setup(CREDS, [denied]);
    const res = await tool('keyword_data', { keywords: ['x'] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not authorized/i);
    expect(res.text).toContain('DATAFORSEO_PASSWORD');
    expect(res.text).not.toContain('p4ss-very-secret');
  });

  it('reports a task-level error', async () => {
    const bad = route('POST', '/v3/serp/google/organic/live/regular', () => Response.json({ status_code: 20000, status_message: 'Ok.', cost: 0, tasks: [{ status_code: 40501, status_message: "Invalid Field: 'location_code'.", result: null }] }));
    const { tool } = await setup(CREDS, [bad]);
    const res = await tool('serp_results', { keyword: 'x' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Invalid Field: 'location_code'");
  });

  it('rejects a country it has no location for and accepts an explicit location code', async () => {
    const { tool, ctx } = await setup(CREDS);
    const bad = await tool('keyword_data', { keywords: ['x'], country: 'zz' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('location_code');
    await tool('keyword_data', { keywords: ['x'], location_code: 1005424 });
    expect((ctx.fetch.calls.at(-1)!.body as Array<{ location_code: number }>)[0]!.location_code).toBe(1005424);
  });
});
