import { z } from 'zod';
import { provisionalNote } from '../analysis/comparable.js';
import { fetchPeriodRows, joinPeriods, ROW_CAP } from '../analysis/compare.js';
import { cannibalization, contentDecay, contentGaps, ctrBaseline, lowCtr, strikingDistance } from '../analysis/insights.js';
import { label, previousPeriod } from '../analysis/periods.js';
import { int, pct, pos, signed } from '../analysis/text.js';
import { ok, table } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { analyticsShape, resolveDateRange, type AnalyticsFilter, type AnalyticsResult } from './analytics.js';
import { baseFromArgs } from './compare.js';
import { defineTool, type ToolDef } from './types.js';

const INSIGHTS = ['striking_distance', 'low_ctr', 'cannibalization', 'movers', 'content_decay', 'content_gaps'] as const;
type Insight = (typeof INSIGHTS)[number];

const STRIKING = { minPosition: 8, maxPosition: 20 };
const LOW_CTR_RATIO = 0.5;
const CANNIBAL_SHARE = 0.2;
const DECAY = { minClicks: 20, minDrop: 0.3 };
const GAP_POSITION = 20;

/** Renders one section, capped at `limit` rows, with a count of what was left out. */
function section<T>(title: string, definition: string, items: T[], limit: number, headers: string[], row: (item: T) => Array<string | number | null>): string {
  const lines = [`## ${title}`, definition, ''];
  if (items.length === 0) {
    lines.push('None found.');
  } else {
    lines.push(table(headers, items.slice(0, limit).map(row)));
    if (items.length > limit) lines.push(`…and ${int(items.length - limit)} more (raise limit to see them).`);
  }
  return lines.join('\n');
}

