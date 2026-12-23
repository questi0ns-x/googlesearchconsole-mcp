import { z } from 'zod';
import { decompose, fetchPeriodRows, fetchTotals, joinPeriods, ROW_CAP, type BaseQuery, type Mover } from '../analysis/compare.js';
import { daysIn, label, previousPeriod, yearBefore, type Period } from '../analysis/periods.js';
import { int, pct, pctChange, points, pos, signed, signedPos } from '../analysis/text.js';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { analyticsShape, PROVISIONAL_DAYS, reachesProvisionalDays, resolveDateRange } from './analytics.js';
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

export function comparisonPeriod(
  current: Period,
  args: { compare_to: 'previous_period' | 'previous_year' | 'custom'; previous_start?: string; previous_end?: string },
): Period {
  if (args.compare_to === 'previous_year') return yearBefore(current);
  if (args.compare_to === 'previous_period') return previousPeriod(current);
  if (!args.previous_start || !args.previous_end) {
    throw new GscError('INVALID_ARGUMENT', 'compare_to: "custom" needs both previous_start and previous_end.');
  }
  return resolveDateRange({ start_date: args.previous_start, end_date: args.previous_end }, new Date());
}

export function provisionalWarning(current: Period, dataState: string, now: Date): string | null {
  if (dataState === 'final' || !reachesProvisionalDays(current.endDate, now)) return null;
  return `The later period includes the last ${PROVISIONAL_DAYS} days, whose numbers are provisional and still rising. Part of any drop shown can be this alone; end the range ${PROVISIONAL_DAYS + 1} days ago or use data_state: "final" to rule it out.`;
}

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
      const current = resolveDateRange(args, ctx.now());
      const earlier = comparisonPeriod(current, args);
      const base = baseFromArgs(args, site, ctx, []);

      const [before, after] = await Promise.all([fetchTotals(ctx, base, earlier), fetchTotals(ctx, base, current)]);
      const header = `${site} · ${args.type}\nLater period:   ${label(current)}\nEarlier period: ${label(earlier)}`;
      if (before.impressions === 0 && after.impressions === 0) {
        return ok(`${header}\n\nNot enough data: the property had no impressions in either period for this selection.`, { site, current, earlier, before, after });
      }

      const split = decompose(before, after);
      const totals = table(
        ['metric', 'earlier', 'later', 'change', '% change'],
        [
          ['clicks', int(before.clicks), int(after.clicks), signed(split.clickChange), pctChange(before.clicks, after.clicks)],
          ['impressions', int(before.impressions), int(after.impressions), signed(after.impressions - before.impressions), pctChange(before.impressions, after.impressions)],
          ['ctr', pct(before.ctr), pct(after.ctr), points(after.ctr - before.ctr), null],
          ['position', pos(before.position), pos(after.position), before.position !== null && after.position !== null ? signedPos(after.position - before.position) : null, null],
        ],
      );
      const lines = [
        header,
        '',
        totals,
        '',
        `Click change of ${signed(split.clickChange)}: ${signed(split.fromImpressions)} from impressions (shown more or less often), ${signed(split.fromCtr)} from CTR (clicked more or less often when shown).`,
      ];

      const notes: string[] = [];
      let movers: Mover[] = [];
      if (args.dimension !== 'none') {
        const dims = baseFromArgs(args, site, ctx, [args.dimension]);
        const [b, a] = await Promise.all([fetchPeriodRows(ctx, dims, earlier), fetchPeriodRows(ctx, dims, current)]);
        movers = joinPeriods(b.rows, a.rows)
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
          notes.push(`The breakdown covers the top rows by clicks only (Google returned the ${int(ROW_CAP)}-row maximum); long-tail items are not ranked.`);
        }
        if (args.dimension === 'query') notes.push('Query rows exclude anonymised queries, so they sum to less than the totals above.');
      }

      const warning = provisionalWarning(current, base.dataState, ctx.now());
      if (warning) notes.push(warning);
      if (daysIn(current) !== daysIn(earlier)) {
        notes.push(`The periods have different lengths (${daysIn(earlier)} vs ${daysIn(current)} days), so totals are not directly comparable.`);
      }
      if (args.compare_to === 'previous_period' && daysIn(current) % 7 !== 0) {
        notes.push('The periods are not whole weeks, so they contain different mixes of weekdays.');
      }
      if (notes.length) lines.push('', ...notes.map((n) => `- ${n}`));

      return ok(lines.join('\n'), {
        site,
        current,
        earlier,
        before,
        after,
        split,
        movers: movers.map((m) => ({ key: m.key, status: m.status, clicksBefore: m.before.clicks, clicksAfter: m.after.clicks, clickChange: m.clickChange, impressionChange: m.impressionChange })),
      });
    },
  }),
];
