import { z } from 'zod';
import { provisionalNote, provisionalStart } from '../analysis/comparable.js';
import { fetchPeriodRows } from '../analysis/compare.js';
import { daysIn, label } from '../analysis/periods.js';
import { autoGranularity, barChart, buildSeries, formatMetric, metricValue, pointLabel, type Granularity, type Metric, type Point } from '../analysis/series.js';
import { ok } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { addDays, analyticsShape, resolveDateRange } from './analytics.js';
import { baseFromArgs } from './compare.js';
import { defineTool, type ToolDef } from './types.js';

const NAMES: Record<Metric, string> = { clicks: 'clicks', impressions: 'impressions', ctr: 'CTR', position: 'average position' };
const UNIT: Record<Granularity, string> = { day: 'day', week: 'week', month: 'month' };

function when(point: Point, granularity: Granularity): string {
  if (granularity === 'day') return `on ${point.start}`;
  if (granularity === 'week') return `in the week of ${point.start}`;
  return `in ${pointLabel(point, granularity)}`;
}

export const chartTools: ToolDef[] = [
  defineTool({
    name: 'search_chart',
    title: 'Chart a metric over time',
    description:
      'Draws clicks, impressions, CTR or average position over time for a property, as a text chart that reads the same in every client, with totals and the highest and lowest points. Groups by day, week or month (chosen from the length of the range unless given). Days on which nothing was shown are included as zero. The same series is returned as data for clients that can plot it. Accepts the same filters as search_analytics.',
    tier: 'read',
    input: {
      ...analyticsShape,
      metric: z.enum(['clicks', 'impressions', 'ctr', 'position']).default('clicks'),
      granularity: z.enum(['auto', 'day', 'week', 'month']).default('auto').describe('auto: days up to 45 days, weeks up to 200 days, then months. Weeks start on Monday.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const requested = resolveDateRange(args, ctx.now());
      const base = baseFromArgs(args, site, ctx, ['date']);
      const metric: Metric = args.metric;
      const granularity: Granularity = args.granularity === 'auto' ? autoGranularity(daysIn(requested)) : args.granularity;

      const result = await fetchPeriodRows(ctx, base, requested);
      // Google leaves out days it has not published yet, exactly as it leaves out days with nothing.
      // At the recent end of the range that means "not known", so those days are not drawn as zero.
      const lastWithData = result.rows.reduce((max, r) => ((r.keys[0] ?? '') > max ? r.keys[0]! : max), '');
      const settledEnd = addDays(provisionalStart(ctx.now()), -2);
      const knownEnd = lastWithData > settledEnd ? lastWithData : settledEnd;
      const period = lastWithData && knownEnd < requested.endDate && knownEnd >= requested.startDate ? { ...requested, endDate: knownEnd } : requested;
      const series = buildSeries(result.rows, period, granularity);
      const header = `${site} · ${args.type} · ${NAMES[metric]} by ${UNIT[granularity]}\n${label(period)}`;
      const data = { site, period, metric, granularity, series, chart: { type: metric === 'clicks' || metric === 'impressions' ? 'bar' : 'line', x: 'start', y: metric } };

      const clicks = series.reduce((n, p) => n + p.clicks, 0);
      const impressions = series.reduce((n, p) => n + p.impressions, 0);
      if (impressions === 0) {
        return ok(`${header}\n\nNo impressions in this range for this selection, so there is nothing to draw.`, data);
      }

      const lines = [header, '', barChart(series, metric, 30, granularity)];
      const notes: string[] = [];
      if (series.some((p) => p.partial)) notes.push(`* an incomplete ${UNIT[granularity]}: the range covers only part of it, so its total is not comparable with the full ones.`);

      // Highest and lowest are only meaningful between buckets of the same length.
      const full = series.filter((p) => !p.partial);
      const comparable = (full.length > 0 ? full : series).filter((p) => metricValue(p, metric) !== null);
      const sorted = [...comparable].sort((a, b) => metricValue(a, metric)! - metricValue(b, metric)!);
      const low = sorted[0];
      const high = sorted[sorted.length - 1];
      const show = (p: Point) => `${formatMetric(metricValue(p, metric), metric)} ${when(p, granularity)}`;

      lines.push('');
      if (metric === 'clicks' || metric === 'impressions') {
        const total = metric === 'clicks' ? clicks : impressions;
        lines.push(`Total: ${formatMetric(total, metric)} ${metric} · average ${formatMetric(total / daysIn(period), metric)} per day`);
        if (high && low && comparable.length > 1) lines.push(`Highest: ${show(high)}`, `Lowest: ${show(low)}`);
      } else if (metric === 'ctr') {
        lines.push(`Overall: ${formatMetric(clicks / impressions, 'ctr')} CTR (${formatMetric(clicks, 'clicks')} clicks from ${formatMetric(impressions, 'impressions')} impressions)`);
        if (high && low && comparable.length > 1) lines.push(`Highest: ${show(high)}`, `Lowest: ${show(low)}`);
      } else {
        const weighted = series.filter((p) => p.position !== null);
        if (weighted.length === 0) {
          return ok(`${header}\n\nGoogle reports no position for this search type, so there is nothing to draw. Chart clicks or impressions instead.`, data);
        }
        const shown = weighted.reduce((n, p) => n + p.impressions, 0);
        lines.push(`Overall: ${formatMetric(weighted.reduce((n, p) => n + p.position! * p.impressions, 0) / shown, 'position')} average position, weighted by impressions`);
        if (high && low && comparable.length > 1) lines.push(`Best: ${show(low)}`, `Worst: ${show(high)}`);
        notes.push('Position 1 is the top result, so a lower number is better and a shorter bar is a better position.');
      }
      if (metric === 'ctr' || metric === 'position') {
        if (series.some((p) => metricValue(p, metric) === null)) notes.push(`"–" marks a ${UNIT[granularity]} with no impressions, where there is no ${NAMES[metric]} to report.`);
      }
      if (period.endDate < requested.endDate) notes.push(`Google returned no data yet from ${addDays(period.endDate, 1)} to ${requested.endDate}; those days are left out of the chart and the average.`);
      const provisional = provisionalNote(period, base.dataState ?? 'all', ctx.now());
      if (provisional) notes.push(provisional);
      if (result.truncated) notes.push('Google returned the maximum number of rows; the series may be incomplete.');
      if (notes.length > 0) lines.push('', ...notes.map((n) => (n.startsWith('*') ? n : `- ${n}`)));

      return ok(lines.join('\n'), { ...data, totals: { clicks, impressions, ctr: clicks / impressions } });
    },
  }),
];
