import { z } from 'zod';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { ok } from '../format.js';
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
  const day = pacificDay(ctx.now());
  if (ctx.store.quotaUsed(inspectBucket(site), day) >= INSPECT_PER_DAY) {
    throw new GscError(
      'QUOTA_EXCEEDED',
      `${site} has used all ${INSPECT_PER_DAY} URL inspections Google allows per day.`,
      'The quota resets at midnight Pacific Time. Inspect the remaining URLs after that.',
    );
  }

  const res = await ctx.client.request<ApiInspection>({
    base: 'searchconsole',
    method: 'POST',
    path: 'urlInspection/index:inspect',
    body: { inspectionUrl: url, siteUrl: site, languageCode: opts.languageCode ?? 'en-US' },
    limitKey: inspectBucket(site),
    perMinute: INSPECT_PER_MIN,
  });
  try {
    ctx.store.quotaAdd(inspectBucket(site), day, 1);
  } catch {
    // The inspection is already paid for; losing the counter must not lose the result.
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

export const inspectionTools: ToolDef[] = [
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
