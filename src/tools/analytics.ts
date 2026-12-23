import { z } from 'zod';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { int, ok, pct, table } from '../format.js';
import { pacificDay } from '../google/ratelimit.js';
import { resolveSite, sitePath } from '../google/siteurl.js';
import { siteArg } from './sites.js';
import { defineTool, type ToolDef } from './types.js';

export const DIMENSIONS = ['query', 'page', 'country', 'device', 'date', 'hour', 'searchAppearance'] as const;
export const SEARCH_TYPES = ['web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'] as const;
export const FILTER_DIMENSIONS = ['query', 'page', 'country', 'device', 'searchAppearance', 'brandedClassification'] as const;
export const OPERATORS = ['contains', 'equals', 'notContains', 'notEquals', 'includingRegex', 'excludingRegex'] as const;
export const DEVICES = ['DESKTOP', 'MOBILE', 'TABLET'] as const;

export type Dimension = (typeof DIMENSIONS)[number];

export interface AnalyticsFilter {
  dimension: (typeof FILTER_DIMENSIONS)[number];
  operator: (typeof OPERATORS)[number];
  expression: string;
}

export interface AnalyticsQuery {
  /** Exact property identifier (already resolved). */
  site: string;
  startDate: string;
  endDate: string;
  dimensions: Dimension[];
  type: (typeof SEARCH_TYPES)[number];
  scope: 'overall' | 'generativeAi';
  filters: AnalyticsFilter[];
  countries?: string[];
  devices?: Array<(typeof DEVICES)[number]>;
  aggregationType?: 'auto' | 'byPage' | 'byProperty';
  dataState: 'final' | 'all' | 'hourly_all';
  rowLimit: number;
  startRow: number;
  fetchAll: boolean;
  maxRows: number;
}

export interface AnalyticsRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  /** Null when Google does not report a position (Discover, Google News, AI scope). */
  position: number | null;
}

export interface AnalyticsResult {
  rows: AnalyticsRow[];
  /** More rows may exist beyond what was fetched. */
  truncated: boolean;
  /** First date whose numbers can still change. */
  firstIncompleteDate?: string;
  aggregation?: string;
  requests: number;
}

const PAGE_SIZE = 25_000;
const PER_MINUTE = 1200;
const MAX_PRINTED_ROWS = 1000;
/** Search Console data normally settles within this many days. */
export const PROVISIONAL_DAYS = 3;

