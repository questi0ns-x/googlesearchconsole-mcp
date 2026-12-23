import { z } from 'zod';
import type { Config } from '../config.js';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { int, ok, table } from '../format.js';
import { defineTool, type ToolDef } from './types.js';

const SUGGEST = 'https://suggestqueries.google.com/complete/search';
const DFS = 'https://api.dataforseo.com';
const TIMEOUT_MS = 60_000;
const PAID = 'Uses your DataForSEO account, a paid service: each call is charged to it and the cost is shown in the answer.';

/** ISO 3166 numeric codes. DataForSEO's country location code is 2000 plus this number. */
const COUNTRY_NUMERIC: Record<string, number> = {
  us: 840, gb: 826, uk: 826, es: 724, mx: 484, ar: 32, co: 170, cl: 152, pe: 604, ec: 218, uy: 858, ve: 862,
  fr: 250, de: 276, it: 380, pt: 620, br: 76, ca: 124, au: 36, nz: 554, in: 356, nl: 528, be: 56, ie: 372,
  ch: 756, at: 40, se: 752, no: 578, dk: 208, fi: 246, pl: 616, jp: 392, kr: 410, sg: 702, za: 710, tr: 792,
};

const localeShape = {
  country: z.string().length(2).default('us').describe('Two-letter country code, e.g. "es", "mx", "us".'),
  language: z.string().min(2).max(5).default('en').describe('Language code, e.g. "es", "en".'),
};
const locationShape = {
  ...localeShape,
  location_code: z.number().int().positive().optional().describe('DataForSEO location code, for a region or city or a country not in the built-in list. Wins over country.'),
};

function locationCode(args: { country: string; location_code?: number }): number {
  if (args.location_code) return args.location_code;
  const numeric = COUNTRY_NUMERIC[args.country.toLowerCase()];
  if (numeric === undefined) {
    throw new GscError('INVALID_ARGUMENT', `No built-in location for the country "${args.country}".`, 'Pass location_code with the DataForSEO location code for it (their "locations" list), or use one of: ' + Object.keys(COUNTRY_NUMERIC).join(', ') + '.');
  }
  return 2000 + numeric;
}

function bareDomain(input: string): string {
  const text = input.trim().toLowerCase();
  try {
    return new URL(text.includes('://') ? text : `https://${text}`).hostname.replace(/^www\./, '');
  } catch {
    throw new GscError('INVALID_ARGUMENT', `"${input}" is not a valid domain.`, 'Pass a domain such as "example.com".');
  }
}

const usd = (n: number | undefined) => (typeof n === 'number' ? `$${n}` : 'not reported');
const num = (n: number | null | undefined) => (typeof n === 'number' ? int(n) : null);

export function hasProvider(config: Config): boolean {
  return Boolean(config.dataforseoLogin && config.dataforseoPassword);
}

/** Both arrive with HTTP 200, on the whole answer or on the task. */
const OUT_OF_FUNDS = new Set([40200, 40210]);
const outOfFunds = (message: string) => new GscError('QUOTA_EXCEEDED', `DataForSEO: ${message}`, 'Add funds to the DataForSEO account.');

interface DfsResponse<T> {
  status_code?: number;
  status_message?: string;
  cost?: number;
  tasks?: Array<{ status_code?: number; status_message?: string; cost?: number; result?: T[] | null }>;
}

