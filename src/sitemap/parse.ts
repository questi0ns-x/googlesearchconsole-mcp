import { gunzipSync } from 'node:zlib';
import type { Ctx } from '../context.js';
import { safeFetch } from '../net/safefetch.js';

/** Google's limit for one sitemap file. */
export const URLS_PER_FILE = 50_000;
const MAX_FILE_BYTES = 52 * 1024 * 1024;

export interface ParsedSitemap {
  kind: 'urlset' | 'index' | 'unknown';
  locs: string[];
  errors: string[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function text(raw: string): string {
  const cdata = raw.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  return (cdata ? cdata[1]! : raw)
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name[0] === '#') return String.fromCodePoint(name[1]!.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
      return ENTITIES[name.toLowerCase()] ?? whole;
    })
    .trim();
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Reads the page or child-sitemap URLs out of a sitemap file and lists what is wrong with it. */
export function parseSitemap(xml: string): ParsedSitemap {
  const kind: ParsedSitemap['kind'] = /<sitemapindex[\s>]/i.test(xml) ? 'index' : /<urlset[\s>]/i.test(xml) ? 'urlset' : 'unknown';
  if (kind === 'unknown') {
    return { kind, locs: [], errors: ['Not a sitemap: the file has no <urlset> or <sitemapindex> element.'] };
  }
  const entry = kind === 'index' ? /<sitemap(?:\s[^>]*)?>([\s\S]*?)<\/sitemap>/gi : /<url(?:\s[^>]*)?>([\s\S]*?)<\/url>/gi;
  const locs: string[] = [];
  let missing = 0;
  let relative = 0;
  for (const m of xml.matchAll(entry)) {
    const loc = m[1]!.match(/<loc(?:\s[^>]*)?>([\s\S]*?)<\/loc>/i);
    const value = loc ? text(loc[1]!) : '';
    if (!value) missing++;
    else if (!/^https?:\/\//i.test(value)) relative++;
    else locs.push(value);
  }
  const errors: string[] = [];
  if (missing) errors.push(`${plural(missing, 'entry', 'entries')} without <loc>.`);
  if (relative) errors.push(`${plural(relative, 'URL that is', 'URLs that are')} not absolute (sitemap URLs must start with http:// or https://).`);
  if (locs.length > URLS_PER_FILE) {
    errors.push(`${locs.length.toLocaleString('en-US')} URLs in one file; the limit is ${URLS_PER_FILE.toLocaleString('en-US')} and Google ignores the file beyond it.`);
  }
  return { kind, locs, errors };
}

export interface CrawlResult {
  /** Page URLs, in file order, without duplicates. */
  urls: string[];
  sitemaps: Array<{ url: string; kind: ParsedSitemap['kind']; count: number }>;
  /** Problems, each prefixed with the file it belongs to. */
  errors: string[];
  /** A limit stopped the crawl before everything was read. */
  truncated: boolean;
}

const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** Fetches sitemaps and the sitemaps they index, breadth first, each file once. */
export async function crawlSitemaps(ctx: Ctx, roots: string[], limits: { maxSitemaps?: number; maxUrls?: number } = {}): Promise<CrawlResult> {
  const maxSitemaps = limits.maxSitemaps ?? 200;
  const maxUrls = limits.maxUrls ?? 50_000;
  const queue = [...new Set(roots)];
  const queued = new Set(queue);
  const urls = new Set<string>();
  const out: CrawlResult = { urls: [], sitemaps: [], errors: [], truncated: false };

  while (queue.length > 0) {
    if (out.sitemaps.length >= maxSitemaps || urls.size >= maxUrls) {
      out.truncated = true;
      break;
    }
    const url = queue.shift()!;
    let xml: string;
    try {
      const res = await safeFetch(ctx, url, { maxBytes: MAX_FILE_BYTES });
      if (res.status !== 200) {
        out.sitemaps.push({ url, kind: 'unknown', count: 0 });
        out.errors.push(`${url}: HTTP ${res.status}`);
        continue;
      }
      xml = isGzip(res.bytes) ? gunzipSync(res.bytes, { maxOutputLength: MAX_FILE_BYTES }).toString('utf8') : res.body;
      if (res.truncated) out.errors.push(`${url}: larger than 50 MB, so only the first part was read.`);
    } catch (err) {
      out.sitemaps.push({ url, kind: 'unknown', count: 0 });
      out.errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const parsed = parseSitemap(xml);
    out.sitemaps.push({ url, kind: parsed.kind, count: parsed.locs.length });
    out.errors.push(...parsed.errors.map((e) => `${url}: ${e}`));
    if (parsed.kind === 'index') {
      for (const child of parsed.locs) {
        if (!queued.has(child)) {
          queued.add(child);
          queue.push(child);
        }
      }
    } else {
      for (const loc of parsed.locs) {
        if (urls.size >= maxUrls) {
          out.truncated = true;
          break;
        }
        urls.add(loc);
      }
    }
  }
  out.urls = [...urls];
  return out;
}
