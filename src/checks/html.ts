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

const clean = (text: string) => decodeEntities(text.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([^\s=/<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    out[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  return out;
}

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
  /** Every declared canonical, absolute. More than one is itself a problem. */
  canonicals: string[];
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

/** Reads the SEO-relevant tags of a page from its HTML source (no JavaScript is run). */
export function extractHead(source: string, pageUrl: string): PageHead {
  const html = source.replace(/<!--[\s\S]*?-->/g, '');
  const head: PageHead = { title: null, description: null, lang: null, robots: [], canonicals: [], hreflang: [], jsonLdTypes: [], jsonLdErrors: 0, h1: [] };

  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (title && clean(title[1]!)) head.title = clean(title[1]!);
  const htmlTag = html.match(/<html\b[^>]*>/i);
  if (htmlTag) head.lang = attributes(htmlTag[0]).lang || null;

  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attributes(m[0]);
    const name = (a.name ?? '').toLowerCase();
    if (name === 'description' && head.description === null && a.content) head.description = a.content.replace(/\s+/g, ' ');
    if ((name === 'robots' || name.startsWith('googlebot')) && a.content) head.robots.push({ agent: name, content: a.content });
  }
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const a = attributes(m[0]);
    const rel = (a.rel ?? '').toLowerCase().split(/\s+/);
    if (!a.href) continue;
    const href = absolute(a.href, pageUrl);
    if (!href) continue;
    if (rel.includes('canonical')) head.canonicals.push(href);
    else if (rel.includes('alternate') && a.hreflang) head.hreflang.push({ lang: a.hreflang, href });
  }
  const types = new Set<string>();
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      ldTypes(JSON.parse(m[1]!), types);
    } catch {
      head.jsonLdErrors++;
    }
  }
  head.jsonLdTypes = [...types];
  for (const m of html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)) {
    const text = clean(m[1]!);
    if (text) head.h1.push(text);
  }
  return head;
}