/** Whether a range ending on this date still includes days whose numbers can rise. */
export function reachesProvisionalDays(endDate: string, now: Date): boolean {
  return endDate >= addDays(pacificDay(now), -PROVISIONAL_DAYS);
}
const AI_TYPES = new Set(['web', 'webMultimodal', 'discover']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function invalid(message: string, action?: string): GscError {
  return new GscError('INVALID_ARGUMENT', message, action);
}

function assertDate(value: string, name: string): void {
  const ok = DATE_RE.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!ok) throw invalid(`${name} must be a real date in YYYY-MM-DD form, got "${value}".`);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Explicit dates win. Otherwise the range covers `days` days ending
 * yesterday in Pacific Time, the calendar Search Console reports in.
 */
export function resolveDateRange(
  input: { start_date?: string; end_date?: string; days?: number },
  now: Date,
): { startDate: string; endDate: string } {
  const days = input.days ?? 28;
  const endDate = input.end_date ?? addDays(pacificDay(now), -1);
  assertDate(endDate, 'end_date');
  const startDate = input.start_date ?? addDays(endDate, -(days - 1));
  assertDate(startDate, 'start_date');
  if (startDate > endDate) throw invalid(`start_date (${startDate}) must be on or before end_date (${endDate}).`);
  return { startDate, endDate };
}

function validate(q: AnalyticsQuery): void {
  if (new Set(q.dimensions).size !== q.dimensions.length) throw invalid('A dimension is listed twice. Each dimension can appear once.');

  const filterDims = q.filters.map((f) => f.dimension);
  if (q.countries?.length && filterDims.includes('country')) {
    throw invalid('country is given both in countries and in filters. Use one of them.');
  }
  if (q.devices?.length && filterDims.includes('device')) {
    throw invalid('device is given both in devices and in filters. Use one of them.');
  }
  for (const c of q.countries ?? []) {
    if (!/^[A-Za-z]{3}$/.test(c)) throw invalid(`"${c}" is not a country code. Use 3-letter ISO codes such as "esp", "usa" or "mex".`);
  }

  if (q.scope === 'generativeAi') {
    if (q.dimensions.includes('query') || q.dimensions.includes('searchAppearance') || filterDims.includes('query') || filterDims.includes('searchAppearance')) {
      throw invalid(
        'Google does not report queries or search appearance for AI Overviews and AI Mode.',
        'Group or filter by page, country, date or device instead.',
      );
    }
    if (!AI_TYPES.has(q.type)) {
      throw invalid(`The generativeAi scope only works with type web, webMultimodal or discover, not "${q.type}".`);
    }
  }

  const brand = q.filters.filter((f) => f.dimension === 'brandedClassification');
  for (const f of brand) {
    if (f.operator !== 'equals') throw invalid('brandedClassification only supports the equals operator.');
    if (f.expression !== 'BRANDED' && f.expression !== 'NON_BRANDED') {
      throw invalid('brandedClassification must be BRANDED or NON_BRANDED.');
    }
  }
  if (brand.length > 0 && filterDims.includes('query')) {
    throw invalid('brandedClassification cannot be combined with a query filter.', 'Remove one of the two filters.');
  }
}

function buildBody(q: AnalyticsQuery, rowLimit: number, startRow: number): Record<string, unknown> {
  const filterLists: Array<{ dimension: string; expressions: string[] }> = [];
  if (q.countries?.length) filterLists.push({ dimension: 'country', expressions: q.countries.map((c) => c.toUpperCase()) });
  if (q.devices?.length) filterLists.push({ dimension: 'device', expressions: [...q.devices] });

  const body: Record<string, unknown> = {
    startDate: q.startDate,
    endDate: q.endDate,
    dimensions: q.dimensions,
    type: q.type,
    dataState: q.dimensions.includes('hour') ? 'hourly_all' : q.dataState,
    rowLimit,
    startRow,
  };
  if (q.scope !== 'overall') body.scope = q.scope;
  if (q.aggregationType && q.aggregationType !== 'auto') body.aggregationType = q.aggregationType;
  if (q.filters.length > 0 || filterLists.length > 0) {
    body.dimensionFilterGroups = [
      {
        groupType: 'and',
        ...(q.filters.length > 0 ? { filters: q.filters } : {}),
        ...(filterLists.length > 0 ? { filterLists } : {}),
      },
    ];
  }
  return body;
}

interface ApiResponse {
  rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number }>;
  responseAggregationType?: string;
  metadata?: { first_incomplete_date?: string; first_incomplete_hour?: string };
}

/** Runs one Search Analytics query, paging when asked. Validates before any request. */
export async function runAnalytics(q: AnalyticsQuery, ctx: Ctx): Promise<AnalyticsResult> {
  validate(q);
  const rows: AnalyticsRow[] = [];
  const result: AnalyticsResult = { rows, truncated: false, requests: 0 };

  const target = q.fetchAll ? q.maxRows : q.rowLimit;
  let startRow = q.startRow;
  for (;;) {
    const want = Math.min(q.fetchAll ? PAGE_SIZE : q.rowLimit, target - rows.length);
    const res = await ctx.client.request<ApiResponse>({
      base: 'webmasters',
      method: 'POST',
      path: `${sitePath(q.site)}/searchAnalytics/query`,
      body: buildBody(q, want, startRow),
      limitKey: `analytics:${q.site}`,
      perMinute: PER_MINUTE,
    });
    result.requests += 1;
    const page = res?.rows ?? [];
    for (const r of page) {
      rows.push({
        keys: r.keys ?? [],
        clicks: r.clicks ?? 0,
        impressions: r.impressions ?? 0,
        ctr: r.ctr ?? 0,
        // Google sends position 0 for rows with no impressions; that is "no position", not rank 0.
        position: typeof r.position === 'number' && (r.impressions ?? 0) > 0 ? r.position : null,
      });
    }
    result.aggregation ??= res?.responseAggregationType;
    result.firstIncompleteDate ??= res?.metadata?.first_incomplete_date ?? res?.metadata?.first_incomplete_hour;

    const pageFull = page.length === want && want > 0;
    if (!q.fetchAll || !pageFull || rows.length >= target) {
      result.truncated = pageFull;
      return result;
    }
    startRow += page.length;
  }
}

