import { z } from 'zod';
import { loadComparison, provisionalStart } from '../analysis/comparable.js';
import { fetchPeriodRows, joinPeriods, LOW_VOLUME, NO_TOTALS, ROW_CAP, type Mover } from '../analysis/compare.js';
import { concentration, findOnset, lossShare, lossTotals, topShare, weekdayBaseline, zeroFill, type LossShare } from '../analysis/drop.js';
import { daysIn, label } from '../analysis/periods.js';
import { int, pctChange, signed } from '../analysis/text.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { analyticsShape, resolveDateRange } from './analytics.js';
import { baseFromArgs, compareToArg, comparisonPeriod, splitParts, splitSentence, totalsTable } from './compare.js';
import { indexState, inspectUrl, likelyCause, type IndexState } from './inspection.js';
import { defineTool, type ToolDef } from './types.js';

/** A fall smaller than this is treated as normal variation. */
const MIN_DROP = 0.05;
const ONSET = { threshold: 0.8, minRun: 3 };
/** Impressions within this share of the earlier period count as "held". */
const FLAT = 0.1;
const BREAKDOWNS = ['page', 'query', 'device', 'country'] as const;
type Breakdown = (typeof BREAKDOWNS)[number];

interface Losses {
  movers: Mover[];
  /** Every losing item, worst first. */
  all: LossShare[];
  lost: number;
  gained: number;
  truncated: boolean;
}

function lossSection(dimension: Breakdown, losses: Losses | undefined, limit: number): string[] {
  if (!losses) return [`The breakdown by ${dimension} is unavailable (the request failed); the rest of the diagnosis does not depend on it.`];
  if (losses.all.length === 0) return [`No ${dimension} lost clicks (or Google returned no ${dimension} rows).`];
  const by = new Map(losses.movers.map((m) => [m.key, m]));
  const lines = [
    table(
      [dimension, 'clicks earlier', 'clicks later', 'change', 'share of clicks lost'],
      losses.all.slice(0, limit).map((s) => [s.key, int(by.get(s.key)!.before.clicks), int(by.get(s.key)!.after.clicks), signed(s.clickChange), `${Math.round(s.share * 100)}%`]),
    ),
  ];
  if (losses.gained > 0) {
    lines.push(`Shares are of the ${int(losses.lost)} clicks lost by the ${int(losses.all.length)} ${dimension} rows that fell; rows that grew gained ${int(losses.gained)}.`);
  }
  return lines;
}

