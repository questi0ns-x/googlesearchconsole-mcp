import { z } from 'zod';
import { ok, table } from '../format.js';
import { resolveSite } from '../google/siteurl.js';
import { buildReport, describeRun, runWatch, startWatch, stopWatch, urlsForReason } from '../watch/watch.js';
import { siteArg } from './sites.js';
import { defineTool, type ToolDef } from './types.js';

const n = (x: number) => x.toLocaleString('en-US');
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '–');

export const watchTools: ToolDef[] = [
  defineTool({
    name: 'index_watch_start',
    title: 'Start watching a property\'s indexing',
    description:
      'Sets up index monitoring for a property: reads its sitemaps and saves the URLs they list as the watch list. Search Console has no API for the Page indexing report, so this server rebuilds it by inspecting those URLs over time. Call it again to refresh the list after the sitemaps change. Stores data on this machine only; nothing changes in Google.',
    tier: 'read',
    localWrite: true,
    input: {
      site: siteArg,
      sitemaps: z.array(z.string().url()).optional().describe('Sitemap URLs to read. Default: the sitemaps submitted for the property.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const r = await startWatch(ctx, site, args.sitemaps);
      const lines = [`${site} — index watch`, `Watching ${n(r.total)} ${r.total === 1 ? 'URL' : 'URLs'} from ${r.sitemaps.join(', ')}.`];
      if (r.added !== r.total || r.removed > 0) lines.push(`Since the last time: ${n(r.added)} added, ${n(r.removed)} removed.`);
      if (r.kept > 0) lines.push(`${n(r.kept)} ${r.kept === 1 ? 'URL that is' : 'URLs that are'} no longer in the sitemaps as read were kept with their results, because not every sitemap could be read completely.`);
      if (r.outside > 0) lines.push(`${n(r.outside)} ${r.outside === 1 ? 'URL in the sitemaps is' : 'URLs in the sitemaps are'} outside this property and cannot be inspected under it.`);
      if (r.truncated) lines.push('The sitemap crawl stopped at its limit (200 files, 50,000 URLs or 45 seconds); the watch list is incomplete.');
      if (r.problems.length > 0) lines.push('Sitemap problems:', ...r.problems.slice(0, 10).map((p) => `- ${p}`));
      const days = Math.ceil(r.total / 2000);
      lines.push(
        `Google allows 2,000 inspections a day per property, so a full pass takes ${days === 1 ? 'one day' : `about ${days} days`}.`,
        'Next step: call index_watch_run to inspect the first batch. To keep it current without a chat open, schedule `gsc-mcp watch --site ' + site + '` daily.',
      );
      return ok(lines.join('\n'), { site, ...r });
    },
  }),
  defineTool({
    name: 'index_watch_run',
    title: 'Inspect the next batch of watched URLs',
    description:
      'Inspects watched URLs that were never inspected, then the ones inspected longest ago, and saves each result. Reports pages that entered or left Google\'s index compared with their previous inspection. Bounded by `budget`, by the 2000 daily inspections per property and by `max_seconds`; call it again to continue. Requires index_watch_start.',
    tier: 'read',
    localWrite: true,
    input: {
      site: siteArg,
      budget: z.number().int().min(1).max(2000).default(100).describe('Most URLs to inspect in this call.'),
      max_seconds: z.number().int().min(5).max(600).default(45).describe('Stop starting new inspections after this long so the call returns in time.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const r = await runWatch(ctx, site, { budget: args.budget, maxSeconds: args.max_seconds });
      return ok(describeRun(site, r), { site, ...r });
    },
  }),
  defineTool({
    name: 'index_watch_stop',
    title: 'Stop watching a property',
    description: 'Stops index monitoring for a property. Collected results are kept, so index_report still works, unless purge is true, which deletes them from this machine. Nothing changes in Google.',
    tier: 'read',
    localWrite: true,
    input: {
      site: siteArg,
      purge: z.boolean().default(false).describe('Also delete the saved inspection results and history for this property.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const r = stopWatch(ctx, site, args.purge);
      const text = args.purge
        ? `Index watch stopped for ${site} and its saved results (${n(r.urls)} URLs) were deleted from this machine.`
        : r.wasWatching
          ? `Index watch stopped for ${site}. The saved results for ${n(r.urls)} URLs are kept; index_report still works. Use purge: true to delete them.`
          : `${site} was not being watched.${r.urls > 0 ? ` Saved results for ${n(r.urls)} URLs remain; use purge: true to delete them.` : ''}`;
      return ok(text, { site, ...r, purged: args.purge });
    },
  }),
  defineTool({
    name: 'index_report',
    title: 'Page indexing report',
    description:
      'The Page indexing report rebuilt from saved inspections: how many watched URLs are indexed and not indexed, each reason for not being indexed with its count, likely cause and example URLs, pages where Google chose a different canonical than the declared one, and pages that entered or left the index recently. Covers the URLs in the sitemaps, not pages Google found elsewhere. Pass `reason` to list every URL behind one reason. Reads local data only and uses no quota.',
    tier: 'read',
    input: {
      site: siteArg,
      examples: z.number().int().min(1).max(20).default(3).describe('Example URLs per reason.'),
      since_days: z.number().int().min(1).max(365).default(7).describe('How far back to list pages that entered or left the index.'),
      reason: z.string().optional().describe('List the not-indexed URLs whose reason contains this text, e.g. "crawled" or "noindex".'),
      limit: z.number().int().min(1).max(1000).default(50).describe('How many URLs to list with `reason`.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const r = buildReport(ctx, site, { examples: args.examples, sinceDays: args.since_days });
      if (r.watched === 0) {
        return ok(`${site} has no index watch data. Next step: call index_watch_start for this property, then index_watch_run.`, { site, watched: 0 });
      }
      if (r.inspected === 0) {
        return ok(`${site}: ${n(r.watched)} URLs are on the watch list but none has been inspected yet. Next step: call index_watch_run.`, { site, ...r });
      }
      if (args.reason) {
        const urls = urlsForReason(ctx, site, args.reason, args.limit);
        const text = urls.length
          ? `${site} — not indexed, reason containing "${args.reason}" (${urls.length}${urls.length === args.limit ? ', limit reached' : ''}):\n\n${table(['url', 'reason', 'inspected'], urls.map((u) => [u.url, u.coverage, day(u.inspectedAt)]))}`
          : `${site}: no not-indexed URL has a reason containing "${args.reason}". Reasons on record: ${r.reasons.map((x) => x.coverage).join('; ') || 'none'}.`;
        return ok(text, { site, reason: args.reason, urls });
      }

      const judged = r.indexed + r.notIndexed;
      const share = judged > 0 ? ` (${((r.indexed / judged) * 100).toFixed(1)}% of inspected)` : '';
      const lines = [
        `${site} — page indexing report`,
        `${n(r.watched)} URLs watched · ${n(r.inspected)} inspected · ${n(r.neverInspected)} never inspected`,
        `Inspections date from ${day(r.oldestInspection)} to ${day(r.newestInspection)}.`,
        '',
        `Indexed: ${n(r.indexed)}${share}`,
        `Not indexed: ${n(r.notIndexed)}`,
      ];
      if (r.reasons.length > 0) {
        lines.push('', 'Why pages are not indexed:', '', table(['reason', 'URLs', 'likely cause', 'examples'], r.reasons.map((x) => [x.coverage, x.count, x.cause, x.examples.join(' , ')])));
      }
      if (r.canonicalMismatches.length > 0) {
        lines.push(
          '',
          `Google chose a different canonical than the page declares (${r.canonicalMismatches.length}):`,
          '',
          table(['url', 'declared', 'chosen by Google'], r.canonicalMismatches.slice(0, 20).map((m) => [m.url, m.declared, m.chosen])),
        );
        if (r.canonicalMismatches.length > 20) lines.push(`…and ${r.canonicalMismatches.length - 20} more`);
      }
      lines.push('', `Changes in the last ${args.since_days} days (between two inspections of the same page):`);
      if (r.left.length === 0 && r.entered.length === 0) lines.push('None recorded.');
      if (r.left.length > 0) lines.push(`Left the index (${r.left.length}):`, ...r.left.slice(0, 20).map((x) => `  - ${x.url} — ${x.coverage ?? 'no reason given'} (seen ${day(x.at)})`));
      if (r.entered.length > 0) lines.push(`Entered the index (${r.entered.length}):`, ...r.entered.slice(0, 20).map((x) => `  - ${x.url} (seen ${day(x.at)})`));

      const notes: string[] = [];
      if (r.neverInspected > 0) notes.push(`This is a partial picture: ${n(r.neverInspected)} of ${n(r.watched)} URLs have not been inspected yet. Run index_watch_run to continue.`);
      if (r.failedLast > 0) notes.push(`${n(r.failedLast)} ${r.failedLast === 1 ? 'URL' : 'URLs'} could not be inspected on ${r.failedLast === 1 ? 'its' : 'their'} last attempt; the status shown for ${r.failedLast === 1 ? 'it is' : 'them is'} the last one known.`);
      if (!r.watching) notes.push('Watching is stopped for this property, so these results are no longer updated.');
      notes.push('Only URLs listed in the sitemaps are covered. Each status is as of that page\'s own inspection date, not today.');
      lines.push('', ...notes.map((x) => `- ${x}`));
      return ok(lines.join('\n'), { site, ...r });
    },
  }),
];
