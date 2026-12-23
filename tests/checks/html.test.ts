import { describe, expect, it } from 'vitest';
import { extractHead } from '../../src/checks/html.js';

const PAGE = `<!doctype html><html lang="es-ES"><head>
<!-- <meta name="robots" content="noindex"> commented out -->
<title> Zapatillas de trail &amp; montaña | Tienda </title>
<meta name="description" content="Las mejores zapatillas.">
<META NAME="Robots" CONTENT="index, follow, max-snippet:-1">
<meta name='googlebot' content='noarchive'>
<link rel="canonical" href="/zapatillas/">
<link rel="alternate" hreflang="es" href="https://example.com/zapatillas/">
<link rel="alternate" hreflang="en" href="https://example.com/en/shoes/">
<link rel="alternate" hreflang="x-default" href="https://example.com/en/shoes/">
<link rel="alternate" type="application/rss+xml" href="/feed">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product","name":"X"},{"@type":["BreadcrumbList","Thing"]}]}</script>
<script type="application/ld+json">{ not json }</script>
</head><body><h1>Zapatillas <em>trail</em></h1><h1>Otra</h1></body></html>`;

describe('extractHead', () => {
  const h = extractHead(PAGE, 'https://example.com/zapatillas/?utm=1');
  it('reads title and description with entities decoded', () => {
    expect(h.title).toBe('Zapatillas de trail & montaña | Tienda');
    expect(h.description).toBe('Las mejores zapatillas.');
    expect(h.lang).toBe('es-ES');
  });
  it('reads robots directives per crawler and ignores commented-out tags', () => {
    expect(h.robots).toEqual([
      { agent: 'robots', content: 'index, follow, max-snippet:-1' },
      { agent: 'googlebot', content: 'noarchive' },
    ]);
  });
  it('resolves the canonical against the page URL', () => {
    expect(h.canonicals).toEqual(['https://example.com/zapatillas/']);
  });
  it('lists hreflang alternates only', () => {
    expect(h.hreflang).toEqual([
      { lang: 'es', href: 'https://example.com/zapatillas/' },
      { lang: 'en', href: 'https://example.com/en/shoes/' },
      { lang: 'x-default', href: 'https://example.com/en/shoes/' },
    ]);
  });
  it('collects structured data types and counts blocks it cannot parse', () => {
    expect(h.jsonLdTypes).toEqual(['Product', 'BreadcrumbList', 'Thing']);
    expect(h.jsonLdErrors).toBe(1);
  });
  it('reads headings as text', () => {
    expect(h.h1).toEqual(['Zapatillas trail', 'Otra']);
  });
  it('copes with a page that has none of it', () => {
    expect(extractHead('<html><body>hi</body></html>', 'https://example.com/')).toMatchObject({ title: null, description: null, canonicals: [], robots: [], hreflang: [], jsonLdTypes: [], h1: [], lang: null });
  });
});
