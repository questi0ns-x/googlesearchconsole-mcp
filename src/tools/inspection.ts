import { z } from 'zod';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { pacificDay } from '../google/ratelimit.js';
import { isUnderSite, resolveSite } from '../google/siteurl.js';
import { siteArg } from './sites.js';
import { INSPECT_PER_DAY } from './system.js';
import { defineTool, type ToolDef } from './types.js';

export { INSPECT_PER_DAY };
export const INSPECT_PER_MIN = 600;

export interface InspectionSummary {
  url: string;
  /** PASS (indexed), PARTIAL, FAIL, NEUTRAL (not indexed) or UNKNOWN. */
  verdict: string;
  coverageState: string | null;
  indexingState: string | null;
  robotsTxtState: string | null;
  pageFetchState: string | null;
  lastCrawlTime: string | null;
  crawledAs: string | null;
  googleCanonical: string | null;
  userCanonical: string | null;
  canonicalMismatch: boolean;
  sitemaps: string[];
  referringUrls: string[];
  richResults: Array<{ type: string; issues: string[] }>;
  inspectionLink: string | null;
}

interface ApiInspection {
  inspectionResult?: {
    inspectionResultLink?: string;
    indexStatusResult?: {
      verdict?: string;
      coverageState?: string;
      robotsTxtState?: string;
      indexingState?: string;
      lastCrawlTime?: string;
      pageFetchState?: string;
      googleCanonical?: string;
      userCanonical?: string;
      sitemap?: string[];
      referringUrls?: string[];
      crawledAs?: string;
    };
    richResultsResult?: {
      detectedItems?: Array<{
        richResultType?: string;
        items?: Array<{ issues?: Array<{ issueMessage?: string }> }>;
      }>;
    };
  };
}

export function inspectBucket(site: string): string {
  return `inspect:${site}`;
}

/** Inspections left today for a property. */
export function inspectionsLeft(site: string, ctx: Ctx): number {
  return Math.max(0, INSPECT_PER_DAY - ctx.store.quotaUsed(inspectBucket(site), pacificDay(ctx.now())));
}

const sameUrl = (a: string, b: string) => a.replace(/\/$/, '') === b.replace(/\/$/, '');

/**
 * Inspects the indexed version of one URL. Refuses, without calling Google,
 * a URL outside the property or a property whose daily budget is spent.
 */
export async function inspectUrl(site: string, url: string, ctx: Ctx, opts: { languageCode?: string } = {}): Promise<InspectionSummary> {
  if (!isUnderSite(url, site)) {
    throw new GscError(
      'INVALID_ARGUMENT',
      `${url} does not belong to the property ${site}, so Google will not inspect it there.`,
      'Pass a full URL (with https://) that is under this property, or pick the property that contains it with list_sites.',
    );
  }
  // Reserve the unit before calling Google, so parallel inspections cannot
  // both take the last one. The reservation is returned if the call fails.
  const day = pacificDay(ctx.now());
  const bucket = inspectBucket(site);
  let reserved = false;
  try {
    const used = ctx.store.quotaAdd(bucket, day, 1);
    reserved = true;
    if (used > INSPECT_PER_DAY) {
      ctx.store.quotaAdd(bucket, day, -1);
      reserved = false;
      throw new GscError(
        'QUOTA_EXCEEDED',
        `${site} has used all ${INSPECT_PER_DAY} URL inspections Google allows per day.`,
        'The quota resets at midnight Pacific Time. Inspect the remaining URLs after that.',
      );
    }
  } catch (err) {
    if (err instanceof GscError) throw err;
    // The counter is unavailable; an inspection is still worth more than a count.
  }

  let res: ApiInspection | undefined;
  try {
    res = await ctx.client.request<ApiInspection>({
      base: 'searchconsole',
      method: 'POST',
      path: 'urlInspection/index:inspect',
      body: { inspectionUrl: url, siteUrl: site, languageCode: opts.languageCode ?? 'en-US' },
      limitKey: bucket,
      perMinute: INSPECT_PER_MIN,
    });
  } catch (err) {
    if (reserved) {
      try {
        // When Google says the day is used up, believe it over the local count (other tools share the quota).
        const spent = err instanceof GscError && err.code === 'QUOTA_EXCEEDED';
        ctx.store.quotaAdd(bucket, day, spent ? Math.max(0, INSPECT_PER_DAY - ctx.store.quotaUsed(bucket, day)) : -1);
      } catch {
        // Over-counting by one is harmless.
      }
    }
    throw err;
  }

  const result = res?.inspectionResult ?? {};
  const index = result.indexStatusResult ?? {};
  const googleCanonical = index.googleCanonical ?? null;
  const userCanonical = index.userCanonical ?? null;

  return {
    url,
    verdict: index.verdict && index.verdict !== 'VERDICT_UNSPECIFIED' ? index.verdict : 'UNKNOWN',
    coverageState: index.coverageState ?? null,
    indexingState: index.indexingState ?? null,
    robotsTxtState: index.robotsTxtState ?? null,
    pageFetchState: index.pageFetchState ?? null,
    lastCrawlTime: index.lastCrawlTime ?? null,
    crawledAs: index.crawledAs ?? null,
    googleCanonical,
    userCanonical,
    canonicalMismatch: googleCanonical !== null && userCanonical !== null && !sameUrl(googleCanonical, userCanonical),
    sitemaps: index.sitemap ?? [],
    referringUrls: index.referringUrls ?? [],
    richResults: (result.richResultsResult?.detectedItems ?? []).map((d) => ({
      type: d.richResultType ?? 'Unknown',
      issues: [...new Set((d.items ?? []).flatMap((i) => (i.issues ?? []).map((x) => x.issueMessage ?? '')).filter(Boolean))],
    })),
    inspectionLink: result.inspectionResultLink ?? null,
  };
}

