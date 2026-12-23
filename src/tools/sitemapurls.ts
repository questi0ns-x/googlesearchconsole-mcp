import { z } from 'zod';
import { ok, table } from '../format.js';
import { assertPublicHost, httpUrl } from '../net/safefetch.js';
import { crawlSitemaps } from '../sitemap/parse.js';
import { defineTool, type ToolDef } from './types.js';

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

export const sitemapUrlsTools: ToolDef[] = [
  defineTool({
    name: 'sitemap_urls',
    title: 'Read the URLs in a sitemap',
    description:
      'Downloads a sitemap or sitemap index (following child sitemaps, gzip included) and returns the page URLs it lists, how many each file holds, and format problems: unreachable files, files that are not sitemaps, entries without a URL, relative URLs, files over 50,000 URLs, and URLs on another host. Needs no Google sign-in. Use it to see what a site asks Google to index.',
    tier: 'read',
    input: {
      sitemap: z.string().url().describe('Full URL of the sitemap or sitemap index.'),
      limit: z.number().int().min(1).max(5000).default(100).describe('How many URLs to list. The count always covers all of them.'),
      contains: z.string().optional().describe('Only list URLs containing this text, e.g. "/blog/".'),
    },
    handler: async (args, ctx) => {
      const root = httpUrl(args.sitemap);
      await assertPublicHost(ctx, root.hostname);
      const crawl = await crawlSitemaps(ctx, [root.href]);

      const matching = args.contains ? crawl.urls.filter((u) => u.includes(args.contains!)) : crawl.urls;
      const shown = matching.slice(0, args.limit);
      const foreign = crawl.urls.filter((u) => host(u) !== host(root.href)).length;
      const problems = [...crawl.errors];
      if (foreign > 0) problems.push(`${foreign.toLocaleString('en-US')} ${foreign === 1 ? 'URL is' : 'URLs are'} on a different host than the sitemap; Google ignores those unless both hosts are verified in the same account.`);
      if (crawl.truncated) problems.push('The crawl stopped at its limit (200 files, 50,000 URLs or 45 seconds), so the list is incomplete.');

      const files = crawl.sitemaps.length;
      const lines = [
        root.href,
        `${crawl.urls.length.toLocaleString('en-US')} ${crawl.urls.length === 1 ? 'URL' : 'URLs'} in ${files} sitemap ${files === 1 ? 'file' : 'files'}.${args.contains ? ` ${matching.length.toLocaleString('en-US')} match "${args.contains}".` : ''}`,
      ];
      if (files > 1) lines.push('', table(['sitemap', 'type', 'entries'], crawl.sitemaps.map((s) => [s.url, s.kind === 'unknown' ? 'unreadable' : s.kind, s.count])));
      lines.push('', problems.length ? `Problems:\n${problems.map((p) => `- ${p}`).join('\n')}` : 'No format problems found.');
      if (shown.length > 0) {
        lines.push('', `URLs${shown.length < matching.length ? ` (first ${shown.length})` : ''}:`, ...shown);
        if (matching.length > shown.length) lines.push(`…and ${(matching.length - shown.length).toLocaleString('en-US')} more (raise limit to see them).`);
      }
      return ok(lines.join('\n'), { sitemap: root.href, total: crawl.urls.length, matching: matching.length, urls: shown, sitemaps: crawl.sitemaps, problems });
    },
  }),
];