export const dropTools: ToolDef[] = [
  defineTool({
    name: 'diagnose_traffic_drop',
    title: 'Diagnose a traffic drop',
    description:
      'Investigates a fall in search clicks between two periods of equal length: how big it is, whether it comes from being shown less (impressions) or clicked less (CTR), since which day clicks have stayed low, which pages, queries, devices and countries lost the most and what share of the lost clicks each accounts for, and the index status of the worst pages. Ends with a cautious reading of what the evidence points to. Inspecting pages uses the daily URL inspection quota.',
    tier: 'read',
    input: {
      ...analyticsShape,
      compare_to: compareToArg,
      previous_start: z.string().optional().describe('Start of the earlier period, with compare_to: "custom". Must be as long as the later period.'),
      previous_end: z.string().optional().describe('End of the earlier period, with compare_to: "custom".'),
      inspect_top: z.number().int().min(0).max(10).default(3).describe('How many of the worst pages to inspect. 0 skips inspection.'),
      limit: z.number().int().min(1).max(25).default(5).describe('Rows per breakdown.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const requested = resolveDateRange(args, ctx.now());
      const requestedEarlier = comparisonPeriod(requested, args, ctx.now());
      if (daysIn(requested) !== daysIn(requestedEarlier)) {
        throw new GscError(
          'INVALID_ARGUMENT',
          `A drop can only be diagnosed between periods of the same length; got ${daysIn(requestedEarlier)} days against ${daysIn(requested)}.`,
          'Give previous_start and previous_end a range as long as the later period, or use compare_periods for unequal ranges.',
        );
      }
      const base = baseFromArgs(args, site, ctx, []);
      const cmp = await loadComparison(ctx, base, requested, requestedEarlier);
      const current = cmp.current;
      const earlier = cmp.earlier ?? requestedEarlier;
      const after = cmp.after;
      const before = cmp.before ?? NO_TOTALS;
      const header = `${site} · ${args.type}\nLater period:   ${label(current)}\nEarlier period: ${label(earlier)}`;
      const noteLines = (notes: string[]) => (notes.length ? ['', ...notes.map((n) => `- ${n}`)] : []);

      if (before.impressions === 0 && after.impressions === 0) {
        return ok(`${header}\n\nNot enough data: the property had no impressions in either period, so there is no drop to diagnose.`, { site, current, earlier });
      }
      const totals = totalsTable(before, after);
      if (before.clicks < LOW_VOLUME.clicks) {
        return ok(
          [header, '', totals, '', `Not enough data to diagnose: the earlier period had ${int(before.clicks)} clicks, and below ${LOW_VOLUME.clicks} a change cannot be told apart from noise. No breakdown or page inspection was run.`, ...noteLines(cmp.notes)].join('\n'),
          { site, current, earlier, before, after, drop: false, lowVolume: true },
        );
      }
      const clickChange = after.clicks - before.clicks;
      if (clickChange / before.clicks > -MIN_DROP) {
        return ok(
          [header, '', totals, '', `No significant drop: clicks changed by ${pctChange(before.clicks, after.clicks) ?? '0%'} between the two periods (the threshold is -${MIN_DROP * 100}%). If a drop is visible elsewhere, try different dates or a filter.`, ...noteLines(cmp.notes)].join('\n'),
          { site, current, earlier, before, after, drop: false },
        );
      }

      // Breakdowns, one dimension at a time so a long range does not send eight heavy requests at once.
      const by: Partial<Record<Breakdown, Losses>> = {};
      for (const dimension of BREAKDOWNS) {
        try {
          const dims = baseFromArgs(args, site, ctx, [dimension]);
          const [b, a] = await Promise.all([fetchPeriodRows(ctx, dims, earlier), fetchPeriodRows(ctx, dims, current)]);
          const movers = joinPeriods(b.rows, a.rows, { beforeTruncated: b.truncated, afterTruncated: a.truncated });
          by[dimension] = { movers, all: lossShare(movers, Infinity), ...lossTotals(movers), truncated: b.truncated || a.truncated };
        } catch {
          // Reported below as unavailable; totals and the other breakdowns still stand.
        }
      }

      // Timing: since which day have clicks stayed below the same weekday's earlier average?
      const provisional = base.dataState === 'final' ? null : provisionalStart(ctx.now());
      const series = zeroFill(cmp.dailyAfter, current).filter((d) => !provisional || d.date < provisional);
      const onset = findOnset(series, weekdayBaseline(zeroFill(cmp.dailyBefore, earlier)), ONSET);
      const below = `at least ${Math.round((1 - ONSET.threshold) * 100)}% below the earlier period's average for the same weekday`;
      const leftOut = provisional && current.endDate >= provisional ? ' (provisional days left out)' : '';
      const timing = !onset
        ? `Timing: no start date stands out — clicks did not stay ${below} through to the end of the period${leftOut}. The decline is gradual, uneven, or has partly recovered.`
        : onset === current.startDate
          ? `Timing: clicks were ${below} on every day of the later period${leftOut}, so the drop began on or before ${onset}.`
          : `Timing: clicks have been ${below} on every day since ${onset}${leftOut}.`;

      const lines = [header, '', totals, '', splitSentence(before, after), timing];
      for (const dimension of BREAKDOWNS) {
        lines.push('', `Biggest losses by ${dimension}:`, '', ...lossSection(dimension, by[dimension], args.limit));
      }
      const pages = by.page?.all ?? [];
      const spread = pages.length > 0 ? concentration(pages) : null;
      if (spread) {
        const n = Math.min(3, pages.length);
        const share = Math.round(topShare(pages, 3) * 100);
        lines.push('', `Spread: ${spread} — the ${n === 1 ? 'worst page accounts' : `${n} worst pages account`} for ${share}% of the clicks lost by pages.`);
      }

      // Index status of the worst pages.
      const inspected: Array<{ url: string; state: IndexState; coverage: string | null; cause: string | null }> = [];
      const inspectionNotes: string[] = [];
      for (const share of pages.slice(0, args.inspect_top)) {
        try {
          const s = await inspectUrl(site, share.key, ctx);
          const state: IndexState = indexState(s);
          inspected.push({ url: share.key, state, coverage: s.coverageState, cause: state === 'unknown' ? null : likelyCause(s) });
        } catch (err) {
          if (err instanceof GscError && err.code === 'QUOTA_EXCEEDED') {
            inspectionNotes.push(`The URL inspection quota for this property was reached, so the remaining worst pages were not inspected (${err.message}) Run inspect_url on them once it resets.`);
            break;
          }
          if (err instanceof GscError && err.code === 'RATE_LIMITED') {
            inspectionNotes.push(`The remaining worst pages were not inspected. ${err.message}`);
            break;
          }
          inspectionNotes.push(`${share.key} could not be inspected: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (inspected.length > 0) {
        lines.push('', 'Index status of the worst pages:');
        for (const i of inspected) {
          lines.push(
            i.state === 'unknown'
              ? `- ${i.url}: index status unknown (Google returned no verdict for this URL)`
              : `- ${i.url}: ${i.state} (${i.coverage ?? 'no coverage state'})${i.cause ? ` — ${i.cause}` : ''}`,
          );
        }
      }

      // Reading: what the evidence above points to, stated as conditions, not verdicts.
      const reading: string[] = [];
      const notIndexed = inspected.filter((i) => i.state === 'not indexed');
      if (notIndexed.length > 0) {
        const one = notIndexed.length === 1;
        reading.push(
          `${notIndexed.length} of the ${inspected.length} inspected pages ${one ? 'is' : 'are'} not in Google's index now (the API does not say since when). If ${one ? 'it was' : 'they were'} indexed during the earlier period, that explains the impressions lost on ${one ? 'that page' : 'those pages'}; fix the cause shown above first.`,
        );
      }
      const parts = splitParts(before, after);
      const impressionChange = before.impressions > 0 ? (after.impressions - before.impressions) / before.impressions : 0;
      const impressionPct = `${impressionChange > 0 ? '+' : ''}${(impressionChange * 100).toFixed(0)}%`;
      if (!parts) {
        reading.push('One period has too few impressions to separate "shown less" from "clicked less".');
      } else if (parts.fromCtr < 0 && Math.abs(parts.fromCtr) > Math.abs(parts.fromImpressions)) {
        if (Math.abs(impressionChange) <= FLAT) {
          reading.push(`Most of the loss comes from CTR while impressions held (${impressionPct}): the site is shown about as often but chosen less. If your pages did not change, look at what changed on the results page (an AI Overview, ads or a new feature above the result, a competitor with a stronger snippet) and at the titles and descriptions of the pages above.`);
        } else if (impressionChange > FLAT) {
          reading.push(`CTR fell while impressions rose (${impressionPct}). That is often a mix effect, not worse snippets: the site is now shown for more searches where it ranks lower or matters less, which pulls the average CTR down. Compare queries (compare_periods with dimension: "query") before changing titles.`);
        } else {
          reading.push(`Both parts fell, CTR more than impressions (${impressionPct}): the site is shown less and chosen less when shown. Check the pages above for both a ranking loss and a changed results page.`);
        }
        reading.push('Property-wide CTR also moves when the mix of queries and pages changes, so confirm on the pages and queries above before blaming snippets.');
      } else if (parts.fromImpressions < 0) {
        if (before.position === null || after.position === null) {
          reading.push('Most of the loss is impressions. Google reports no position for this selection, so a ranking loss and lower demand cannot be told apart here.');
        } else if (after.position - before.position >= 1) {
          reading.push(`Most of the loss is impressions, and average position worsened by ${(after.position - before.position).toFixed(1)}. That pattern fits a ranking loss: check for a Google update around the start date, content that went stale, or lost links.`);
        } else if (notIndexed.length === 0) {
          reading.push('Most of the loss is impressions while average position held. That pattern fits fewer searches being matched: seasonal demand, queries the site no longer appears for, or pages dropping out of the index (inspect more pages to rule that out).');
        }
      }
      if (spread === 'concentrated') {
        reading.push('The loss is concentrated in a few pages, which makes a cause specific to those pages more likely than a site-wide one.');
      } else if (spread === 'broad') {
        reading.push('The loss is spread over many pages, which makes a site-wide cause more likely: a technical change (robots.txt, redirects, server errors, a migration), an algorithm update, or seasonality.');
      }
      for (const dimension of ['device', 'country'] as const) {
        const losses = by[dimension];
        const worst = losses?.all[0];
        const m = worst ? losses?.movers.find((x) => x.key === worst.key) : undefined;
        if (worst && m && worst.share >= 0.7 && m.before.clicks / before.clicks < 0.5) {
          reading.push(`${worst.key} had ${Math.round((m.before.clicks / before.clicks) * 100)}% of the clicks but ${Math.round(worst.share * 100)}% of the clicks lost, so the problem looks specific to that ${dimension}.`);
        }
      }
      if (reading.length === 0) reading.push('The evidence above does not single out a kind of cause.');
      lines.push('', 'Reading:', ...reading.map((r) => `- ${r}`));

      const notes = [...inspectionNotes, ...cmp.notes];
      if (BREAKDOWNS.some((d) => by[d]?.truncated)) {
        notes.push(`A breakdown hit Google's ${int(ROW_CAP)}-row maximum: long-tail items are not ranked, and items missing from a capped period are left out.`);
      }
      notes.push('Query rows exclude anonymised queries, so their losses can sum to less than the total.');
      lines.push(...noteLines(notes));

      return ok(lines.join('\n'), {
        site,
        current,
        earlier,
        before,
        after,
        drop: true,
        split: parts,
        onset,
        spread,
        losses: Object.fromEntries(BREAKDOWNS.map((d) => [d, by[d] ? by[d]!.all.slice(0, args.limit) : null])),
        inspected,
      });
    },
  }),
];