const FETCH_CAUSES: Record<string, string> = {
  SOFT_404: 'Google treats the page as a soft 404: it returns 200 but looks empty or like an error page.',
  NOT_FOUND: 'the URL returned 404 when Google fetched it.',
  SERVER_ERROR: 'the server returned a 5xx error when Google fetched the page.',
  REDIRECT_ERROR: 'Google hit a redirect error (loop, chain too long or bad target).',
  ACCESS_DENIED: 'the page required authentication (401) when Google fetched it.',
  ACCESS_FORBIDDEN: 'the server refused Googlebot with 403.',
  BLOCKED_4XX: 'the server answered Googlebot with a 4xx error.',
  BLOCKED_ROBOTS_TXT: 'robots.txt blocks Googlebot from fetching this URL.',
  INTERNAL_CRAWL_ERROR: 'Google had an internal crawl error; this usually clears on the next crawl.',
  INVALID_URL: 'Google considers the URL invalid.',
};

/** The single most likely reason a URL is not indexed, in plain words. */
export function likelyCause(s: InspectionSummary): string | null {
  if (s.verdict === 'PASS') return null;
  const coverage = (s.coverageState ?? '').toLowerCase();
  if (s.robotsTxtState === 'DISALLOWED') return 'robots.txt blocks Googlebot from crawling this URL.';
  if (s.indexingState === 'BLOCKED_BY_META_TAG') return 'the page has a noindex robots meta tag.';
  if (s.indexingState === 'BLOCKED_BY_HTTP_HEADER') return 'the response sends a noindex X-Robots-Tag header.';
  if (s.indexingState === 'BLOCKED_BY_ROBOTS_TXT') return 'robots.txt blocks Googlebot from crawling this URL.';
  if (s.pageFetchState && FETCH_CAUSES[s.pageFetchState]) return FETCH_CAUSES[s.pageFetchState]!;
  if (s.canonicalMismatch) return `Google indexes a different canonical instead: ${s.googleCanonical}.`;
  if (coverage.includes('unknown to google')) return 'Google has never seen this URL. Link to it internally and include it in a submitted sitemap.';
  if (coverage.includes('discovered')) return 'Google knows the URL but has not crawled it yet, usually a crawl-priority or site-quality signal.';
  if (coverage.includes('crawled')) return 'Google crawled the page and chose not to index it, usually because it sees thin, duplicate or low-value content.';
  if (coverage.includes('redirect')) return 'the URL redirects, so Google indexes the destination instead.';
  if (coverage.includes('duplicate') || coverage.includes('alternate')) return 'Google treats it as a duplicate of another page and indexes that canonical instead.';
  return null;
}

/** Google's coverage text is the ground truth for "is it in the index". */
export function isIndexed(s: InspectionSummary): boolean {
  if (s.verdict === 'PASS') return true;
  return /^(submitted and indexed|indexed)/i.test(s.coverageState ?? '');
}

