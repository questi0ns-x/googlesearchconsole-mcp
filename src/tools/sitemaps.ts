import { z } from 'zod';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { isUnderSite, resolveSite, sitePath } from '../google/siteurl.js';
import { describeDryRun, guardedWrite } from './guard.js';
import { siteArg } from './sites.js';
import { defineTool, type ToolDef } from './types.js';

const API = 'https://www.googleapis.com/webmasters/v3';
const RESUBMIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SitemapEntry {
  path?: string;
  lastSubmitted?: string;
  lastDownloaded?: string;
  isPending?: boolean;
  isSitemapsIndex?: boolean;
  type?: string;
  warnings?: string | number;
  errors?: string | number;
  contents?: Array<{ type?: string; submitted?: string | number }>;
}

const sitemapArg = z.string().url().describe('Full URL of the sitemap, e.g. "https://example.com/sitemap.xml".');
const num = (v: string | number | undefined) => Number(v ?? 0) || 0;
const day = (v: string | undefined) => (v ? v.slice(0, 10) : null);

export function sitemapPath(site: string, sitemapUrl: string): string {
  return `${sitePath(site)}/sitemaps/${encodeURIComponent(sitemapUrl)}`;
}

function submittedUrls(s: SitemapEntry): number {
  return (s.contents ?? []).reduce((sum, c) => sum + num(c.submitted), 0);
}

function kind(s: SitemapEntry): string {
  return s.isSitemapsIndex ? 'index' : (s.type ?? 'sitemap');
}

/** Sitemaps submitted for a property (or the children of one sitemap index). */
export async function listSitemaps(site: string, ctx: Ctx, sitemapIndex?: string): Promise<SitemapEntry[]> {
  const res = await ctx.client.request<{ sitemap?: SitemapEntry[] }>({
    base: 'webmasters',
    method: 'GET',
    path: `${sitePath(site)}/sitemaps`,
    query: sitemapIndex ? { sitemapIndex } : undefined,
  });
  return res?.sitemap ?? [];
}

function getSitemap(site: string, sitemapUrl: string, ctx: Ctx): Promise<SitemapEntry> {
  return ctx.client.request<SitemapEntry>({ base: 'webmasters', method: 'GET', path: sitemapPath(site, sitemapUrl) });
}

function describeOne(s: SitemapEntry): string {
  const lines = [
    `Sitemap: ${s.path}`,
    `Type: ${kind(s)}`,
    `Last submitted: ${s.lastSubmitted ?? '–'}`,
    `Last downloaded by Google: ${s.lastDownloaded ?? 'not yet'}`,
    `Pending processing: ${s.isPending ? 'yes' : 'no'}`,
    `Errors: ${num(s.errors)} · Warnings: ${num(s.warnings)}`,
  ];
  for (const c of s.contents ?? []) lines.push(`Submitted URLs — ${c.type ?? 'unknown'}: ${num(c.submitted)}`);
  if (num(s.errors) > 0) lines.push('Google found errors in this sitemap. Open it in Search Console > Sitemaps for the exact lines.');
  return lines.join('\n');
}

function assertUnderSite(sitemapUrl: string, site: string): void {
  if (!isUnderSite(sitemapUrl, site)) {
    throw new GscError(
      'INVALID_ARGUMENT',
      `${sitemapUrl} is not under the property ${site}.`,
      'A sitemap must be hosted on the property it is submitted to.',
    );
  }
}

const submitKey = (site: string, sitemapUrl: string) => `submit:${site}|${sitemapUrl}`;