export const insightsTools: ToolDef[] = [
  defineTool({
    name: 'search_insights',
    title: 'SEO opportunities and problems',
    description:
      'Finds, ranks and explains opportunities in Search Console data: striking-distance queries (position 8-20), queries with a CTR far below this property\'s own average for their position, queries where several pages compete (cannibalisation), rising and falling pages, pages decaying over three periods, and demand the site has no real page for. Each finding shows the evidence behind it. Pick specific insights to keep the answer short.',
    tier: 'read',
    input: {
      ...analyticsShape,
      insights: z.array(z.enum(INSIGHTS)).default([...INSIGHTS]).describe('Which analyses to run. Default: all.'),
      limit: z.number().int().min(1).max(100).default(10).describe('Rows per insight.'),
      min_impressions: z.number().int().min(1).default(50).describe('Ignore queries below this many impressions in the period.'),
      exclude_queries: z.string().optional().describe('RE2 regex of queries to leave out, typically brand terms, e.g. "acme|acme shop".'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const current = resolveDateRange(args, ctx.now());
      const earlier = previousPeriod(current);
      const oldest = previousPeriod(earlier);
      const want = new Set<Insight>(args.insights);

      const queryFilters: AnalyticsFilter[] = args.exclude_queries
        ? [...args.filters, { dimension: 'query', operator: 'excludingRegex', expression: args.exclude_queries }]
        : args.filters;
      // The exclusion applies to every request, so brand-free and brand-full sections are never shown side by side.
      const withQueries = { ...args, filters: queryFilters };
      const pageBase = baseFromArgs(withQueries, site, ctx, ['page']);
      const empty: AnalyticsResult = { rows: [], truncated: false, requests: 0 };
      const skip = Promise.resolve(empty);

      const [queries, pagesNow, pagesBefore, pagesOldest, queryPages] = await Promise.all([
        want.has('striking_distance') || want.has('low_ctr') ? fetchPeriodRows(ctx, baseFromArgs(withQueries, site, ctx, ['query']), current) : skip,
        want.has('movers') || want.has('content_decay') ? fetchPeriodRows(ctx, pageBase, current) : skip,
        want.has('movers') || want.has('content_decay') ? fetchPeriodRows(ctx, pageBase, earlier) : skip,
        want.has('content_decay') ? fetchPeriodRows(ctx, pageBase, oldest) : skip,
        want.has('cannibalization') || want.has('content_gaps') ? fetchPeriodRows(ctx, baseFromArgs(withQueries, site, ctx, ['query', 'page']), current) : skip,
      ]);

      const header = `${site} · ${args.type} · ${label(current)}${args.exclude_queries ? ` · excluding queries matching "${args.exclude_queries}"` : ''}`;
      const fetched = [queries, pagesNow, pagesBefore, pagesOldest, queryPages];
      if (fetched.every((f) => f.rows.length === 0)) {
        return ok(`${header}\nNot enough data: Search Console returned no rows for this property and selection, so there is nothing to analyse.`, { site, current });
      }

      const min = args.min_impressions;
      const sections: string[] = [];
      const data: Record<string, unknown> = { site, current };

      if (want.has('striking_distance')) {
        const items = strikingDistance(queries.rows, { ...STRIKING, minImpressions: min });
        data.strikingDistance = items.slice(0, args.limit);
        sections.push(
          section(
            'Striking distance',
            `Queries at average position ${STRIKING.minPosition}-${STRIKING.maxPosition} with at least ${int(min)} impressions, largest demand first. A small ranking gain here moves them into the clicks.`,
            items,
            args.limit,
            ['query', 'position', 'impressions', 'clicks', 'ctr'],
            (i) => [i.query, pos(i.position), int(i.impressions), int(i.clicks), pct(i.ctr)],
          ),
        );
      }

      if (want.has('low_ctr')) {
        const baseline = ctrBaseline(queries.rows);
        const items = lowCtr(queries.rows, { minImpressions: min, ratio: LOW_CTR_RATIO });
        data.lowCtr = items.slice(0, args.limit);
        sections.push(
          section(
            'Low CTR',
            `First-page queries clicked less than half as often as this property's own average at the same position (the pooled CTR of the other queries there, at least two of them). "Missed clicks" is an estimate: impressions × (that average − actual CTR). Brand queries raise the average at positions 1-2 and make other queries look weak: pass exclude_queries with your brand terms to remove them. Usual causes of a genuinely low CTR: weak title or description, a SERP feature above the result, or a mismatch with what the searcher wants.`,
            items,
            args.limit,
            ['query', 'position', 'impressions', 'ctr', 'others at this position', 'missed clicks (est.)'],
            (i) => [i.key, pos(i.position), int(i.impressions), pct(i.ctr), pct(i.expectedCtr), int(i.missedClicks)],
          ) + (baseline.size === 0 ? '\nThere is too little first-page traffic to build a CTR baseline for this property yet.' : ''),
        );
      }

      if (want.has('cannibalization')) {
        const items = cannibalization(queryPages.rows, { minImpressions: min, minShare: CANNIBAL_SHARE });
        data.cannibalization = items.slice(0, args.limit);
        const flat = items.slice(0, args.limit).flatMap((q) => q.pages.map((p) => ({ query: q.query, ...p })));
        sections.push(
          section(
            'Cannibalisation',
            `Queries where two or more pages each take at least ${Math.round(CANNIBAL_SHARE * 100)}% of the impressions. The data shows the split, not the reason: Google may be alternating between them or showing both in the same result. If it is alternating, consolidating or differentiating the pages usually lifts the stronger one.`,
            flat,
            flat.length,
            ['query', 'page', 'share', 'clicks', 'impressions', 'position'],
            (p) => [p.query, p.page, `${Math.round(p.share * 100)}%`, int(p.clicks), int(p.impressions), pos(p.position)],
          ) + (items.length > args.limit ? `\n…and ${int(items.length - args.limit)} more queries (raise limit to see them).` : ''),
        );
      }

      if (want.has('movers')) {
        const movers = joinPeriods(pagesBefore.rows, pagesNow.rows, { beforeTruncated: pagesBefore.truncated, afterTruncated: pagesNow.truncated });
        const gains = movers.filter((m) => m.clickChange > 0).sort((a, b) => b.clickChange - a.clickChange);
        const losses = movers.filter((m) => m.clickChange < 0).sort((a, b) => a.clickChange - b.clickChange);
        data.rising = gains.slice(0, args.limit).map((m) => ({ page: m.key, clickChange: m.clickChange }));
        data.falling = losses.slice(0, args.limit).map((m) => ({ page: m.key, clickChange: m.clickChange }));
        const cols = ['page', 'clicks earlier', 'clicks later', 'change'];
        const row = (m: (typeof movers)[number]) => [m.key, int(m.before.clicks), int(m.after.clicks), signed(m.clickChange)];
        sections.push(
          [
            '## Rising and falling pages',
            `Clicks in ${label(current)} against ${label(earlier)}.`,
            '',
            section('Rising', '', gains, args.limit, cols, row).replace('## Rising\n\n', '**Rising**\n'),
            '',
            section('Falling', '', losses, args.limit, cols, row).replace('## Falling\n\n', '**Falling**\n'),
          ].join('\n'),
        );
      }

      if (want.has('content_decay')) {
        const items = contentDecay([pagesOldest.rows, pagesBefore.rows, pagesNow.rows], { ...DECAY, requirePresent: pagesBefore.truncated || pagesNow.truncated });
        data.contentDecay = items.slice(0, args.limit);
        sections.push(
          section(
            'Content decay',
            `Pages whose clicks fell in each of the last three periods (oldest starts ${oldest.startDate}), by at least ${Math.round(DECAY.minDrop * 100)}% overall, from ${DECAY.minClicks}+ clicks. Candidates for a refresh.`,
            items,
            args.limit,
            ['page', 'clicks per period', 'change'],
            (i) => [i.page, i.clicks.map((c) => int(c)).join(' → '), `-${Math.round(i.drop * 100)}%`],
          ),
        );
      }

      if (want.has('content_gaps')) {
        const items = contentGaps(queryPages.rows, { minImpressions: min, minPosition: GAP_POSITION });
        data.contentGaps = items.slice(0, args.limit);
        sections.push(
          section(
            'Content gap candidates',
            `Queries with demand where the best page ranks beyond position ${GAP_POSITION} and its URL contains none of the query's words of four or more characters. This is a heuristic: it suggests the site has no page written for that need. Queries without such a word, and URLs made of IDs, cannot be tested and are not listed. Check each before acting.`,
            items,
            args.limit,
            ['query', 'impressions', 'best position', 'page ranking now'],
            (i) => [i.query, int(i.impressions), pos(i.position), i.page],
          ),
        );
      }

      const notes: string[] = [];
      if (fetched.some((f) => f.truncated)) {
        notes.push(`At least one dataset hit Google's ${int(ROW_CAP)}-row maximum, so findings cover the top rows by clicks only. Striking distance and content gaps depend on low-click rows, which the cap removes first, so those lists are incomplete; the CTR average leans high; and pages missing from a capped period are left out of rising, falling and decay.`);
      }
      notes.push('Query data excludes anonymised queries.');
      const warning = provisionalNote(current, args.data_state ?? ctx.config.dataState, ctx.now());
      if (warning) notes.push(warning);

      return ok(`${header}\n\n${sections.join('\n\n')}\n\n${notes.map((n) => `- ${n}`).join('\n')}`, data);
    },
  }),
];