function describe(site: string, s: InspectionSummary): string {
  const headline =
    s.verdict === 'PASS'
      ? `${s.url} is indexed.`
      : isIndexed(s)
        ? `${s.url} is indexed, with issues.`
        : s.verdict === 'UNKNOWN'
          ? `Google returned no index status for ${s.url}.`
          : `${s.url} is not indexed.`;
  const lines = [headline, `Property: ${site}`, `Coverage: ${s.coverageState ?? '–'}`];
  const cause = likelyCause(s);
  if (cause) lines.push(`${isIndexed(s) ? 'Issue' : 'Likely cause'}: ${cause}`);
  lines.push(
    `Last crawl: ${s.lastCrawlTime ?? 'never'}${s.crawledAs ? ` (as ${s.crawledAs.toLowerCase()})` : ''}`,
    `Fetch: ${s.pageFetchState ?? '–'} · robots.txt: ${s.robotsTxtState ?? '–'} · indexing: ${s.indexingState ?? '–'}`,
    `Canonical declared by the page: ${s.userCanonical ?? '–'}`,
    `Canonical chosen by Google: ${s.googleCanonical ?? '–'}${s.canonicalMismatch ? '  (different from the declared one)' : ''}`,
    `In sitemaps: ${s.sitemaps.length ? s.sitemaps.join(', ') : 'none known to Google'}`,
  );
  if (s.referringUrls.length) lines.push(`Linked from: ${s.referringUrls.slice(0, 5).join(', ')}`);
  for (const r of s.richResults) {
    lines.push(`Rich result ${r.type}: ${r.issues.length ? r.issues.join('; ') : 'valid'}`);
  }
  if (s.inspectionLink) lines.push(`Open in Search Console: ${s.inspectionLink}`);
  return lines.join('\n');
}

export type IndexState = 'indexed' | 'not indexed' | 'unknown';

/** Whether Google has the page in its index, or 'unknown' when it gave no verdict. */
export function indexState(s: InspectionSummary): IndexState {
  if (isIndexed(s)) return 'indexed';
  return ['FAIL', 'NEUTRAL', 'PARTIAL'].includes(s.verdict) ? 'not indexed' : 'unknown';
}

export interface ManyResult {
  /** One entry per URL that was attempted, in the order given. */
  results: Array<{ url: string; summary?: InspectionSummary; error?: string }>;
  /** URLs without a result because a limit or the time stopped the batch, or because `skip` said so. */
  skipped: string[];
  stoppedBy: 'quota' | 'rate_limit' | 'time' | null;
  /** What Google said, when it refused more requests. */
  stopMessage?: string;
}

/**
 * Inspects several URLs with limited concurrency. A failing URL does not
 * stop the batch; an exhausted quota, a rate limit or a passed deadline does.
 */