export const sitemapsTools: ToolDef[] = [
  defineTool({
    name: 'list_sitemaps',
    title: 'List sitemaps',
    description:
      'Sitemaps submitted for a property, with when Google last downloaded each one, whether it is still pending, error and warning counts, and how many URLs it submits. Pass sitemap_index to list the sitemaps inside one index file.',
    tier: 'read',
    input: {
      site: siteArg,
      sitemap_index: z.string().url().optional().describe('URL of a sitemap index, to list only its child sitemaps.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const sitemaps = await listSitemaps(site, ctx, args.sitemap_index);
      if (sitemaps.length === 0) {
        return ok(`No sitemaps are submitted for ${site}. Submit one with submit_sitemap (needs write access) or in Search Console > Sitemaps.`, { site, sitemaps: [] });
      }
      const withErrors = sitemaps.filter((s) => num(s.errors) > 0).length;
      const total = sitemaps.reduce((sum, s) => sum + submittedUrls(s), 0);
      const lines = [
        `${site}: ${sitemaps.length} ${sitemaps.length === 1 ? 'sitemap' : 'sitemaps'}, ${total.toLocaleString('en-US')} submitted URLs`,
        '',
        table(
          ['sitemap', 'type', 'submitted', 'downloaded', 'pending', 'errors', 'warnings', 'urls'],
          sitemaps.map((s) => [s.path ?? '', kind(s), day(s.lastSubmitted), day(s.lastDownloaded), s.isPending ? 'yes' : 'no', num(s.errors), num(s.warnings), submittedUrls(s)]),
        ),
      ];
      if (withErrors > 0) lines.push('', `${withErrors} ${withErrors === 1 ? 'sitemap has' : 'sitemaps have'} errors; use get_sitemap for details.`);
      return ok(lines.join('\n'), {
        site,
        sitemaps: sitemaps.map((s) => ({
          path: s.path,
          type: kind(s),
          lastSubmitted: s.lastSubmitted ?? null,
          lastDownloaded: s.lastDownloaded ?? null,
          pending: s.isPending === true,
          errors: num(s.errors),
          warnings: num(s.warnings),
          submittedUrls: submittedUrls(s),
        })),
      });
    },
  }),
  defineTool({
    name: 'get_sitemap',
    title: 'Sitemap details',
    description: 'Status of one submitted sitemap: submission and download times, pending state, errors, warnings and submitted URL counts by content type.',
    tier: 'read',
    input: { site: siteArg, sitemap_url: sitemapArg },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const s = await getSitemap(site, args.sitemap_url, ctx);
      return ok(describeOne(s), { site, ...s });
    },
  }),
  defineTool({
    name: 'submit_sitemap',
    title: 'Submit a sitemap',
    description:
      'Submits or re-submits a sitemap so Google fetches it again. Safe to repeat, but a repeat within 24 hours is skipped unless force is true, because it does not speed anything up. Supports dry_run.',
    tier: 'write',
    input: {
      site: siteArg,
      sitemap_url: sitemapArg,
      force: z.boolean().default(false).describe('Submit even if this sitemap was submitted in the last 24 hours.'),
      dry_run: z.boolean().default(false).describe('Show the request without sending it.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      assertUnderSite(args.sitemap_url, site);
      const key = submitKey(site, args.sitemap_url);
      const last = Number(ctx.store.kvGet(key) ?? 0);
      const now = ctx.now().getTime();
      if (!args.force && !args.dry_run && last > 0 && now - last < RESUBMIT_WINDOW_MS) {
        return ok(
          `Skipped: ${args.sitemap_url} was already submitted ${new Date(last).toISOString()} (less than 24 hours ago). Google re-reads submitted sitemaps on its own; pass force: true to submit anyway.`,
          { site, sitemap: args.sitemap_url, submitted: false, skipped: true },
        );
      }
      const path = sitemapPath(site, args.sitemap_url);
      const out = await guardedWrite(ctx, {
        tool: 'submit_sitemap',
        tier: 'write',
        site,
        target: args.sitemap_url,
        dryRun: args.dry_run,
        summary: `Submit the sitemap ${args.sitemap_url} for ${site}.`,
        request: { method: 'PUT', url: `${API}/${path}` },
        run: () => ctx.client.request<void>({ base: 'webmasters', method: 'PUT', path }),
      });
      if (out.dryRun) return ok(describeDryRun(out.request));
      ctx.store.kvSet(key, String(now));
      let status = '';
      try {
        status = `\n\n${describeOne(await getSitemap(site, args.sitemap_url, ctx))}`;
      } catch {
        // The submit succeeded; the status read is a courtesy.
      }
      return ok(`Submitted ${args.sitemap_url} for ${site}. Google will fetch it shortly; processing can take from minutes to days.${status}`, {
        site,
        sitemap: args.sitemap_url,
        submitted: true,
      });
    },
  }),
  defineTool({
    name: 'delete_sitemap',
    title: 'Delete a sitemap',
    description:
      'Removes a sitemap submission from a property. Google stops using it for discovery; pages already indexed stay indexed. Requires confirm set to the exact sitemap URL; use dry_run to preview. Only call this when the person explicitly asked to remove the sitemap.',
    tier: 'destructive',
    input: {
      site: siteArg,
      sitemap_url: sitemapArg,
      confirm: z.string().optional().describe('Must equal the exact sitemap URL being deleted.'),
      dry_run: z.boolean().default(false).describe('Show the request without sending it.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const path = sitemapPath(site, args.sitemap_url);
      const out = await guardedWrite(ctx, {
        tool: 'delete_sitemap',
        tier: 'destructive',
        site,
        target: args.sitemap_url,
        dryRun: args.dry_run,
        confirm: args.confirm,
        requireConfirm: args.sitemap_url,
        summary: `Remove the sitemap ${args.sitemap_url} from ${site}.`,
        request: { method: 'DELETE', url: `${API}/${path}` },
        run: () => ctx.client.request<void>({ base: 'webmasters', method: 'DELETE', path }),
      });
      if (out.dryRun) return ok(describeDryRun(out.request));
      ctx.store.kvSet(submitKey(site, args.sitemap_url), '0');
      return ok(`Deleted the sitemap ${args.sitemap_url} from ${site}.`, { site, sitemap: args.sitemap_url, deleted: true });
    },
  }),
];
