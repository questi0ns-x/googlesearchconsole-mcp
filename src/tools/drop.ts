import { z } from 'zod';
import { decompose, fetchPeriodRows, joinPeriods, totalsOf, type Mover } from '../analysis/compare.js';
import { concentration, findOnset, lossShare, type LossShare } from '../analysis/drop.js';
import { daysIn, label } from '../analysis/periods.js';
import { int, pct, pctChange, points, pos, signed, signedPos } from '../analysis/text.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { analyticsShape, resolveDateRange } from './analytics.js';
import { baseFromArgs, compareToArg, comparisonPeriod, provisionalWarning } from './compare.js';
import { inspectUrl, isIndexed, likelyCause } from './inspection.js';
import { defineTool, type ToolDef } from './types.js';

/** A fall smaller than this is treated as normal variation. */
const MIN_DROP = 0.05;
const ONSET = { threshold: 0.8, minRun: 3 };
const BREAKDOWNS = ['page', 'query', 'device', 'country'] as const;

function lossTable(dimension: string, shares: LossShare[], movers: Mover[]): string {
  if (shares.length === 0) return `No ${dimension} lost clicks (or Google returned no ${dimension} rows).`;
  const by = new Map(movers.map((m) => [m.key, m]));
  return table(
    [dimension, 'clicks earlier', 'clicks later', 'change', 'share of loss'],
    shares.map((s) => [s.key, int(by.get(s.key)!.before.clicks), int(by.get(s.key)!.after.clicks), signed(s.clickChange), `${Math.round(s.share * 100)}%`]),
  );
}

