import { constants, gunzipSync } from 'node:zlib';
import { asciiLower } from '../checks/tokens.js';
import { decodeEntities } from '../checks/html.js';
import type { Ctx } from '../context.js';
import { safeFetch } from '../net/safefetch.js';

/** Google's limit for one sitemap file. */
export const URLS_PER_FILE = 50_000;
const MAX_FILE_BYTES = 52 * 1024 * 1024;

export interface ParsedSitemap {
  kind: 'urlset' | 'index' | 'unknown';
  locs: string[];
  errors: string[];
  /** The file ends in the middle of an entry. */
  cutOff?: boolean;
}

function text(raw: string): string {
  const open = raw.indexOf('<![CDATA[');
  const close = open < 0 ? -1 : raw.indexOf(']]>', open);
  return (close < 0 ? decodeEntities(raw) : raw.slice(open + 9, close)).trim();
}

function withoutComments(xml: string): string {
  const parts: string[] = [];
  let at = 0;
  for (;;) {
    const open = xml.indexOf('<!--', at);
    if (open < 0) return parts.length === 0 ? xml : parts.join('') + xml.slice(at);
    parts.push(xml.slice(at, open));
    const close = xml.indexOf('-->', open + 4);
    if (close < 0) return parts.join('');
    at = close + 3;
  }
}

/**
 * The contents of each `<name>` element, in order, found with indexOf only so
 * that the cost stays linear on any input. `null` at the end means the last
 * element is never closed.
 */
function* elements(xml: string, low: string, name: string): Generator<{ xml: string; low: string } | null> {
  const open = `<${name}`;
  const close = `</${name}`;
  let at = 0;
  for (;;) {
    const from = low.indexOf(open, at);
    if (from < 0) return;
    const after = low[from + open.length];
    if (after !== undefined && !/[\s>/]/.test(after)) {
      at = from + open.length;
      continue;
    }
    const bodyFrom = low.indexOf('>', from);
    if (bodyFrom < 0) return void (yield null);
    if (low[bodyFrom - 1] === '/') {
      yield { xml: '', low: '' };
      at = bodyFrom + 1;
      continue;
    }
    const end = low.indexOf(close, bodyFrom);
    if (end < 0) return void (yield null);
    yield { xml: xml.slice(bodyFrom + 1, end), low: low.slice(bodyFrom + 1, end) };
    at = end + close.length;
  }
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Reads the page or child-sitemap URLs out of a sitemap file and lists what is wrong with it. */
export function parseSitemap(source: string): ParsedSitemap {
  const xml = withoutComments(source);
  const low = asciiLower(xml);
  const root = /<([\w.-]{1,40}:)?(sitemapindex|urlset)[\s>]/.exec(low);
  if (!root) {
    return { kind: 'unknown', locs: [], errors: ['Not a sitemap: the file has no <urlset> or <sitemapindex> element.'] };
  }
  const prefix = root[1] ?? '';
  const kind = root[2] === 'sitemapindex' ? 'index' : 'urlset';
  const locs: string[] = [];
  let missing = 0;
  let relative = 0;
  let cutOff = false;
  for (const entry of elements(xml, low, `${prefix}${kind === 'index' ? 'sitemap' : 'url'}`)) {
    if (entry === null) {
      cutOff = true;
      break;
    }
    const loc = elements(entry.xml, entry.low, `${prefix}loc`).next().value;
    const value = loc ? text(loc.xml) : '';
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
  if (cutOff) errors.push('The file is cut off in the middle of an entry, so anything after that point was not read.');
  return { kind, locs, errors, ...(cutOff ? { cutOff } : {}) };
}

export interface CrawlResult {
  /** Page URLs, in file order, without duplicates. */
  urls: string[];
  sitemaps: Array<{ url: string; kind: ParsedSitemap['kind']; count: number }>;
  /** Problems, each prefixed with the file it belongs to. */
  errors: string[];
  /** A limit stopped the crawl before everything was read. */
  truncated: boolean;
  /** Something could not be read (a limit, a failing or broken file), so a URL missing here may still be listed. */
  incomplete: boolean;
}

const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;

/** Fetches sitemaps and the sitemaps they index, breadth first, each file once. */
export async function crawlSitemaps(ctx: Ctx, roots: string[], limits: { maxSitemaps?: number; maxUrls?: number; maxSeconds?: number } = {}): Promise<CrawlResult> {
  const maxSitemaps = limits.maxSitemaps ?? 200;
  const maxUrls = limits.maxUrls ?? 50_000;
  const deadline = ctx.now().getTime() + (limits.maxSeconds ?? 45) * 1000;
  const queue = [...new Set(roots)];
  const queued = new Set(queue);
  const urls = new Set<string>();
  const out: CrawlResult = { urls: [], sitemaps: [], errors: [], truncated: false, incomplete: false };

  while (queue.length > 0) {
    if (out.sitemaps.length >= maxSitemaps || urls.size >= maxUrls || ctx.now().getTime() >= deadline) {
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
        out.incomplete = true;
        continue;
      }
      // Z_SYNC_FLUSH returns what a cut-off file holds instead of failing on its missing end.
      xml = isGzip(res.bytes) ? gunzipSync(res.bytes, { maxOutputLength: MAX_FILE_BYTES, finishFlush: constants.Z_SYNC_FLUSH }).toString('utf8') : res.body;
      if (res.truncated) {
        out.errors.push(`${url}: larger than 50 MB, so only the first part was read.`);
        out.incomplete = true;
      }
    } catch (err) {
      out.sitemaps.push({ url, kind: 'unknown', count: 0 });
      const tooBig = (err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
      out.errors.push(`${url}: ${tooBig ? 'larger than 50 MB once uncompressed, so it was not read.' : err instanceof Error ? err.message : String(err)}`);
      out.incomplete = true;
      continue;
    }
    const parsed = parseSitemap(xml);
    if (parsed.kind === 'unknown' || parsed.cutOff) out.incomplete = true;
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
  if (out.truncated) out.incomplete = true;
  out.urls = [...urls];
  return out;
}
