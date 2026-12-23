import { isIP } from 'node:net';
import { z } from 'zod';
import { extractHead } from '../checks/html.js';
import { matchRobots, parseRobots } from '../checks/robots.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { assertPublicHost, httpUrl, isInternalName, isPrivateAddress, safeFetch, USER_AGENT, type SafeResponse } from '../net/safefetch.js';
import { defineTool, type ToolDef } from './types.js';

const DAY_MS = 86_400_000;
const ROBOTS_MAX_BYTES = 500 * 1024;

/** Accepts "example.com", "example.com/path" or a full URL and returns the host name. */
function hostOf(input: string): string {
  const text = input.trim();
  try {
    return new URL(text.includes('://') ? text : `https://${text}`).hostname.toLowerCase();
  } catch {
    throw new GscError('INVALID_ARGUMENT', `"${input}" is not a valid host name.`, 'Pass a host such as "example.com".');
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- check_dns

const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'CAA'] as const;

function dnsValue(type: string, record: unknown): string {
  if (type === 'MX') {
    const mx = record as { exchange: string; priority: number };
    return `${mx.priority} ${mx.exchange}`;
  }
  if (type === 'TXT') {
    const text = (Array.isArray(record) ? record.join('') : String(record)).trim();
    return text.length > 140 ? `${text.slice(0, 140)}…` : text;
  }
  if (type === 'CAA') {
    const { critical, type: _recordType, ...rest } = record as Record<string, unknown>;
    return Object.entries(rest)
      .map(([k, v]) => `${Number(critical ?? 0)} ${k} "${String(v)}"`)
      .join(' ');
  }
  return String(record);
}

// ---------------------------------------------------------- check_redirects

const TEMPORARY = new Set([302, 303, 307]);

function variantsOf(url: URL): string[] {
  const host = url.hostname;
  const labels = host.split('.');
  const bare = host.replace(/^www\./, '');
  const hosts = host.startsWith('www.') || labels.length === 2 ? [bare, `www.${bare}`] : [host];
  return ['http', 'https'].flatMap((scheme) => hosts.map((h) => `${scheme}://${h}/`));
}

// --------------------------------------------------------------- check_tls

function covers(names: string[], host: string): boolean {
  return names.some((n) => {
    const name = n.toLowerCase().replace(/^ip address:/, '');
    if (name === host) return true;
    return name.startsWith('*.') && host.split('.').slice(1).join('.') === name.slice(2) && host.split('.').length === name.split('.').length;
  });
}

// -------------------------------------------------------------- check_page

const DIRECTIVES = /^(all|none|noindex|nofollow|noarchive|nosnippet|notranslate|noimageindex|indexifembedded|max-snippet|max-image-preview|max-video-preview|unavailable_after)$/i;
const blocksIndexing = (content: string) => /(^|[\s,])(noindex|none)([\s,]|$)/i.test(content);

/** Whether an X-Robots-Tag value tells Google not to index. A value may be addressed to one crawler. */
function headerNoindex(value: string): boolean {
  return value.split(/,(?=\s*[a-z0-9_-]+\s*:)/i).some((part) => {
    const m = part.match(/^\s*([a-z0-9_-]+)\s*:(.*)$/i);
    if (m && !DIRECTIVES.test(m[1]!)) return /^googlebot$/i.test(m[1]!) && blocksIndexing(m[2]!);
    return blocksIndexing(part);
  });
}

const sameUrl = (a: string, b: string) => a.split('#')[0] === b.split('#')[0];

// -------------------------------------------------------------- page_speed

const PSI = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
const PSI_TIMEOUT_MS = 120_000;
const RATING: Record<string, string> = { FAST: 'good', AVERAGE: 'needs improvement', SLOW: 'poor' };
const FIELD: Array<{ key: string; label: string; show: (p: number) => string; core: boolean }> = [
  { key: 'LARGEST_CONTENTFUL_PAINT_MS', label: 'LCP', show: (p) => `${(p / 1000).toFixed(1)} s`, core: true },
  { key: 'INTERACTION_TO_NEXT_PAINT', label: 'INP', show: (p) => `${p} ms`, core: true },
  { key: 'CUMULATIVE_LAYOUT_SHIFT_SCORE', label: 'CLS', show: (p) => (p / 100).toFixed(2), core: true },
  { key: 'FIRST_CONTENTFUL_PAINT_MS', label: 'FCP', show: (p) => `${(p / 1000).toFixed(1)} s`, core: false },
  { key: 'EXPERIMENTAL_TIME_TO_FIRST_BYTE', label: 'TTFB', show: (p) => `${p} ms`, core: false },
];

interface FieldData {
  /** Google put the whole origin's figures here because the page alone has too little traffic. */
  origin_fallback?: boolean;
  metrics?: Record<string, { percentile?: number; category?: string }>;
}
interface Psi {
  loadingExperience?: FieldData;
  originLoadingExperience?: FieldData;
  lighthouseResult?: {
    categories?: { performance?: { score?: number | null } };
    audits?: Record<string, { title?: string; score?: number | null; displayValue?: string; details?: { overallSavingsMs?: number }; metricSavings?: Record<string, number> }>;
  };
  error?: { message?: string };
}

const hasMetrics = (f: FieldData | undefined) => Boolean(f?.metrics && Object.keys(f.metrics).length > 0);

export const checkTools: ToolDef[] = [
  defineTool({
    name: 'check_dns',
    title: 'DNS records of a host',
    description:
      'Looks up the DNS records of a host: A, AAAA, CNAME, MX, NS, TXT and CAA. Says whether the host resolves and whether a google-site-verification TXT record is present (what Search Console needs to verify a domain property by DNS). Needs no Google sign-in.',
    tier: 'read',
    input: { host: z.string().min(1).describe('Host name such as "example.com". A full URL is accepted; only its host is used.') },
    handler: async (args, ctx) => {
      const host = hostOf(args.host);
      if (isIP(host.replace(/^\[|\]$/g, ''))) throw new GscError('INVALID_ARGUMENT', `${host} is an address, not a host name, so it has no DNS records to list.`, 'Pass a host such as "example.com".');
      const guard = !ctx.config.allowPrivateHosts;
      if (guard && isInternalName(host)) {
        throw new GscError('INVALID_ARGUMENT', `${host} is an internal name, and this server does not look up private or internal hosts.`, 'Use a public host name. The operator can allow internal hosts with GSC_ALLOW_PRIVATE_HOSTS=1.');
      }
      const failed = new Set<string>();
      let withheld = 0;
      const records: Record<string, string[]> = {};
      const failures: string[] = [];
      await Promise.all(
        DNS_TYPES.map(async (type) => {
          try {
            const values = (await ctx.net.resolve(host, type)).map((r) => dnsValue(type, r));
            const shown = guard && (type === 'A' || type === 'AAAA') ? values.filter((v) => !isPrivateAddress(v)) : values;
            withheld += values.length - shown.length;
            records[type] = shown;
          } catch (err) {
            records[type] = [];
            failed.add(type);
            failures.push(`${type}: lookup failed (${(err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))})`);
          }
        }),
      );
      const lines = [`DNS for ${host}`];
      for (const type of DNS_TYPES) {
        const values = records[type] ?? [];
        if (type === 'MX') values.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
        if (values.length === 0) continue;
        if (type === 'TXT') for (const v of values) lines.push(`TXT: ${v}`);
        else lines.push(`${type}: ${values.join(', ')}`);
      }
      const found = (records.A?.length ?? 0) + (records.AAAA?.length ?? 0) + (records.CNAME?.length ?? 0) + withheld > 0;
      // A lookup that failed says nothing about whether the record exists.
      const resolves = found ? true : failed.has('A') || failed.has('AAAA') || failed.has('CNAME') ? null : false;
      const verified = (records.TXT ?? []).some((t) => t.startsWith('google-site-verification=')) ? true : failed.has('TXT') ? null : false;
      lines.push('');
      if (withheld > 0) lines.push(`${withheld} A or AAAA ${withheld === 1 ? 'record points' : 'records point'} to a private address, which visitors and Googlebot cannot reach. The value is not shown.`);
      if (resolves === null) lines.push(`Whether ${host} resolves could not be determined, because a lookup failed (see below). Try again.`);
      if (resolves === false) lines.push(`${host} has no A or AAAA record (and no CNAME): browsers and Googlebot cannot reach it.`);
      lines.push(`Google site verification record: ${verified === null ? 'could not be determined (the TXT lookup failed)' : verified ? 'present' : 'not found (only needed when a domain property is verified by DNS)'}`);
      if (failures.length > 0) lines.push(...failures.map((f) => `- ${f}`));
      return ok(lines.join('\n'), { host, records, resolves, googleSiteVerification: verified });
    },
  }),

  defineTool({
    name: 'check_redirects',
    title: 'Follow a URL\'s redirects',
    description:
      'Follows a URL hop by hop and shows every status and destination, flagging redirect chains, temporary redirects (302/307) used for permanent moves, loops and a final status other than 200. By default also checks that the http, https, www and non-www versions of the home page all end at the same URL. Needs no Google sign-in.',
    tier: 'read',
    input: {
      url: z.string().url().describe('URL to follow.'),
      variants: z.boolean().default(true).describe('Also test the http/https and www/non-www versions of the home page.'),
    },
    handler: async (args, ctx) => {
      const start = httpUrl(args.url);
      const main = await safeFetch(ctx, start.href, { maxBytes: 2048 });
      const hops = main.chain.length - 1;
      const lines = [start.href, ...main.chain.map((h, i) => `${i + 1}. ${h.url} → ${h.status}`), ''];
      const findings: string[] = [];
      if (hops === 0) lines.push(`No redirect: the URL answers ${main.status} directly.`);
      else lines.push(`Ends at ${main.url} with status ${main.status} after ${plural(hops, 'redirect', 'redirects')}.`);
      if (hops >= 2) findings.push(`A chain of ${hops} redirects: point the first URL straight at the final one; each extra hop slows crawling and loading.`);
      const temporary = main.chain.slice(0, -1).filter((h) => TEMPORARY.has(h.status));
      for (const h of temporary) findings.push(`${h.url} answers ${h.status}, a temporary redirect. For a permanent move use 301 or 308, so Google transfers the page's signals.`);
      if (main.status !== 200) findings.push(`The final URL answers ${main.status}, not 200.`);
      if (main.url.startsWith('http://')) findings.push('The final URL is plain http, not https.');

      let variantRows: Array<{ variant: string; final: string | null; redirects: number | null; status: number | null; error?: string }> = [];
      if (args.variants && start.port !== '') {
        lines.push('', 'The www and http/https variants were not tested, because the URL uses a non-standard port.');
      } else if (args.variants) {
        const list = variantsOf(start);
        variantRows = await Promise.all(
          list.map(async (variant) => {
            try {
              const res = await safeFetch(ctx, variant, { maxBytes: 2048 });
              return { variant, final: res.url, redirects: res.chain.length - 1, status: res.status };
            } catch (err) {
              return { variant, final: null, redirects: null, status: null, error: err instanceof Error ? err.message : String(err) };
            }
          }),
        );
        lines.push('', 'Home page variants:', '', table(['variant', 'ends at', 'redirects', 'status'], variantRows.map((v) => [v.variant, v.final ?? `failed: ${v.error}`, v.redirects, v.status])));
        const finals = new Set(variantRows.map((v) => v.final));
        const count = ['zero', 'one', 'both', 'three', 'four'][list.length] ?? String(list.length);
        if (finals.size === 1 && variantRows.every((v) => v.status === 200)) {
          lines.push(`${count === 'both' ? 'Both' : `All ${count}`} variants end at ${variantRows[0]!.final}.`);
        } else {
          findings.push('The home page variants do not all end at the same URL with status 200. Each should redirect to one preferred version, or Google may treat them as separate sites.');
        }
      }
      lines.push('', findings.length ? `Findings:\n${findings.map((f) => `- ${f}`).join('\n')}` : 'No redirect problems found.');
      return ok(lines.join('\n'), { url: start.href, chain: main.chain, finalUrl: main.url, finalStatus: main.status, variants: variantRows, findings });
    },
  }),

  defineTool({
    name: 'check_robots',
    title: 'Test robots.txt',
    description:
      'Fetches a site\'s robots.txt and tests whether a crawler may fetch given paths, using Google\'s matching rules (most specific user-agent group, longest rule wins, * and $ wildcards). Shows the rule that decides each path, the sitemaps the file lists, and what Google does when the file is missing or returns an error. robots.txt controls crawling, not indexing. Needs no Google sign-in.',
    tier: 'read',
    input: {
      url: z.string().url().describe('Any URL of the site. Its own path is tested too.'),
      user_agent: z.string().default('Googlebot').describe('Crawler to test, e.g. "Googlebot", "Googlebot-Image", "Bingbot", "GPTBot".'),
      paths: z.array(z.string()).max(50).default([]).describe('More paths or URLs to test, e.g. ["/blog/", "/search?q=x"].'),
    },
    handler: async (args, ctx) => {
      const page = httpUrl(args.url);
      const robotsUrl = `${page.origin}/robots.txt`;
      const res = await safeFetch(ctx, robotsUrl, { maxBytes: ROBOTS_MAX_BYTES + 1 });
      const lines = [`${robotsUrl} → ${res.status}${res.url !== robotsUrl ? ` (after redirect to ${res.url})` : ''}`];
      if (res.status >= 500 || res.status === 429) {
        lines.push(`Google stops crawling the whole site while robots.txt answers ${res.status}: it treats a server error here as "do not crawl anything". For up to 30 days it may use its last good copy. Fix this first.`);
        return ok(lines.join('\n'), { url: robotsUrl, status: res.status, crawlable: false });
      }
      if (res.status >= 400) {
        lines.push(`Google treats ${res.status} as "no robots.txt": there are no restrictions and every URL may be crawled.`);
        return ok(lines.join('\n'), { url: robotsUrl, status: res.status, crawlable: true });
      }
      const notes: string[] = [];
      const looksHtml = (res.headers['content-type'] ?? '').includes('html') || /^\s*<(!doctype|html)/i.test(res.body);
      if (looksHtml) notes.push('The server sends an HTML page at /robots.txt. Google ignores lines it cannot read as rules, so in practice nothing is restricted — and nothing you meant to block is blocked.');
      if (res.truncated) notes.push('The file is larger than 500 KiB; Google ignores everything after that size.');

      const robots = parseRobots(res.body);
      const rules = robots.groups.reduce((n, g) => n + g.rules.length, 0);
      lines.push(`${plural(robots.groups.length, 'user-agent group', 'user-agent groups')}, ${plural(rules, 'rule', 'rules')}.`);
      const whole = matchRobots(robots, args.user_agent, '/');
      if (!whole.allowed && whole.rule === 'Disallow: /') notes.push(`The file blocks the whole site for ${args.user_agent} (group "${whole.group}", rule "Disallow: /").`);

      const toPath = (p: string) => {
        if (p.startsWith('/')) return p;
        try {
          const u = new URL(p);
          return u.pathname + u.search;
        } catch {
          return `/${p}`;
        }
      };
      const paths = [...new Set([page.pathname + page.search, ...args.paths.map(toPath)])];
      const results = paths.map((path) => ({ path, ...matchRobots(robots, args.user_agent, path) }));
      lines.push('', `As ${args.user_agent}${results[0]?.group ? ` (group "${results[0].group}")` : ' (no group applies, so nothing is restricted)'}:`, '', table(['path', 'result', 'deciding rule'], results.map((r) => [r.path, r.allowed ? 'allowed' : 'blocked', r.rule])));
      lines.push('', robots.sitemaps.length ? `Sitemaps listed: ${robots.sitemaps.join(', ')}` : 'No Sitemap line in the file.');
      notes.push('robots.txt controls crawling, not indexing: a blocked URL can still be indexed from links, and Google cannot see a noindex tag on a page it may not fetch.');
      lines.push('', ...notes.map((x) => `- ${x}`));
      return ok(lines.join('\n'), { url: robotsUrl, status: res.status, userAgent: args.user_agent, results, sitemaps: robots.sitemaps, groups: robots.groups.length });
    },
  }),

  defineTool({
    name: 'check_tls',
    title: 'Check a site\'s HTTPS certificate',
    description:
      'Connects to a host over TLS and reports whether the certificate is trusted, who issued it, which names it covers, when it expires and the protocol version. Warns when it expires within three weeks, is not trusted, or does not cover the host. Needs no Google sign-in.',
    tier: 'read',
    input: {
      host: z.string().min(1).describe('Host name such as "example.com". A full URL is accepted.'),
      port: z.number().int().min(1).max(65535).default(443),
    },
    handler: async (args, ctx) => {
      const host = hostOf(args.host);
      const addresses = await assertPublicHost(ctx, host);
      let info;
      try {
        info = await ctx.net.tls(host, args.port, addresses?.[0]);
      } catch (err) {
        return ok(`Could not connect to ${host}:${args.port} with TLS: ${err instanceof Error ? err.message : String(err)}. The site may not serve HTTPS on that port.`, { host, port: args.port, connected: false });
      }
      const now = ctx.now().getTime();
      const msLeft = info.validTo ? Date.parse(info.validTo) - now : null;
      const expired = msLeft !== null && msLeft < 0;
      // Whole days, counted towards zero on both sides of the expiry date.
      const daysLeft = msLeft === null ? null : Math.trunc(msLeft / DAY_MS);
      const span = msLeft === null ? '' : Math.abs(msLeft) >= DAY_MS ? plural(Math.abs(daysLeft!), 'day', 'days') : plural(Math.floor(Math.abs(msLeft) / 3_600_000), 'hour', 'hours');
      const covered = covers(info.altNames.length > 0 ? info.altNames : info.subject ? [info.subject] : [], host.replace(/^\[|\]$/g, ''));
      const problems: string[] = [];
      if (!info.authorized) problems.push(`The certificate is not trusted: ${info.authorizationError}. Browsers show a warning and Googlebot may not fetch the site over https.`);
      if (!covered) problems.push(`The certificate does not cover ${host} (it covers: ${info.altNames.join(', ') || info.subject || 'no names'}).`);
      if (expired) problems.push(`The certificate expired ${span} ago (${info.validTo!.slice(0, 10)}).`);
      else if (daysLeft !== null && daysLeft < 21) problems.push(`The certificate expires in ${span} (${info.validTo!.slice(0, 10)}): renew it now.`);
      if (info.protocol === 'TLSv1' || info.protocol === 'TLSv1.1') problems.push(`The connection used ${info.protocol}, which browsers no longer accept.`);

      const lines = [
        `TLS for ${host}:${args.port}`,
        problems.length === 0 ? 'The certificate is valid and trusted.' : 'The certificate has problems.',
        `Issued to: ${info.subject ?? '–'} · Issued by: ${info.issuer ?? '–'}`,
        `Covers: ${info.altNames.join(', ') || '–'}`,
        `Valid from ${info.validFrom?.slice(0, 10) ?? '–'} to ${info.validTo?.slice(0, 10) ?? '–'}${daysLeft !== null && !expired ? ` (${span} left)` : ''}`,
        `Protocol: ${info.protocol ?? '–'}`,
        ...(problems.length ? ['', ...problems.map((p) => `- ${p}`)] : []),
      ];
      return ok(lines.join('\n'), { host, port: args.port, connected: true, ...info, daysLeft, expired, coversHost: covered, problems });
    },
  }),

  defineTool({
    name: 'check_page',
    title: 'Check a page\'s indexing signals',
    description:
      'Fetches a URL and reports what decides whether Google can index it: HTTP status and redirects, X-Robots-Tag header, robots meta tags, canonical (and whether it points to itself), title and description with lengths, H1, language, hreflang alternates and structured data types. Ends with "Indexable: yes/no" and the reasons. Reads the raw HTML the server sends, so tags added by JavaScript are not seen; this is a live check, unlike inspect_url, which shows what Google has stored. Needs no Google sign-in.',
    tier: 'read',
    input: {
      url: z.string().url().describe('Page to check.'),
      user_agent: z.string().optional().describe('Send this User-Agent instead of the default, e.g. a Googlebot string to see what the server sends crawlers.'),
    },
    handler: async (args, ctx) => {
      const start = httpUrl(args.url);
      const res: SafeResponse = await safeFetch(ctx, start.href, { maxBytes: 2 * 1024 * 1024, headers: { 'user-agent': args.user_agent ?? USER_AGENT, accept: 'text/html,application/xhtml+xml' } });
      const redirected = res.chain.length > 1;
      const sentType = res.headers['content-type'];
      const contentType = sentType ?? 'not sent';
      const isHtml = sentType ? /html/i.test(sentType) : /^\s*(<!--|<!doctype html|<html|<head|<title|<body)/i.test(res.body.slice(0, 1000));
      const xRobots = res.headers['x-robots-tag'] ?? null;
      const lines = [start.href, `Status: ${res.status}`];
      if (redirected) lines.push(`The URL redirects to ${res.url} (${res.chain.map((h) => h.status).join(' → ')}); everything below describes that destination.`);

      const reasons: string[] = [];
      if (redirected) reasons.push('it redirects, so Google indexes the destination instead');
      if (res.status !== 200) reasons.push(`the status is ${res.status}`);
      if (xRobots && headerNoindex(xRobots)) reasons.push('noindex in the X-Robots-Tag header');

      if (!isHtml) {
        lines.push(`Indexable: ${reasons.length ? `no — ${reasons.join('; ')}` : 'not decided by page tags'}`, `Content type: ${contentType} — not an HTML page, so page-level tags were not read.`, `X-Robots-Tag: ${xRobots ?? 'none'}`);
        return ok(lines.join('\n'), { url: start.href, finalUrl: res.url, status: res.status, contentType, xRobotsTag: xRobots, indexable: reasons.length === 0 ? null : false });
      }

      const head = extractHead(res.body, res.url);
      const metaNoindex = head.robots.filter((r) => (r.agent === 'robots' || r.agent === 'googlebot') && blocksIndexing(r.content));
      if (metaNoindex.length > 0) reasons.push(`noindex in the ${metaNoindex[0]!.agent} meta tag`);
      const canonical = head.canonicals[0] ?? null;
      const selfCanonical = canonical !== null && sameUrl(canonical, res.url);
      const pointsAway = canonical !== null && !selfCanonical;

      const canonicalHint = `the canonical points to another URL (${canonical}), a strong hint that asks Google to index that one instead, which Google may override`;
      if (reasons.length > 0) lines.push(`Indexable: no — ${[...reasons, ...(pointsAway ? [canonicalHint] : [])].join('; ')}`);
      else if (pointsAway) lines.push(`Indexable: probably not under this address — ${canonicalHint}`);
      else lines.push("Indexable: yes, by the page's own signals");
      lines.push(head.title ? `Title (${head.title.length} characters): ${head.title}` : 'Title: missing');
      lines.push(head.description ? `Description (${head.description.length} characters): ${head.description}` : 'Description: missing');
      lines.push(
        canonical === null
          ? 'Canonical: none declared'
          : `Canonical: ${canonical} ${selfCanonical ? '(points to itself)' : '(a different URL)'}${head.canonicals.length > 1 ? ` — ${head.canonicals.length} canonical tags found; Google may ignore them all` : ''}`,
      );
      lines.push(`Meta robots: ${head.robots.length ? head.robots.map((r) => `${r.agent}="${r.content}"`).join(' · ') : 'none (indexing allowed by default)'}`);
      lines.push(`X-Robots-Tag: ${xRobots ?? 'none'}`);
      lines.push(`H1: ${head.h1.length === 0 ? 'none' : `${head.h1.length} — ${head.h1[0]}`}`);
      lines.push(`Language: ${head.lang ?? 'not declared'}`);
      const notes: string[] = [];
      if (!sentType) notes.push('The server sent no Content-Type header; the page was read as HTML because it looks like HTML.');
      if (head.bodyCanonicals.length > 0) notes.push(`${plural(head.bodyCanonicals.length, 'canonical tag is', 'canonical tags are')} outside the <head> (${head.bodyCanonicals.slice(0, 3).join(', ')}); Google ignores canonicals there.`);
      if (head.hreflang.length > 0) {
        lines.push(`Hreflang: ${head.hreflang.map((h) => `${h.lang} → ${h.href}`).join(' · ')}`);
        if (!head.hreflang.some((h) => sameUrl(h.href, res.url))) notes.push('No hreflang entry points back to this page; each language version should list itself, or Google may ignore the set.');
        if (!head.hreflang.some((h) => h.lang.toLowerCase() === 'x-default')) notes.push('No x-default hreflang entry (optional, but it tells Google which version to show other languages).');
      } else {
        lines.push('Hreflang: none');
      }
      lines.push(`Structured data: ${head.jsonLdTypes.length ? head.jsonLdTypes.join(', ') : 'none found in JSON-LD'}`);
      if (head.jsonLdErrors > 0) notes.push(`${plural(head.jsonLdErrors, 'JSON-LD block is', 'JSON-LD blocks are')} not valid JSON, so Google cannot read ${head.jsonLdErrors === 1 ? 'it' : 'them'}.`);
      if (res.truncated) notes.push('The page is larger than 2 MB; only the first part was read.');
      notes.push('Read from the raw HTML the server sends: tags added by JavaScript are not seen. robots.txt is not checked here (use check_robots), and this is the live page, not what Google has stored (use inspect_url).');
      lines.push('', ...notes.map((x) => `- ${x}`));

      return ok(lines.join('\n'), {
        url: start.href,
        finalUrl: res.url,
        status: res.status,
        chain: res.chain,
        // null: only the canonical speaks against it, and Google may override that.
        indexable: reasons.length > 0 ? false : pointsAway ? null : true,
        reasons: [...reasons, ...(pointsAway ? [canonicalHint] : [])],
        contentType,
        xRobotsTag: xRobots,
        ...head,
        canonical,
        selfCanonical,
      });
    },
  }),

  defineTool({
    name: 'page_speed',
    title: 'PageSpeed and Core Web Vitals',
    description:
      'Runs Google PageSpeed Insights on a URL. Reports real-user Core Web Vitals from Chrome users over the last 28 days (LCP, INP, CLS at the 75th percentile, with Google\'s good / needs improvement / poor rating) when Google has enough traffic for the page or its origin, the Lighthouse lab performance score, and the changes with the largest estimated time savings. Takes 10-40 seconds. Works without a key; set PAGESPEED_API_KEY for a higher quota.',
    tier: 'read',
    input: {
      url: z.string().url().describe('Public page to test.'),
      strategy: z.enum(['mobile', 'desktop']).default('mobile').describe('Google ranks with the mobile version.'),
    },
    handler: async (args, ctx) => {
      const target = httpUrl(args.url);
      const key = ctx.config.pagespeedKey;
      const scrub = (text: string) => (key ? text.split(key).join('***') : text);
      const query = new URLSearchParams({ url: target.href, strategy: args.strategy, category: 'performance' });
      if (key) query.set('key', key);

      let res: Response;
      try {
        res = await ctx.fetch(`${PSI}?${query}`, { signal: AbortSignal.timeout(PSI_TIMEOUT_MS) });
      } catch (err) {
        throw new GscError('UPSTREAM', `PageSpeed Insights did not answer: ${scrub(err instanceof Error ? err.message : String(err))}.`, 'Try again; the test can take up to two minutes on slow pages.');
      }
      const data = (await res.json().catch(() => ({}))) as Psi;
      if (!res.ok) {
        const message = scrub(data.error?.message ?? `HTTP ${res.status}`);
        if (res.status === 429) {
          throw new GscError('QUOTA_EXCEEDED', `PageSpeed Insights quota reached: ${message}`, key ? 'Wait and retry, or raise the quota of the key in Google Cloud.' : 'Set PAGESPEED_API_KEY (a free key from Google Cloud) for a much higher quota, or wait and retry.');
        }
        throw new GscError('UPSTREAM', `PageSpeed Insights could not test ${target.href}: ${message}`, 'Check that the URL is public and loads in a browser.');
      }

      const lines = [`${target.href} · ${args.strategy}`];
      const pageLevel = hasMetrics(data.loadingExperience) && !data.loadingExperience?.origin_fallback;
      const field = hasMetrics(data.loadingExperience) ? data.loadingExperience : hasMetrics(data.originLoadingExperience) ? data.originLoadingExperience : undefined;
      let assessment: 'passed' | 'failed' | null = null;
      const fieldRows: Array<{ metric: string; value: string; rating: string }> = [];
      if (field?.metrics) {
        for (const f of FIELD) {
          const m = field.metrics[f.key];
          if (m?.percentile === undefined) continue;
          fieldRows.push({ metric: f.label, value: f.show(m.percentile), rating: RATING[m.category ?? ''] ?? '–' });
        }
        const core = FIELD.filter((f) => f.core && field.metrics![f.key]?.category);
        const lcp = field.metrics.LARGEST_CONTENTFUL_PAINT_MS?.category;
        const cls = field.metrics.CUMULATIVE_LAYOUT_SHIFT_SCORE?.category;
        if (lcp && cls) assessment = core.every((f) => field.metrics![f.key]!.category === 'FAST') ? 'passed' : 'failed';
        lines.push(
          '',
          `Real users (Chrome, last 28 days, 75th percentile)${pageLevel ? '' : ' — for the whole origin, because this page alone has too little traffic'}:`,
          '',
          table(['metric', 'value', 'rating'], fieldRows.map((r) => [r.metric, r.value, r.rating])),
          assessment ? `Core Web Vitals assessment: ${assessment}` : 'Core Web Vitals assessment: not available (LCP or CLS is missing).',
        );
      } else {
        lines.push('', 'Google has no real-user data for this page or its origin (too little Chrome traffic), so only the lab test below is available. Core Web Vitals as a ranking signal come from real users, not from the lab.');
      }

      const lh = data.lighthouseResult;
      const score = lh?.categories?.performance?.score;
      const audits = lh?.audits ?? {};
      if (typeof score === 'number') {
        const lab = [
          ['LCP', audits['largest-contentful-paint']?.displayValue],
          ['TBT', audits['total-blocking-time']?.displayValue],
          ['CLS', audits['cumulative-layout-shift']?.displayValue],
          ['FCP', audits['first-contentful-paint']?.displayValue],
          ['Speed Index', audits['speed-index']?.displayValue],
        ].filter(([, v]) => v);
        lines.push('', `Lab performance score: ${Math.round(score * 100)}/100 (one simulated ${args.strategy} load)`, ...(lab.length ? [lab.map(([k, v]) => `${k} ${v}`).join(' · ')] : []));
      }
      // Older audits carry one total; newer "insight" audits estimate the saving per metric.
      const savings = Object.values(audits)
        .map((a) => ({ title: a.title, displayValue: a.displayValue, ms: a.details?.overallSavingsMs || Math.max(0, a.metricSavings?.LCP ?? 0, a.metricSavings?.FCP ?? 0) }))
        .filter((a) => a.ms > 0 && a.title)
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 5);
      if (savings.length > 0) {
        lines.push('', 'Largest estimated savings (lab):', ...savings.map((a) => `- ${a.title} — about ${(a.ms / 1000).toFixed(1)} s${a.displayValue ? ` (${a.displayValue})` : ''}`));
      }
      lines.push('', '- Lab numbers come from one simulated load and vary between runs; decide on the real-user numbers when they exist.');

      return ok(lines.join('\n'), {
        url: target.href,
        strategy: args.strategy,
        fieldLevel: field ? (pageLevel ? 'page' : 'origin') : null,
        field: fieldRows,
        coreWebVitals: assessment,
        labScore: typeof score === 'number' ? Math.round(score * 100) : null,
        savings: savings.map((a) => ({ title: a.title, savingsMs: a.ms })),
      });
    },
  }),
];