export const dropTools: ToolDef[] = [
  defineTool({
    name: 'diagnose_traffic_drop',
    title: 'Diagnose a traffic drop',
    description:
      'Investigates a fall in search clicks: how big it is, whether it comes from being shown less (impressions) or clicked less (CTR), the day it started, which pages, queries, devices and countries lost the most and what share of the loss each explains, and the index status of the worst pages. Ends with a reading of the likely kind of cause. Inspecting pages uses the daily URL inspection quota.',
    tier: 'read',
    input: {
      ...analyticsShape,
      compare_to: compareToArg,
      previous_start: z.string().optional().describe('Start of the earlier period, with compare_to: "custom".'),
      previous_end: z.string().optional().describe('End of the earlier period, with compare_to: "custom".'),
      inspect_top: z.number().int().min(0).max(10).default(3).describe('How many of the worst pages to inspect. 0 skips inspection.'),
      limit: z.number().int().min(1).max(25).default(5).describe('Rows per breakdown.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const current = resolveDateRange(args, ctx.now());
      const earlier = comparisonPeriod(current, args);
      const daily = baseFromArgs(args, site, ctx, ['date']);

      const [dailyBefore, dailyAfter] = await Promise.all([fetchPeriodRows(ctx, daily, earlier), fetchPeriodRows(ctx, daily, current)]);
      const before = totalsOf(dailyBefore.rows);
      const after = totalsOf(dailyAfter.rows);
      const header = `${site} · ${args.type}\nLater period:   ${label(current)}\nEarlier period: ${label(earlier)}`;

      if (before.impressions === 0 && after.impressions === 0) {
        return ok(`${header}\n\nNot enough data: the property had no impressions in either period, so there is no drop to diagnose.`, { site, current, earlier });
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
      const warning = provisionalWarning(current, daily.dataState, ctx.now());

      if (before.clicks === 0 || split.clickChange / before.clicks > -MIN_DROP) {
        return ok(
          [header, '', totals, '', `No significant drop: clicks changed by ${pctChange(before.clicks, after.clicks) ?? '0%'} between the two periods (the threshold is -${MIN_DROP * 100}%). If a drop is visible elsewhere, try different dates or a filter.`, ...(warning ? ['', `- ${warning}`] : [])].join('\n'),
          { site, current, earlier, before, after, drop: false },
        );
      }

      const totalLoss = -split.clickChange;
      const fetched = await Promise.all(
        BREAKDOWNS.map(async (dimension) => {
          const base = baseFromArgs(args, site, ctx, [dimension]);
          const [b, a] = await Promise.all([fetchPeriodRows(ctx, base, earlier), fetchPeriodRows(ctx, base, current)]);
          const movers = joinPeriods(b.rows, a.rows);
          return { dimension, movers, shares: lossShare(movers, totalLoss, args.limit), truncated: b.truncated || a.truncated };
        }),
      );
      const by = Object.fromEntries(fetched.map((f) => [f.dimension, f])) as Record<(typeof BREAKDOWNS)[number], (typeof fetched)[number]>;

      const onset = findOnset(
        dailyAfter.rows.map((r) => ({ date: r.keys[0] ?? '', clicks: r.clicks })),
        before.clicks / daysIn(earlier),
        ONSET,
      );
      const pageSpread = by.page.shares.length > 0 ? concentration(by.page.shares) : null;

      const lines = [
        header,
        '',
        totals,
        '',
        `Click change of ${signed(split.clickChange)}: ${signed(split.fromImpressions)} from impressions (shown less often), ${signed(split.fromCtr)} from CTR (clicked less often when shown).`,
        onset
          ? onset === current.startDate
            ? `Timing: clicks were already at least ${Math.round((1 - ONSET.threshold) * 100)}% below the earlier daily average on the first day of the later period (${onset}), so the drop started on or before it.`
            : `Timing: the drop started around ${onset}, the first of ${ONSET.minRun}+ consecutive days at least ${Math.round((1 - ONSET.threshold) * 100)}% below the earlier daily average.`
          : 'Timing: no single start date stands out; the decline is gradual or spread across the period.',
      ];
      for (const dimension of BREAKDOWNS) {
        lines.push('', `Biggest losses by ${dimension}:`, '', lossTable(dimension, by[dimension].shares, by[dimension].movers));
      }
      if (pageSpread) {
        lines.push(
          '',
          pageSpread === 'concentrated'
            ? 'Spread: concentrated — the three worst pages explain most of the loss.'
            : 'Spread: broad — no small group of pages explains the loss.',
        );
      }

      // Index status of the worst pages.
      const inspected: Array<{ url: string; indexed: boolean; coverage: string | null; cause: string | null }> = [];
      const inspectionNotes: string[] = [];
      for (const share of by.page.shares.slice(0, args.inspect_top)) {
        try {
          const s = await inspectUrl(site, share.key, ctx);
          inspected.push({ url: share.key, indexed: isIndexed(s), coverage: s.coverageState, cause: likelyCause(s) });
        } catch (err) {
          if (err instanceof GscError && err.code === 'QUOTA_EXCEEDED') {
            inspectionNotes.push("Today's URL inspection quota for this property is used up, so the worst pages were not inspected. Run inspect_url on them tomorrow.");
            break;
          }
          inspectionNotes.push(`${share.key} could not be inspected: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (inspected.length > 0) {
        lines.push('', 'Index status of the worst pages:');
        for (const i of inspected) {
          lines.push(`- ${i.url}: ${i.indexed ? 'indexed' : 'not indexed'} (${i.coverage ?? 'no coverage state'})${i.cause ? ` — ${i.cause}` : ''}`);
        }
      }

      // Reading: map the pattern to the usual kind of cause.
      const reading: string[] = [];
      const notIndexed = inspected.filter((i) => !i.indexed);
      const ctrDriven = Math.abs(split.fromCtr) > Math.abs(split.fromImpressions);
      if (notIndexed.length > 0) {
        reading.push(`${notIndexed.length} of the ${inspected.length} worst pages ${notIndexed.length === 1 ? 'is' : 'are'} no longer in Google's index. That alone explains lost impressions on those pages; fix the indexing cause shown above first.`);
      }
      if (ctrDriven) {
        reading.push('Most of the loss is CTR: the site is shown about as often but chosen less. Look at what changed on the results page (an AI Overview, ads or a new feature above the result, a competitor with a stronger snippet) and at the title and description of the pages above.');
      } else if (before.position !== null && after.position !== null && after.position - before.position >= 1) {
        reading.push(`Most of the loss is impressions, and average position worsened by ${(after.position - before.position).toFixed(1)}. That points to a ranking loss: check for a Google update around the start date, content that went stale, or lost links.`);
      } else if (notIndexed.length === 0) {
        reading.push('Most of the loss is impressions while average position held. That points to fewer searches being matched: seasonal demand, queries the site no longer appears for, or pages dropping out of the index (inspect more pages to rule that out).');
      }
      if (pageSpread === 'concentrated') {
        reading.push('Because the loss is concentrated, the cause is likely specific to those pages rather than site-wide.');
      } else if (pageSpread === 'broad') {
        reading.push('Because the loss is broad, look for a site-wide cause: a technical change (robots.txt, redirects, server errors, a migration), an algorithm update, or seasonality.');
      }
      for (const dimension of ['device', 'country'] as const) {
        const worst = by[dimension].shares[0];
        const m = worst ? by[dimension].movers.find((x) => x.key === worst.key) : undefined;
        if (worst && m && before.clicks > 0 && worst.share >= 0.7 && m.before.clicks / before.clicks < 0.5) {
          reading.push(`${worst.key} had ${Math.round((m.before.clicks / before.clicks) * 100)}% of the clicks but ${Math.round(worst.share * 100)}% of the loss, so the problem is specific to that ${dimension}.`);
        }
      }
      lines.push('', 'Reading:', ...reading.map((r) => `- ${r}`));

      const notes = [...inspectionNotes];
      if (warning) notes.push(warning);
      if (fetched.some((f) => f.truncated)) notes.push('A breakdown hit Google\'s 25,000-row maximum, so long-tail items are not ranked.');
      notes.push('Query rows exclude anonymised queries, so their losses can sum to less than the total.');
      lines.push('', ...notes.map((n) => `- ${n}`));

      return ok(lines.join('\n'), {
        site,
        current,
        earlier,
        before,
        after,
        drop: true,
        split,
        onset,
        spread: pageSpread,
        losses: Object.fromEntries(fetched.map((f) => [f.dimension, f.shares])),
        inspected,
      });
    },
  }),
];
