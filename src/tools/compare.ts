import { z } from 'zod';
import { loadComparison, retentionStart } from '../analysis/comparable.js';
import { decompose, fetchPeriodRows, isLowVolume, joinPeriods, LOW_VOLUME, MIN_SPLIT_IMPRESSIONS, NO_TOTALS, ROW_CAP, type BaseQuery, type Mover, type Totals } from '../analysis/compare.js';
import { label, previousPeriod, yearBefore, type Period } from '../analysis/periods.js';
import { int, pct, pctChange, points, pos, signed, signedPos } from '../analysis/text.js';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { analyticsShape, resolveDateRange } from './analytics.js';
import { defineTool, type ToolDef } from './types.js';

export const compareToArg = z
  .enum(['previous_period', 'previous_year', 'custom'])
  .default('previous_period')
  .describe('previous_period: the same number of days just before. previous_year: the same weeks a year earlier. custom: previous_start and previous_end.');

/** Arguments every analysis tool shares, turned into a query without dates. */
export function baseFromArgs(
  args: { type: BaseQuery['type']; filters: BaseQuery['filters']; countries?: string[]; devices?: BaseQuery['devices']; data_state?: 'final' | 'all' },
  site: string,
  ctx: Ctx,
  dimensions: BaseQuery['dimensions'],
): BaseQuery {
  return {
    site,
    dimensions,
    type: args.type,
    scope: 'overall',
    filters: args.filters,
    countries: args.countries,
    devices: args.devices,
    dataState: args.data_state ?? ctx.config.dataState,
  };
}

/** The period to compare against, refused when the comparison could not be honest. */
export function comparisonPeriod(
  current: Period,
  args: { compare_to: 'previous_period' | 'previous_year' | 'custom'; previous_start?: string; previous_end?: string },
  now: Date,
): Period {
  let earlier: Period;
  if (args.compare_to === 'custom') {
    if (!args.previous_start || !args.previous_end) {
      throw new GscError('INVALID_ARGUMENT', 'compare_to: "custom" needs both previous_start and previous_end.');
    }
    earlier = resolveDateRange({ start_date: args.previous_start, end_date: args.previous_end }, now);
    if (earlier.endDate >= current.startDate) {
      throw new GscError(
        'INVALID_ARGUMENT',
        `The earlier period (${label(earlier)}) must end before the later one starts (${current.startDate}).`,
        'Put the older range in previous_start/previous_end and the newer one in start_date/end_date.',
      );
    }
  } else {
    if (args.previous_start || args.previous_end) {
      throw new GscError(
        'INVALID_ARGUMENT',
        `previous_start and previous_end are only used with compare_to: "custom" (got "${args.compare_to}").`,
        'Set compare_to to "custom", or remove previous_start and previous_end.',
      );
    }
    earlier = args.compare_to === 'previous_year' ? yearBefore(current) : previousPeriod(current);
  }
  const oldest = retentionStart(now);
  if (earlier.startDate < oldest) {
    throw new GscError(
      'INVALID_ARGUMENT',
      `The earlier period (${label(earlier)}) starts before ${oldest}, the oldest day Search Console keeps (16 months). Its numbers would be incomplete and the comparison wrong.`,
      'Use a shorter range or a more recent earlier period.',
    );
  }
  return earlier;
}

export function totalsTable(before: Totals, after: Totals): string {
  return table(
    ['metric', 'earlier', 'later', 'change', '% change'],
    [
      ['clicks', int(before.clicks), int(after.clicks), signed(after.clicks - before.clicks), pctChange(before.clicks, after.clicks)],
      ['impressions', int(before.impressions), int(after.impressions), signed(after.impressions - before.impressions), pctChange(before.impressions, after.impressions)],
      ['ctr', pct(before.ctr), pct(after.ctr), points(after.ctr - before.ctr), null],
      ['position', pos(before.position), pos(after.position), before.position !== null && after.position !== null ? signedPos(after.position - before.position) : null, null],
    ],
  );
}

/** Whole-number parts that add up to the click change, or null when a period is too thin for a CTR. */
export function splitParts(before: Totals, after: Totals): { change: number; fromImpressions: number; fromCtr: number } | null {
  if (Math.min(before.impressions, after.impressions) < MIN_SPLIT_IMPRESSIONS) return null;
  const change = after.clicks - before.clicks;
  const fromImpressions = Math.round(decompose(before, after).fromImpressions) || 0;
  return { change, fromImpressions, fromCtr: change - fromImpressions };
}

const direction = (n: number, more: string, less: string, same: string) => (n > 0 ? more : n < 0 ? less : same);

/** One sentence splitting the click change between impressions and CTR. */
export function splitSentence(before: Totals, after: Totals): string {
  const parts = splitParts(before, after);
  if (!parts) {
    const thin = Math.min(before.impressions, after.impressions);
    return `The click change of ${signed(after.clicks - before.clicks)} is not split between impressions and CTR: one period has too few impressions (${int(thin)}) for its CTR to mean anything.`;
  }
  const shown = direction(parts.fromImpressions, 'shown more often', 'shown less often', 'shown as often');
  const clicked = direction(parts.fromCtr, 'clicked more often when shown', 'clicked less often when shown', 'clicked as often when shown');
  return `Click change of ${signed(parts.change)}: ${signed(parts.fromImpressions)} from impressions (${shown}), ${signed(parts.fromCtr)} from CTR (${clicked}).`;
}