const filterSchema = z.object({
  dimension: z.enum(FILTER_DIMENSIONS),
  operator: z.enum(OPERATORS).default('contains'),
  expression: z.string().min(1).max(4096),
});

/** Arguments shared by every tool that queries performance data. */
export const analyticsShape = {
  site: siteArg,
  start_date: z.string().optional().describe('First day, YYYY-MM-DD (Pacific Time). Omit to use `days`.'),
  end_date: z.string().optional().describe('Last day, YYYY-MM-DD. Defaults to yesterday.'),
  days: z.number().int().min(1).max(540).default(28).describe('Length of the range in days when start_date is not given. Search Console keeps 16 months.'),
  type: z.enum(SEARCH_TYPES).default('web').describe('Search surface. web is the main results page; discover and googleNews report no position.'),
  filters: z
    .array(filterSchema)
    .default([])
    .describe('All filters must match. Regex operators use RE2 syntax. brandedClassification takes equals BRANDED or NON_BRANDED.'),
  countries: z.array(z.string()).optional().describe('Keep only these countries (3-letter ISO codes, e.g. ["esp","mex"]).'),
  devices: z.array(z.enum(DEVICES)).optional().describe('Keep only these devices.'),
  data_state: z.enum(['final', 'all']).optional().describe('all includes the latest provisional days (default); final only settled data.'),
};

function sortRows(rows: AnalyticsRow[], by: 'clicks' | 'impressions' | 'ctr' | 'position', dir: 'asc' | 'desc'): AnalyticsRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[by];
    const y = b[by];
    if (x === null) return y === null ? 0 : 1;
    if (y === null) return -1;
    return (x - y) * sign;
  });
}

export function rowObjects(rows: AnalyticsRow[], dimensions: readonly string[]): Array<Record<string, string | number | null>> {
  return rows.map((r) => ({
    ...Object.fromEntries(dimensions.map((d, i) => [d, r.keys[i] ?? ''])),
    clicks: r.clicks,
    impressions: r.impressions,
    ctr: r.ctr,
    position: r.position,
  }));
}

