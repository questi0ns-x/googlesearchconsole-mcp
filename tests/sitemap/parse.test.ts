import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crawlSitemaps, parseSitemap } from '../../src/sitemap/parse.js';
import { route, testCtx } from '../helpers.js';

const urlset = (locs: string[]) => `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<url><loc>${l}</loc><lastmod>2026-01-01</lastmod></url>`).join('')}</urlset>`;
const index = (locs: string[]) => `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join('')}</sitemapindex>`;
const xml = (body: string) => () => new Response(body, { headers: { 'content-type': 'application/xml' } });

describe('parseSitemap', () => {
  it('reads the URLs of a urlset, decoding entities and CDATA', () => {
    const out = parseSitemap(`<urlset><url><loc> https://example.com/a?x=1&amp;y=2 </loc></url><url><loc><![CDATA[https://example.com/b]]></loc></url></urlset>`);
    expect(out).toEqual({ kind: 'urlset', locs: ['https://example.com/a?x=1&y=2', 'https://example.com/b'], errors: [] });
  });
  it('reads a sitemap index', () => {
    expect(parseSitemap(index(['https://example.com/s1.xml']))).toMatchObject({ kind: 'index', locs: ['https://example.com/s1.xml'] });
  });
  it('does not mistake image or alternate links for page URLs', () => {
    const out = parseSitemap(`<urlset><url><loc>https://example.com/a</loc><image:image><image:loc>https://example.com/a.png</image:loc></image:image><xhtml:link rel="alternate" hreflang="es" href="https://example.com/es/a"/></url></urlset>`);
    expect(out.locs).toEqual(['https://example.com/a']);
  });
  it('reports what is wrong with a file', () => {
    expect(parseSitemap('<html><body>Not found</body></html>')).toMatchObject({ kind: 'unknown', locs: [] });
    expect(parseSitemap('<html></html>').errors[0]).toMatch(/not a sitemap/i);
    const bad = parseSitemap('<urlset><url><loc>/relative</loc></url><url></url><url><loc>https://example.com/ok</loc></url></urlset>');
    expect(bad.locs).toEqual(['https://example.com/ok']);
    expect(bad.errors.join(' ')).toMatch(/1 entry without <loc>/);
    expect(bad.errors.join(' ')).toMatch(/1 URL that is not absolute/);
  });
  it('flags a file over the 50,000 URL limit', () => {
    const many = urlset(Array.from({ length: 50001 }, (_, i) => `https://example.com/${i}`));
    expect(parseSitemap(many).errors.join(' ')).toMatch(/50,000/);
  });
});

describe('crawlSitemaps', () => {
  it('walks an index and collects URLs from its children, without duplicates', async () => {
    const ctx = testCtx({
      routes: [
        route('GET', 'https://example.com/index.xml', xml(index(['https://example.com/a.xml', 'https://example.com/b.xml']))),
        route('GET', 'https://example.com/a.xml', xml(urlset(['https://example.com/1', 'https://example.com/2']))),
        route('GET', 'https://example.com/b.xml', xml(urlset(['https://example.com/2', 'https://example.com/3']))),
      ],
    });
    const out = await crawlSitemaps(ctx, ['https://example.com/index.xml']);
    expect(out.urls).toEqual(['https://example.com/1', 'https://example.com/2', 'https://example.com/3']);
    expect(out.sitemaps.map((s) => [s.url, s.kind, s.count])).toEqual([
      ['https://example.com/index.xml', 'index', 2],
      ['https://example.com/a.xml', 'urlset', 2],
      ['https://example.com/b.xml', 'urlset', 2],
    ]);
    expect(out.errors).toEqual([]);
  });

  it('reads gzipped sitemaps', async () => {
    const body = gzipSync(urlset(['https://example.com/z']));
    const ctx = testCtx({ routes: [route('GET', 'https://example.com/s.xml.gz', () => new Response(body, { headers: { 'content-type': 'application/gzip' } }))] });
    expect((await crawlSitemaps(ctx, ['https://example.com/s.xml.gz'])).urls).toEqual(['https://example.com/z']);
  });

  it('does not loop on an index that lists itself', async () => {
    const ctx = testCtx({ routes: [route('GET', 'https://example.com/index.xml', xml(index(['https://example.com/index.xml'])))] });
    const out = await crawlSitemaps(ctx, ['https://example.com/index.xml']);
    expect(ctx.fetch.calls).toHaveLength(1);
    expect(out.urls).toEqual([]);
  });

  it('reports a sitemap that cannot be fetched and carries on', async () => {
    const ctx = testCtx({
      routes: [
        route('GET', 'https://example.com/index.xml', xml(index(['https://example.com/gone.xml', 'https://example.com/a.xml']))),
        route('GET', 'https://example.com/gone.xml', () => new Response('nope', { status: 404 })),
        route('GET', 'https://example.com/a.xml', xml(urlset(['https://example.com/1']))),
      ],
    });
    const out = await crawlSitemaps(ctx, ['https://example.com/index.xml']);
    expect(out.urls).toEqual(['https://example.com/1']);
    expect(out.errors).toEqual(['https://example.com/gone.xml: HTTP 404']);
  });

  it('stops at the URL and sitemap limits and says it stopped', async () => {
    const ctx = testCtx({
      routes: [
        route('GET', 'https://example.com/index.xml', xml(index(['https://example.com/a.xml', 'https://example.com/b.xml']))),
        route('GET', 'https://example.com/a.xml', xml(urlset(['https://example.com/1', 'https://example.com/2', 'https://example.com/3']))),
        route('GET', 'https://example.com/b.xml', xml(urlset(['https://example.com/4']))),
      ],
    });
    const byUrls = await crawlSitemaps(ctx, ['https://example.com/index.xml'], { maxUrls: 2 });
    expect(byUrls.urls).toHaveLength(2);
    expect(byUrls.truncated).toBe(true);
    const byFiles = await crawlSitemaps(ctx, ['https://example.com/index.xml'], { maxSitemaps: 2 });
    expect(byFiles.truncated).toBe(true);
    expect(byFiles.urls).toEqual(['https://example.com/1', 'https://example.com/2', 'https://example.com/3']);
  });
});