export const lowVolumeText = `fewer than ${LOW_VOLUME.clicks} clicks and ${int(LOW_VOLUME.impressions)} impressions`;

export const compareTools: ToolDef[] = [
  defineTool({
    name: 'compare_periods',
    title: 'Compare two periods',
    description:
      'Compares search performance between two date ranges: totals with change, an exact split of the click change into "shown more or less often" (impressions) versus "clicked more or less often" (CTR), and the pages, queries, countries or devices that moved the most, including ones that are new or gone. Use it to answer "what changed and where".',
    tier: 'read',
    input: {
      ...analyticsShape,
      compare_to: compareToArg,
      previous_start: z.string().optional().describe('Start of the earlier period (YYYY-MM-DD), with compare_to: "custom".'),
      previous_end: z.string().optional().describe('End of the earlier period, with compare_to: "custom".'),
      dimension: z.enum(['none', 'page', 'query', 'country', 'device']).default('page').describe('What to break the change down by. none gives totals only.'),
      show: z.enum(['all', 'gains', 'losses']).default('all'),
      limit: z.number().int().min(1).max(200).default(20).describe('How many movers to list.'),
      min_impressions: z.number().int().min(0).default(0).describe('Ignore items below this many impressions in their better period.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const requested = resolveDateRange(args, ctx.now());
      const requestedEarlier = comparisonPeriod(requested, args, ctx.now());
      const base = baseFromArgs(args, site, ctx, []);

      const cmp = await loadComparison(ctx, base, requested, requestedEarlier);
      const current = cmp.current;
      const earlier = cmp.earlier ?? requestedEarlier;
      const after = cmp.after;
      const before = cmp.before ?? NO_TOTALS;
      const header = `${site} · ${args.type}\nLater period:   ${label(current)}\nEarlier period: ${label(earlier)}`;
      if (before.impressions === 0 && after.impressions === 0) {
        return ok(`${header}\n\nNot enough data: the property had no impressions in either period for this selection.`, { site, current, earlier, before, after });
      }
      const noteLines = (notes: string[]) => (notes.length ? ['', ...notes.map((n) => `- ${n}`)] : []);
      if (isLowVolume(before) && isLowVolume(after)) {
        return ok(
          [header, '', totalsTable(before, after), '', `Not enough data to analyse: both periods have ${lowVolumeText}, so differences at this size are mostly noise. The figures above are what Google reports; no conclusion is drawn from them.`, ...noteLines(cmp.notes)].join('\n'),
          { site, current, earlier, before, after, lowVolume: true },
        );
      }

      const lines = [header, '', totalsTable(before, after), '', splitSentence(before, after)];
      const notes: string[] = [];
      let movers: Mover[] = [];
      if (args.dimension !== 'none') {
        const dims = baseFromArgs(args, site, ctx, [args.dimension]);
        const [b, a] = await Promise.all([fetchPeriodRows(ctx, dims, earlier), fetchPeriodRows(ctx, dims, current)]);
        movers = joinPeriods(b.rows, a.rows, { beforeTruncated: b.truncated, afterTruncated: a.truncated })
          .filter((m) => Math.max(m.before.impressions, m.after.impressions) >= args.min_impressions)
          .filter((m) => (args.show === 'gains' ? m.clickChange > 0 : args.show === 'losses' ? m.clickChange < 0 : true))
          .sort((x, y) => Math.abs(y.clickChange) - Math.abs(x.clickChange) || y.after.impressions - x.after.impressions)
          .slice(0, args.limit);
        if (movers.length > 0) {
          lines.push(
            '',
            `Biggest movers by ${args.dimension}${args.show === 'all' ? '' : ` (${args.show} only)`}:`,
            '',
            table(
              [args.dimension, 'status', 'clicks earlier', 'clicks later', 'change', 'impr. earlier', 'impr. later', 'pos. earlier', 'pos. later'],
              movers.map((m) => [
                m.key,
                m.status === 'both' ? null : m.status,
                int(m.before.clicks),
                int(m.after.clicks),
                signed(m.clickChange),
                int(m.before.impressions),
                int(m.after.impressions),
                pos(m.before.position),
                pos(m.after.position),
              ]),
            ),
          );
        } else {
          lines.push('', `No ${args.dimension} rows match this selection.`);
        }
        if (b.truncated || a.truncated) {
          notes.push(
            `The breakdown covers the top rows by clicks only (Google returned the ${int(ROW_CAP)}-row maximum). Items missing from a capped period are left out, because whether they are new, lost or just below the cut is unknown.`,
          );
        }
        if (args.dimension === 'query') notes.push('Query rows exclude anonymised queries, so they sum to less than the totals above.');
      }
      notes.push(...cmp.notes);
      lines.push(...noteLines(notes));

      return ok(lines.join('\n'), {
        site,
        current,
        earlier,
        before,
        after,
        split: splitParts(before, after),
        movers: movers.map((m) => ({ key: m.key, status: m.status, clicksBefore: m.before.clicks, clicksAfter: m.after.clicks, clickChange: m.clickChange, impressionChange: m.impressionChange })),
      });
    },
  }),
];