export async function inspectMany(
  ctx: Ctx,
  site: string,
  urls: string[],
  opts: { concurrency?: number; deadline?: number; languageCode?: string; onResult?: (r: ManyResult['results'][number]) => void; skip?: (url: string) => boolean } = {},
): Promise<ManyResult> {
  const slots: Array<ManyResult['results'][number] | undefined> = new Array(urls.length).fill(undefined);
  let next = 0;
  let stoppedBy: ManyResult['stoppedBy'] = null;
  let stopMessage: string | undefined;

  const worker = async () => {
    while (!stoppedBy && next < urls.length) {
      if (opts.deadline !== undefined && ctx.now().getTime() >= opts.deadline) {
        stoppedBy = 'time';
        return;
      }
      const i = next++;
      const url = urls[i]!;
      if (opts.skip?.(url)) continue;
      let entry: ManyResult['results'][number];
      try {
        entry = { url, summary: await inspectUrl(site, url, ctx, { languageCode: opts.languageCode }) };
      } catch (err) {
        if (err instanceof GscError && (err.code === 'QUOTA_EXCEEDED' || err.code === 'RATE_LIMITED')) {
          stoppedBy ??= err.code === 'QUOTA_EXCEEDED' ? 'quota' : 'rate_limit';
          stopMessage ??= err.message;
          return;
        }
        entry = { url, error: err instanceof Error ? err.message : String(err) };
      }
      slots[i] = entry;
      opts.onResult?.(entry);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, urls.length)) }, worker));

  return {
    results: slots.filter((x): x is ManyResult['results'][number] => x !== undefined),
    skipped: urls.filter((_, i) => slots[i] === undefined),
    stoppedBy,
    ...(stopMessage ? { stopMessage } : {}),
  };
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export const inspectionTools: ToolDef[] = [
  defineTool({
    name: 'inspect_urls',
    title: 'Inspect several URLs',
    description:
      'Index status of up to 200 URLs of one property in one call: indexed or not, Google\'s coverage state and the likely cause for each, with counts. Uses one of the 2000 daily inspections per URL and stops cleanly when the quota or the time for one call runs out, saying which URLs are left. For a whole site, use index_watch_start and index_watch_run instead.',
    tier: 'read',
    input: {
      site: siteArg,
      urls: z.array(z.string().url()).min(1).max(200).describe('Full URLs to inspect. All must belong to the property.'),
      language: z.string().default('en-US').describe('Language for Google\'s messages (BCP-47).'),
      max_seconds: z.number().int().min(5).max(300).default(50).describe('Stop starting new inspections after this long, so the call returns before the client gives up.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const urls = [...new Set(args.urls)];
      const outside = urls.filter((u) => !isUnderSite(u, site));
      if (outside.length > 0) {
        throw new GscError(
          'INVALID_ARGUMENT',
          `${plural(outside.length, 'URL does', 'URLs do')} not belong to the property ${site}: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? '…' : ''}`,
          'Remove them, or inspect them under the property that contains them. Nothing was inspected.',
        );
      }
      const many = await inspectMany(ctx, site, urls, { languageCode: args.language, deadline: ctx.now().getTime() + args.max_seconds * 1000 });
      const count = { indexed: 0, 'not indexed': 0, unknown: 0, failed: 0 };
      const rows = many.results.map((r) => {
        if (!r.summary) {
          count.failed++;
          return [r.url, 'failed', null, r.error ?? null];
        }
        const state = indexState(r.summary);
        count[state]++;
        return [r.url, state, r.summary.coverageState, state === 'unknown' ? 'Google returned no index status for this URL.' : likelyCause(r.summary)];
      });
      const lines = [
        `${site}`,
        `${plural(many.results.length, 'URL', 'URLs')}: ${count.indexed} indexed, ${count['not indexed']} not indexed, ${count.unknown} unknown, ${count.failed} failed`,
      ];
      if (rows.length > 0) lines.push('', table(['url', 'status', 'coverage', 'likely cause'], rows));
      if (many.skipped.length > 0) {
        const why = many.stoppedBy === 'time' ? 'the time for one call ran out; call again with these' : many.stoppedBy === 'rate_limit' ? `${many.stopMessage} Wait about 15 minutes, then call again with these` : "today's inspection quota for this property ran out; it resets at midnight Pacific Time";
        lines.push('', `${plural(many.skipped.length, 'URL was', 'URLs were')} not inspected: ${why}.`, ...many.skipped.slice(0, 50), ...(many.skipped.length > 50 ? [`…and ${many.skipped.length - 50} more`] : []));
      }
      lines.push('', `Inspections left today for this property: ${inspectionsLeft(site, ctx).toLocaleString('en-US')}`);
      return ok(lines.join('\n'), {
        site,
        counts: count,
        results: many.results.map((r) => (r.summary ? { url: r.url, status: indexState(r.summary), coverage: r.summary.coverageState, likelyCause: likelyCause(r.summary) } : { url: r.url, status: 'failed', error: r.error })),
        skipped: many.skipped,
        stoppedBy: many.stoppedBy,
      });
    },
  }),
  defineTool({
    name: 'inspect_url',
    title: 'Inspect a URL',
    description:
      'Index status of one URL as Google has it stored: whether it is indexed, why not if it is not, last crawl, robots.txt and noindex state, the canonical Google chose versus the declared one, sitemaps that list it, and rich result issues. Reads the indexed version, not a live test. Each call uses one of 2000 daily inspections per property.',
    tier: 'read',
    input: {
      site: siteArg,
      url: z.string().url().describe('Full URL to inspect, including https://. Must belong to the property.'),
      language: z.string().default('en-US').describe('Language for Google\'s issue messages (BCP-47, e.g. "es-ES").'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const summary = await inspectUrl(site, args.url, ctx, { languageCode: args.language });
      return ok(`${describe(site, summary)}\nInspections left today for this property: ${inspectionsLeft(site, ctx)}`, {
        site,
        ...summary,
        likelyCause: likelyCause(summary),
      });
    },
  }),
];