export const analyticsTools: ToolDef[] = [
  defineTool({
    name: 'search_analytics',
    title: 'Search performance',
    description:
      'Clicks, impressions, CTR and average position from Search Console, grouped by any combination of query, page, country, device, date, hour and search appearance. Supports regex and brand/non-brand filters, every search type, and the generativeAi scope (AI Overviews and AI Mode; no queries or positions there). Rows come back sorted by clicks unless sort_by is set. Use dimensions: [] for a single total. Queries Google anonymises are missing from query rows, so rows can add up to less than the total.',
    tier: 'read',
    input: {
      ...analyticsShape,
      dimensions: z.array(z.enum(DIMENSIONS)).default(['query']).describe('How to group rows. Order sets the column order. Empty for one total row.'),
      scope: z.enum(['overall', 'generativeAi']).default('overall').describe('generativeAi limits data to AI Overviews and AI Mode.'),
      aggregation: z.enum(['auto', 'byPage', 'byProperty']).default('auto').describe('byProperty counts a query once per property; byPage once per URL.'),
      row_limit: z.number().int().min(1).max(25000).default(100).describe('Rows to fetch (max 25000 per request).'),
      start_row: z.number().int().min(0).default(0).describe('Offset for manual paging.'),
      fetch_all: z.boolean().default(false).describe('Page through all rows up to max_rows. Use with sort_by to rank by something other than clicks.'),
      max_rows: z.number().int().min(1).max(500000).default(50000).describe('Upper bound for fetch_all.'),
      sort_by: z.enum(['clicks', 'impressions', 'ctr', 'position']).optional().describe('Re-sort the fetched rows.'),
      sort_dir: z.enum(['asc', 'desc']).default('desc'),
      format: z.enum(['table', 'json']).default('table'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const { startDate, endDate } = resolveDateRange(args, ctx.now());
      const result = await runAnalytics(
        {
          site,
          startDate,
          endDate,
          dimensions: args.dimensions,
          type: args.type,
          scope: args.scope,
          filters: args.filters,
          countries: args.countries,
          devices: args.devices,
          aggregationType: args.aggregation,
          dataState: args.data_state ?? ctx.config.dataState,
          rowLimit: args.row_limit,
          startRow: args.start_row,
          fetchAll: args.fetch_all,
          maxRows: args.max_rows,
        },
        ctx,
      );

      const header = `${site} · ${args.type}${args.scope === 'generativeAi' ? ' · AI Overviews + AI Mode' : ''} · ${startDate} to ${endDate}`;
      if (result.rows.length === 0) {
        return ok(
          `${header}\nNo data for this selection. Possible reasons: the filters match nothing, the property had no impressions in this range, or the data type is not available for this property.`,
          { site, startDate, endDate, rows: [] },
        );
      }

      const sorted = args.sort_by ? sortRows(result.rows, args.sort_by, args.sort_dir) : result.rows;
      const printed = sorted.slice(0, MAX_PRINTED_ROWS);
      const clicks = result.rows.reduce((s, r) => s + r.clicks, 0);
      const impressions = result.rows.reduce((s, r) => s + r.impressions, 0);

      const notes: string[] = [];
      if (result.truncated) {
        notes.push(
          args.fetch_all
            ? `Stopped at max_rows (${int(args.max_rows)}); more may exist — raise max_rows or narrow the filters.`
            : `Showing the first ${int(result.rows.length)} rows; more may exist — raise row_limit, page with start_row, or set fetch_all.`,
        );
      }
      if (args.sort_by) {
        notes.push(
          `Sorted by ${args.sort_by} (${args.sort_dir}) across the ${int(result.rows.length)} fetched rows${result.truncated ? ', which Google selected by clicks; rows beyond them are not ranked' : ''}.`,
        );
      }
      if (sorted.length > printed.length) {
        notes.push(`${int(sorted.length - printed.length)} more rows not shown here; filter or group more narrowly to see them.`);
      }
      const dataState = args.data_state ?? ctx.config.dataState;
      if (result.firstIncompleteDate) {
        notes.push(`Data from ${result.firstIncompleteDate} onward is provisional and can still change.`);
      } else if (dataState !== 'final' && reachesProvisionalDays(endDate, ctx.now())) {
        // Google only names the exact date on date-grouped queries.
        notes.push(`The range includes the last ${PROVISIONAL_DAYS} days, whose numbers are provisional and usually rise. Use data_state: "final" for settled data only.`);
      }
      if (args.dimensions.includes('query') && args.scope === 'overall') {
        notes.push('Query rows exclude anonymised queries, so they can sum to less than the property total.');
      }

      const data = {
        site,
        startDate,
        endDate,
        type: args.type,
        scope: args.scope,
        rows: rowObjects(printed, args.dimensions),
        fetchedRows: result.rows.length,
        truncated: result.truncated,
        firstIncompleteDate: result.firstIncompleteDate ?? null,
      };
      if (args.format === 'json') return ok(JSON.stringify(data), data);

      const total =
        args.dimensions.length === 0 && impressions === 0
          ? 'Total: no impressions in this range.'
          : args.dimensions.length === 0
          ? `Total: ${int(clicks)} clicks, ${int(impressions)} impressions, CTR ${pct(result.rows[0]!.ctr)}${result.rows[0]!.position === null ? '' : `, average position ${result.rows[0]!.position.toFixed(1)}`}`
          : `Listed rows: ${int(clicks)} clicks, ${int(impressions)} impressions across ${int(result.rows.length)} rows`;
      const body =
        args.dimensions.length === 0
          ? ''
          : `\n\n${table(
              [...args.dimensions, 'clicks', 'impressions', 'ctr', 'position'],
              printed.map((r) => [
                ...args.dimensions.map((_, i) => r.keys[i] ?? ''),
                int(r.clicks),
                int(r.impressions),
                pct(r.ctr),
                r.position === null ? null : r.position.toFixed(1),
              ]),
            )}`;
      return ok(`${header}\n${total}${body}${notes.length ? `\n\n${notes.map((n) => `- ${n}`).join('\n')}` : ''}`, data);
    },
  }),
];
