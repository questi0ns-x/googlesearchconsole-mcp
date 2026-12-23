import { z } from 'zod';
import { loadComparison } from '../analysis/comparable.js';
import { fetchPeriodRows, fetchTotals, joinPeriods, type BaseQuery } from '../analysis/compare.js';
import { label, previousPeriod } from '../analysis/periods.js';
import { int, pct, pctChange, points, signed } from '../analysis/text.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { DEVICES, resolveDateRange } from './analytics.js';
import { siteArg } from './sites.js';
import { defineTool, type ToolDef } from './types.js';

/** First day Google reports AI Overviews and AI Mode performance. */
export const AI_DATA_START = '2026-05-18';

const MEANING = [
  'These figures are AI Overviews and AI Mode combined; Google does not separate them.',
  'An impression means a link to the site was shown inside an AI answer; a click means someone followed it.',
  'Google gives no queries and no position for AI results.',
];

export const aiTools: ToolDef[] = [
  defineTool({
    name: 'ai_performance',
    title: 'AI Overviews and AI Mode performance',
    description:
      'How often the site is cited in Google\'s AI Overviews and AI Mode and how many clicks that brings: totals against the previous period, and the pages, countries, devices or days behind them. Data exists from 2026-05-18. Google reports no queries or positions for AI results, so this cannot tell which searches triggered the citations.',
    tier: 'read',
    input: {
      site: siteArg,
      start_date: z.string().optional().describe('First day, YYYY-MM-DD. Omit to use `days`.'),
      end_date: z.string().optional().describe('Last day, YYYY-MM-DD. Defaults to yesterday (Pacific Time).'),
      days: z.number().int().min(1).max(540).default(28),
      type: z.enum(['web', 'webMultimodal', 'discover']).default('web').describe('web: normal search. webMultimodal: searches that start from an image. discover: Google Discover.'),
      dimension: z.enum(['page', 'country', 'device', 'date']).default('page'),
      countries: z.array(z.string()).optional().describe('Keep only these countries (3-letter ISO codes).'),
      devices: z.array(z.enum(DEVICES)).optional(),
      limit: z.number().int().min(1).max(500).default(10),
      compare: z.boolean().default(true).describe('Compare with the previous period of equal length.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const requested = resolveDateRange(args, ctx.now());
      if (requested.endDate < AI_DATA_START) {
        throw new GscError(
          'INVALID_ARGUMENT',
          `Google has AI Overviews and AI Mode data only from ${AI_DATA_START}; the requested range ends before that.`,
          `Choose a range that ends on or after ${AI_DATA_START}.`,
        );
      }
      const notes: string[] = [];
      const wanted = { ...requested };
      if (wanted.startDate < AI_DATA_START) {
        wanted.startDate = AI_DATA_START;
        notes.push(`The range was shortened to start on ${AI_DATA_START}, the first day Google has AI data.`);
      }
      const wantedEarlier = previousPeriod(wanted);
      const canCompare = args.compare && wantedEarlier.startDate >= AI_DATA_START;
      if (args.compare && !canCompare) {
        notes.push(`There is no earlier period to compare with: the previous ${label(wantedEarlier)} falls before ${AI_DATA_START}.`);
      }

      const ai: BaseQuery = {
        site,
        dimensions: [],
        type: args.type,
        scope: 'generativeAi',
        filters: [],
        countries: args.countries,
        devices: args.devices,
        dataState: ctx.config.dataState,
      };
      const byDimension: BaseQuery = { ...ai, dimensions: [args.dimension] };
      const joinable = canCompare && args.dimension !== 'date';

      // Day-by-day totals first: with final data the last days can be missing, and both periods are then shortened alike.
      const cmp = await loadComparison(ctx, ai, wanted, canCompare ? wantedEarlier : null);
      const current = cmp.current;
      const earlier = cmp.earlier ?? wantedEarlier;
      const after = cmp.after;
      const before = cmp.before;
      notes.push(...cmp.notes);
      const [overall, rowsNow, rowsBefore] = await Promise.all([
        fetchTotals(ctx, { ...ai, scope: 'overall' }, current),
        fetchPeriodRows(ctx, byDimension, current),
        joinable ? fetchPeriodRows(ctx, byDimension, earlier) : Promise.resolve(null),
      ]);

      const header = `${site} · ${args.type} · AI Overviews + AI Mode · ${label(current)}`;
      const context = `All search results on this property for the same period (context only): ${int(overall.clicks)} clicks, ${int(overall.impressions)} impressions. Do not add the AI figures to these.`;

      if (after.impressions === 0 && rowsNow.rows.length === 0) {
        return ok(
          [
            header,
            '',
            'Google returned no AI Overview or AI Mode data for this selection. Usual reasons:',
            '- too few AI impressions in the period for Google to report them;',
            '- the pages do not declare canonical URLs;',
            '- the site opted out through the "Search generative AI" control;',
            '- the filters (country, device, type) match nothing.',
            '',
            context,
            ...notes.map((n) => `- ${n}`),
          ].join('\n'),
          { site, current, ai: after, overall },
        );
      }

      const lines = [header, ''];
      if (before) {
        lines.push(
          `Compared with ${label(earlier)}:`,
          '',
          table(
            ['metric', 'earlier', 'later', 'change', '% change'],
            [
              ['clicks', int(before.clicks), int(after.clicks), signed(after.clicks - before.clicks), pctChange(before.clicks, after.clicks)],
              ['impressions', int(before.impressions), int(after.impressions), signed(after.impressions - before.impressions), pctChange(before.impressions, after.impressions)],
              ['ctr', pct(before.ctr), pct(after.ctr), points(after.ctr - before.ctr), null],
            ],
          ),
        );
      } else {
        lines.push(`AI total: ${int(after.clicks)} clicks, ${int(after.impressions)} impressions, CTR ${pct(after.ctr)}`);
      }

      const shown = rowsNow.rows.slice(0, args.limit);
      if (rowsBefore) {
        const movers = new Map(joinPeriods(rowsBefore.rows, rowsNow.rows, { beforeTruncated: rowsBefore.truncated, afterTruncated: rowsNow.truncated }).map((m) => [m.key, m]));
        lines.push(
          '',
          table(
            [args.dimension, 'clicks', 'impressions', 'ctr', 'click change'],
            shown.map((r) => {
              const m = movers.get(r.keys[0] ?? '');
              return [r.keys[0] ?? '', int(r.clicks), int(r.impressions), pct(r.ctr), !m ? null : m.status === 'new' ? 'new' : signed(m.clickChange)];
            }),
          ),
        );
        const lost = [...movers.values()].filter((m) => m.status === 'lost').sort((a, b) => b.before.impressions - a.before.impressions);
        if (lost.length > 0) {
          lines.push(
            '',
            `No longer cited (shown in the earlier period only): ${lost
              .slice(0, 5)
              .map((m) => `${m.key} (${int(m.before.clicks)} clicks, ${int(m.before.impressions)} impressions then)`)
              .join('; ')}${lost.length > 5 ? `; and ${lost.length - 5} more` : ''}`,
          );
        }
      } else {
        lines.push('', table([args.dimension, 'clicks', 'impressions', 'ctr'], shown.map((r) => [r.keys[0] ?? '', int(r.clicks), int(r.impressions), pct(r.ctr)])));
      }
      if (rowsNow.rows.length > shown.length) lines.push(`…and ${int(rowsNow.rows.length - shown.length)} more rows (raise limit to see them).`);

      lines.push('', context, '', ...[...MEANING, ...notes].map((n) => `- ${n}`));
      if (args.dimension === 'page') lines.push('- Page rows can add up to less than the total, which Google counts at property level.');

      return ok(lines.join('\n'), {
        site,
        current,
        earlier: before ? earlier : null,
        ai: after,
        aiBefore: before,
        overall,
        rows: shown.map((r) => ({ [args.dimension]: r.keys[0] ?? '', clicks: r.clicks, impressions: r.impressions, ctr: r.ctr })),
      });
    },
  }),
];
