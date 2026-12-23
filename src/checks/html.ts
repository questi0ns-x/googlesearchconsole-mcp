import { scanTags } from './tokens.js';

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1]!.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

const clean = (text: string) => decodeEntities(text).replace(/\s+/g, ' ').trim();

function absolute(href: string, base: string): string | null {
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

export interface PageHead {
  title: string | null;
  description: string | null;
  lang: string | null;
  /** Robots meta tags, one per crawler name ("robots", "googlebot"). */
  robots: Array<{ agent: string; content: string }>;
  /** Every canonical declared in the head, absolute. More than one is itself a problem. */
  canonicals: string[];
  /** Canonicals found outside the head, which Google ignores. */
  bodyCanonicals: string[];
  hreflang: Array<{ lang: string; href: string }>;
  /** Top-level schema.org types found in JSON-LD. */
  jsonLdTypes: string[];
  /** JSON-LD blocks that are not valid JSON. */
  jsonLdErrors: number;
  h1: string[];
}

function ldTypes(node: unknown, into: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) ldTypes(item, into);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  const obj = node as Record<string, unknown>;
  const type = obj['@type'];
  for (const t of Array.isArray(type) ? type : [type]) if (typeof t === 'string') into.add(t);
  if (obj['@graph']) ldTypes(obj['@graph'], into);
}

/** Elements allowed in the head. Anything else ends it, in browsers and for Google. */
const HEAD_TAGS = new Set(['html', 'head', 'title', 'meta', 'link', 'script', 'style', 'base', 'noscript', 'template']);

/** Reads the SEO-relevant tags of a page from its HTML source (no JavaScript is run). */
export function extractHead(html: string, pageUrl: string): PageHead {
  const head: PageHead = { title: null, description: null, lang: null, robots: [], canonicals: [], bodyCanonicals: [], hreflang: [], jsonLdTypes: [], jsonLdErrors: 0, h1: [] };
  const types = new Set<string>();
  let base = pageUrl;
  let baseSeen = false;
  let inHead = true;
  let svgDepth = 0;
  let heading: string[] | null = null;

  for (const tag of scanTags(html)) {
    if (heading) heading.push(tag.before);
    if (tag.closing) {
      if (tag.name === 'head') inHead = false;
      else if (tag.name === 'svg' && svgDepth > 0) svgDepth--;
      else if (tag.name === 'h1' && heading) {
        const text = clean(heading.join(''));
        if (text) head.h1.push(text);
        heading = null;
      }
      continue;
    }
    if (!HEAD_TAGS.has(tag.name)) inHead = false;
    const attr = (name: string) => decodeEntities(tag.attrs[name] ?? '').trim();
    switch (tag.name) {
      case 'html':
        head.lang ??= attr('lang') || null;
        break;
      case 'svg':
        svgDepth++;
        break;
      case 'h1':
        heading ??= [];
        break;
      case 'title':
        if (svgDepth === 0) head.title ??= clean(tag.raw ?? '') || null;
        break;
      case 'base': {
        const href = attr('href');
        if (!baseSeen && href) {
          baseSeen = true;
          base = absolute(href, pageUrl) ?? pageUrl;
        }
        break;
      }
      case 'meta': {
        const name = attr('name').toLowerCase();
        const content = attr('content');
        if (!content) break;
        if (name === 'description') head.description ??= content.replace(/\s+/g, ' ');
        else if (name === 'robots' || name.startsWith('googlebot')) head.robots.push({ agent: name, content });
        break;
      }
      case 'link': {
        const rel = attr('rel').toLowerCase().split(/\s+/);
        const href = attr('href') ? absolute(attr('href'), base) : null;
        if (!href) break;
        if (rel.includes('canonical')) (inHead ? head.canonicals : head.bodyCanonicals).push(href);
        else if (inHead && rel.includes('alternate') && attr('hreflang')) head.hreflang.push({ lang: attr('hreflang'), href });
        break;
      }
      case 'script':
        if (attr('type').toLowerCase() !== 'application/ld+json') break;
        try {
          ldTypes(JSON.parse(tag.raw ?? ''), types);
        } catch {
          head.jsonLdErrors++;
        }
        break;
    }
  }
  head.jsonLdTypes = [...types];
  return head;
}