/** One live DataForSEO task. Returns its result rows and what it cost. */
async function dfs<T>(ctx: Ctx, path: string, task: Record<string, unknown>): Promise<{ result: T[]; cost: number | undefined }> {
  const { dataforseoLogin: login, dataforseoPassword: password } = ctx.config;
  if (!login || !password) {
    throw new GscError('INVALID_ARGUMENT', 'This needs a keyword data provider, and none is configured.', 'Set DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD (API credentials from a DataForSEO account, a paid service) and restart the server.');
  }
  const scrub = (text: string) => text.split(password).join('***');
  let res: Response;
  try {
    res = await ctx.fetch(`${DFS}${path}`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`, 'content-type': 'application/json' },
      body: JSON.stringify([task]),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new GscError('UPSTREAM', `DataForSEO did not answer: ${scrub(err instanceof Error ? err.message : String(err))}.`, 'Try again in a moment.');
  }
  const data = (await res.json().catch(() => ({}))) as DfsResponse<T>;
  const top = data.status_code ?? (res.ok ? 20000 : res.status);
  if (!res.ok || top >= 40000) {
    const message = scrub(data.status_message ?? `HTTP ${res.status}`);
    if (res.status === 401 || top === 40100) throw new GscError('NOT_AUTHENTICATED', `DataForSEO refused the credentials: ${message}`, 'Check DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD: they are the API login and password from the DataForSEO dashboard, not the website password.');
    if (res.status === 402 || OUT_OF_FUNDS.has(top)) throw outOfFunds(message);
    throw new GscError('UPSTREAM', `DataForSEO error: ${message}`);
  }
  const first = data.tasks?.[0];
  if (!first) throw new GscError('UPSTREAM', 'DataForSEO returned no task.');
  if (OUT_OF_FUNDS.has(first.status_code ?? 0)) throw outOfFunds(scrub(first.status_message ?? 'insufficient funds'));
  if ((first.status_code ?? 20000) >= 40000) throw new GscError('UPSTREAM', `DataForSEO rejected the request: ${scrub(first.status_message ?? 'unknown error')}`);
  return { result: first.result ?? [], cost: first.cost ?? data.cost };
}

async function suggest(ctx: Ctx, q: string, language: string, country: string): Promise<string[]> {
  const query = new URLSearchParams({ client: 'firefox', q, hl: language, gl: country, ie: 'utf-8', oe: 'utf-8' });
  const res = await ctx.fetch(`${SUGGEST}?${query}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new GscError('UPSTREAM', `Google autocomplete answered ${res.status}.`, 'This endpoint is unofficial and may limit repeated use; wait and retry.');
  const data = (await res.json().catch(() => null)) as unknown;
  if (!Array.isArray(data) || !Array.isArray(data[1])) throw new GscError('UPSTREAM', 'Google autocomplete sent an answer this server cannot read.', 'This endpoint is unofficial and may be limiting requests; wait and retry.');
  const list = data[1] as unknown[];
  return list.filter((s): s is string => typeof s === 'string');
}

interface VolumeRow {
  keyword: string;
  search_volume?: number | null;
  competition?: string | null;
  cpc?: number | null;
  monthly_searches?: Array<{ year: number; month: number; search_volume: number | null }> | null;
}

function peak(row: VolumeRow): string | null {
  const months = (row.monthly_searches ?? []).filter((m) => typeof m.search_volume === 'number');
  if (months.length === 0) return null;
  const top = months.reduce((a, b) => (b.search_volume! > a.search_volume! ? b : a));
  return `${int(top.search_volume!)} (${top.year}-${String(top.month).padStart(2, '0')})`;
}

const volumeTable = (rows: VolumeRow[]) =>
  table(
    ['keyword', 'monthly searches', 'CPC (USD)', 'ads competition', 'peak month'],
    rows.map((r) => [r.keyword, num(r.search_volume), typeof r.cpc === 'number' ? r.cpc.toFixed(2) : null, r.competition ?? null, peak(r)]),
  );

const VOLUME_NOTE = 'Monthly searches are Google Ads averages over the last 12 months, rounded into ranges by Google and merged for close variants; "ads competition" is about advertisers, not about how hard it is to rank.';

async function volumes(ctx: Ctx, keywords: string[], args: { country: string; language: string; location_code?: number }) {
  return dfs<VolumeRow>(ctx, '/v3/keywords_data/google_ads/search_volume/live', { keywords, location_code: locationCode(args), language_code: args.language });
}

const ideasTool = defineTool({
  name: 'keyword_ideas',
  title: 'Keyword ideas from Google autocomplete',
  description:
    'Lists what Google suggests when people type a keyword (autocomplete), for a language and country. Free and needs no account. It gives ideas only: no search volumes, and the order is Google\'s, not popularity. With expand, also asks for the keyword followed by each letter a-z to find more. With volumes (needs DataForSEO credentials, paid), adds monthly searches and CPC.',
  tier: 'read',
  input: {
    keyword: z.string().trim().min(1).max(100).describe('Seed keyword.'),
    ...localeShape,
    expand: z.boolean().default(false).describe('Also query the keyword followed by each letter a-z (26 more requests).'),
    volumes: z.boolean().default(false).describe('Add monthly searches and CPC from DataForSEO (paid; needs credentials).'),
    location_code: z.number().int().positive().optional().describe('DataForSEO location code, only used with volumes.'),
  },
  handler: async (args, ctx) => {
    if (args.volumes && !hasProvider(ctx.config)) {
      throw new GscError('INVALID_ARGUMENT', 'Search volumes need a keyword data provider, and none is configured.', 'Set DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD (a paid DataForSEO account) and restart, or call again without volumes.');
    }
    const language = args.language.toLowerCase();
    const country = args.country.toLowerCase();
    const seed = args.keyword.toLowerCase();
    const queries = [args.keyword, ...(args.expand ? 'abcdefghijklmnopqrstuvwxyz'.split('').map((l) => `${args.keyword} ${l}`) : [])];
    const found: string[][] = [];
    let failed = 0;
    // A few at a time: this endpoint is unofficial and throttles bursts.
    for (let i = 0; i < queries.length; i += 5) {
      const batch = await Promise.all(
        queries.slice(i, i + 5).map((q, j) =>
          suggest(ctx, q, language, country).catch((err: unknown) => {
            if (i + j === 0) throw err;
            failed++;
            return [] as string[];
          }),
        ),
      );
      found.push(...batch);
    }
    const ideas = [...new Set(found.flat().map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== seed))];
    const header = `Autocomplete suggestions for "${args.keyword}" · ${language}-${country}`;
    if (ideas.length === 0) return ok(`${header}\n\nGoogle offers no suggestions for this keyword in this language and country.`, { ideas: [] });

    const lines = [header, ''];
    let cost: number | undefined;
    let rows: VolumeRow[] | undefined;
    if (args.volumes) {
      const res = await volumes(ctx, ideas.slice(0, 700), args);
      cost = res.cost;
      const byKeyword = new Map(res.result.map((r) => [r.keyword, r]));
      rows = ideas.map((k) => byKeyword.get(k) ?? { keyword: k }).sort((a, b) => (b.search_volume ?? -1) - (a.search_volume ?? -1));
      lines.push(volumeTable(rows), '', `- ${VOLUME_NOTE}`, `- Cost of this request: ${usd(cost)} (DataForSEO).`);
    } else {
      lines.push(...ideas.map((s) => `- ${s}`), '', '- These are suggestions only, with no search volume: the order is Google\'s and does not rank popularity.');
    }
    lines.push('- Source: Google autocomplete, an unofficial endpoint that can change or throttle without notice.');
    if (failed > 0) lines.push(`- ${failed} of the ${queries.length} lookups failed and were skipped.`);
    return ok(lines.join('\n'), { keyword: args.keyword, language, country, ideas, ...(rows ? { volumes: rows, cost } : {}) });
  },
});

interface SerpItem {
  type?: string;
  rank_group?: number;
  rank_absolute?: number;
  domain?: string;
  title?: string;
  url?: string;
}

interface RankedItem {
  keyword_data?: { keyword?: string; keyword_info?: { search_volume?: number | null; cpc?: number | null } };
  ranked_serp_element?: { serp_item?: { rank_absolute?: number; rank_group?: number; url?: string; etv?: number } };
}

const providerTools: ToolDef[] = [
  defineTool({
    name: 'keyword_data',
    title: 'Search volume and CPC for keywords',
    description: `Monthly Google searches, cost per click, advertiser competition and the peak month for up to 700 keywords in a country and language. Search Console has no such figures: it only reports queries the site already appeared for. ${PAID}`,
    tier: 'read',
    input: { keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(700), ...locationShape },
    handler: async (args, ctx) => {
      const { result, cost } = await volumes(ctx, args.keywords, args);
      const byKeyword = new Map(result.map((r) => [r.keyword, r]));
      const rows = args.keywords.map((k) => byKeyword.get(k.toLowerCase()) ?? byKeyword.get(k) ?? { keyword: k });
      return ok(
        [`Keyword data · ${args.language}-${args.country}${args.location_code ? ` (location ${args.location_code})` : ''}`, '', volumeTable(rows), '', `- ${VOLUME_NOTE}`, '- "–" means Google Ads reports no data for that keyword.', `- Cost of this request: ${usd(cost)} (DataForSEO).`].join('\n'),
        { keywords: rows, cost },
      );
    },
  }),
  defineTool({
    name: 'serp_results',
    title: 'Live Google results for a keyword',
    description: `The organic results Google shows right now for a keyword in a country and language, and where a given domain ranks among them. Unlike Search Console's average position, this is one live result page from one location, without personalisation. ${PAID}`,
    tier: 'read',
    input: {
      keyword: z.string().trim().min(1).max(200),
      ...locationShape,
      device: z.enum(['desktop', 'mobile']).default('desktop'),
      depth: z.number().int().min(10).max(100).default(20).describe('How many results to fetch. Billed per 10 results.'),
      domain: z.string().optional().describe('Domain to look for in the results, e.g. your own.'),
    },
    handler: async (args, ctx) => {
      const { result, cost } = await dfs<{ items?: SerpItem[]; se_results_count?: number }>(ctx, '/v3/serp/google/organic/live/regular', {
        keyword: args.keyword,
        location_code: locationCode(args),
        language_code: args.language,
        device: args.device,
        depth: args.depth,
      });
      const organic = (result[0]?.items ?? []).filter((i) => i.type === 'organic').sort((a, b) => (a.rank_group ?? 0) - (b.rank_group ?? 0));
      const header = `Google results for "${args.keyword}" · ${args.language}-${args.country} · ${args.device}`;
      if (organic.length === 0) return ok(`${header}\n\nNo organic results were returned.\n\n- Cost of this request: ${usd(cost)} (DataForSEO).`, { results: [], cost });
      const lines = [header, '', table(['#', 'domain', 'title', 'url'], organic.map((i) => [i.rank_group ?? null, i.domain ?? null, i.title ?? null, i.url ?? null]))];
      let rank: number | null = null;
      if (args.domain) {
        const wanted = bareDomain(args.domain);
        const hit = organic.find((i) => {
          const d = (i.domain ?? '').toLowerCase().replace(/^www\./, '');
          return d === wanted || d.endsWith(`.${wanted}`);
        });
        rank = hit?.rank_group ?? null;
        lines.push('', hit ? `${wanted} ranks at organic position ${hit.rank_group} with ${hit.url}.` : `${wanted} is not in the first ${organic.length} organic results.`);
      }
      lines.push('', '- One live result page from one location and device; rankings vary by place, time and person. Ads and other result types are left out, so "position" here counts organic results only.', `- Cost of this request: ${usd(cost)} (DataForSEO).`);
      return ok(lines.join('\n'), { keyword: args.keyword, results: organic.map((i) => ({ position: i.rank_group, domain: i.domain, title: i.title, url: i.url })), domainPosition: rank, cost });
    },
  }),
  defineTool({
    name: 'domain_keywords',
    title: 'Keywords a domain ranks for',
    description: `The keywords any domain ranks for in Google in a country, with position, monthly searches and the ranking URL: for looking at competitors, or at your own site beyond what Search Console shows. The figures come from DataForSEO's database of result pages, so they are estimates and can be weeks old. ${PAID}`,
    tier: 'read',
    input: {
      domain: z.string().min(1).describe('Domain, e.g. "example.com". A URL is reduced to its domain.'),
      ...locationShape,
      limit: z.number().int().min(1).max(1000).default(100),
    },
    handler: async (args, ctx) => {
      const target = bareDomain(args.domain);
      const { result, cost } = await dfs<{ total_count?: number; items?: RankedItem[] | null }>(ctx, '/v3/dataforseo_labs/google/ranked_keywords/live', {
        target,
        location_code: locationCode(args),
        language_code: args.language,
        limit: args.limit,
        item_types: ['organic'],
        order_by: ['ranked_serp_element.serp_item.etv,desc'],
      });
      const items = result[0]?.items ?? [];
      const header = `Keywords ${target} ranks for · ${args.language}-${args.country}`;
      if (items.length === 0) return ok(`${header}\n\nDataForSEO has no ranking keywords for this domain in this country and language.\n\n- Cost of this request: ${usd(cost)} (DataForSEO).`, { keywords: [], cost });
      const rows = items.map((i) => ({
        keyword: i.keyword_data?.keyword ?? '',
        position: i.ranked_serp_element?.serp_item?.rank_group ?? i.ranked_serp_element?.serp_item?.rank_absolute ?? null,
        searches: i.keyword_data?.keyword_info?.search_volume ?? null,
        url: i.ranked_serp_element?.serp_item?.url ?? null,
        estimatedVisits: i.ranked_serp_element?.serp_item?.etv ?? null,
      }));
      return ok(
        [
          header,
          `Showing ${rows.length} of ${int(result[0]?.total_count ?? rows.length)} keywords, by estimated visits.`,
          '',
          table(['keyword', 'position', 'monthly searches', 'url'], rows.map((r) => [r.keyword, r.position, num(r.searches), r.url])),
          '',
          '- These are estimates from DataForSEO\'s stored result pages, not measurements: positions can be weeks old and "estimated visits" assumes a generic click rate. For your own site, Search Console\'s figures are the real ones.',
          `- Cost of this request: ${usd(cost)} (DataForSEO).`,
        ].join('\n'),
        { domain: target, total: result[0]?.total_count ?? rows.length, keywords: rows, cost },
      );
    },
  }),
  defineTool({
    name: 'backlinks_overview',
    title: 'Backlink summary of a domain',
    description: `Counts of backlinks and referring domains for any domain, from DataForSEO's own crawl. Search Console's links report has no API, so this is a third-party view: it will not match Google's numbers. ${PAID}`,
    tier: 'read',
    input: { domain: z.string().min(1).describe('Domain, e.g. "example.com".') },
    handler: async (args, ctx) => {
      const target = bareDomain(args.domain);
      const { result, cost } = await dfs<Record<string, number | string | null>>(ctx, '/v3/backlinks/summary/live', { target, include_subdomains: true });
      const r = result[0];
      if (!r) return ok(`DataForSEO has no backlink data for ${target}.\n\n- Cost of this request: ${usd(cost)} (DataForSEO).`, { domain: target, cost });
      const n = (key: string) => (typeof r[key] === 'number' ? int(r[key] as number) : '–');
      return ok(
        [
          `Backlinks to ${target} (including subdomains)`,
          `Backlinks: ${n('backlinks')}`,
          `Referring domains: ${n('referring_domains')} (${n('referring_main_domains')} distinct main domains, ${n('referring_ips')} IP addresses)`,
          `Referring domains with at least one nofollow link: ${n('referring_domains_nofollow')}`,
          `Broken backlinks (pointing to pages that return errors): ${n('broken_backlinks')}`,
          `DataForSEO rank: ${n('rank')} (their own 0-1000 score)`,
          '',
          '- These figures come from DataForSEO\'s crawler, not Google\'s: they will differ from the Links report in Search Console, and from other link tools.',
          `- Cost of this request: ${usd(cost)} (DataForSEO).`,
        ].join('\n'),
        { domain: target, summary: r, cost },
      );
    },
  }),
];

/** Free ideas always; provider tools only when credentials are set, so a model never sees tools that cannot work. */
export function keywordTools(config: Config): ToolDef[] {
  return hasProvider(config) ? [ideasTool, ...providerTools] : [ideasTool];
}

export const allKeywordTools: ToolDef[] = [ideasTool, ...providerTools];
