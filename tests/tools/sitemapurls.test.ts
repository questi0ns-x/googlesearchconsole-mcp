import { describe, expect, it } from 'vitest';
import { call, connect, route, testCtx } from '../helpers.js';

const urlset = (locs: string[]) => `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join('')}</urlset>`;
const xml = (body: string) => () => new Response(body);

describe('sitemap_urls', () => {
  const routes = [
    route('GET', 'https://example.com/index.xml', xml('<sitemapindex><sitemap><loc>https://example.com/posts.xml</loc></sitemap><sitemap><loc>https://example.com/broken.xml</loc></sitemap></sitemapindex>')),
    route('GET', 'https://example.com/posts.xml', xml(urlset(['https://example.com/blog/a', 'https://example.com/blog/b', 'https://example.com/about', 'https://other.example.net/x']))),
    route('GET', 'https://example.com/broken.xml', xml('<html>oops</html>')),
  ];
  const run = async (args: Record<string, unknown>) => call(await connect(testCtx({ routes })), 'sitemap_urls', args);

  it('lists the URLs, the files read and the problems found', async () => {
    const res = await run({ sitemap: 'https://example.com/index.xml' });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('4 URLs in 3 sitemap files');
    expect(res.text).toContain('https://example.com/blog/a');
    expect(res.text).toMatch(/broken\.xml.*not a sitemap/i);
    expect(res.text).toMatch(/1 URL is on a different host/);
    expect((res.data as { urls: string[] }).urls).toHaveLength(4);
  });

  it('filters and limits the list but keeps the full count', async () => {
    const res = await run({ sitemap: 'https://example.com/index.xml', contains: '/blog/', limit: 1 });
    expect(res.text).toContain('https://example.com/blog/a');
    expect(res.text).not.toContain('https://example.com/blog/b\n');
    expect(res.text).toMatch(/2 match "\/blog\/"/);
    expect(res.text).toMatch(/1 more/);
  });

  it('refuses a sitemap on a private address', async () => {
    const res = await run({ sitemap: 'http://192.168.1.1/sitemap.xml' });
    expect(res.isError).toBe(true);
  });
});
