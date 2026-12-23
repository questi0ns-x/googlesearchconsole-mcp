import { describe, expect, it } from 'vitest';
import { call, connect, route, testCtx, type TestCtxOptions } from '../helpers.js';

const run = async (name: string, args: Record<string, unknown>, opts: TestCtxOptions = {}) => {
  const ctx = testCtx(opts);
  return { ctx, res: await call(await connect(ctx), name, args) };
};
const redirect = (to: string, status = 301) => () => new Response(null, { status, headers: { location: to } });
const html = (body: string, headers: Record<string, string> = {}) => () => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

describe('check_dns', () => {
  const dns = {
    'example.com A': ['93.184.216.34'],
    'example.com AAAA': ['2606:2800:220:1::1'],
    'example.com MX': [{ exchange: 'mail.example.com', priority: 10 }],
    'example.com NS': ['ns1.example.net', 'ns2.example.net'],
    'example.com TXT': [['v=spf1 include:_spf.example.com ~all'], ['google-site-verification=abc123']],
    'example.com CAA': [{ critical: 0, issue: 'letsencrypt.org' }],
  };
  it('lists the records and notes the Google verification record', async () => {
    const { res } = await run('check_dns', { host: 'https://example.com/path' }, { dns });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('A: 93.184.216.34');
    expect(res.text).toContain('MX: 10 mail.example.com');
    expect(res.text).toContain('NS: ns1.example.net, ns2.example.net');
    expect(res.text).toMatch(/Google site verification record: present/);
    expect(res.text).toMatch(/CAA: .*letsencrypt\.org/);
  });
  it('says plainly when a host does not resolve', async () => {
    const { res } = await run('check_dns', { host: 'nope.example.com' }, { dns: {} });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/no A or AAAA record/i);
    expect(res.text).toMatch(/Google site verification record: not found/);
  });
});

describe('check_redirects', () => {
  const routes = [
    route('GET', 'http://example.com/', redirect('https://example.com/')),
    route('GET', 'http://www.example.com/', redirect('https://www.example.com/', 302)),
    route('GET', 'https://www.example.com/', redirect('https://example.com/')),
    route('GET', 'https://example.com/old', redirect('https://example.com/mid', 302)),
    route('GET', 'https://example.com/mid', redirect('https://example.com/new')),
    route('GET', 'https://example.com/new', html('ok')),
    route('GET', 'https://example.com/', html('home')),
  ];
  it('shows each hop and flags chains and temporary redirects', async () => {
    const { res } = await run('check_redirects', { url: 'https://example.com/old', variants: false }, { routes });
    expect(res.text).toContain('1. https://example.com/old → 302');
    expect(res.text).toContain('2. https://example.com/mid → 301');
    expect(res.text).toContain('3. https://example.com/new → 200');
    expect(res.text).toMatch(/chain of 2 redirects/i);
    expect(res.text).toMatch(/302.*temporary/i);
  });
  it('checks that http, https, www and non-www all end at the same place', async () => {
    const { res } = await run('check_redirects', { url: 'https://example.com/' }, { routes });
    expect(res.text).toMatch(/\| http:\/\/www\.example\.com\/ \| https:\/\/example\.com\/ \| 2 \| 200 \|/);
    expect(res.text).toMatch(/All four variants end at https:\/\/example\.com\//);
  });
  it('flags variants that end somewhere else', async () => {
    const split = [route('GET', 'https://www.example.com/', html('www home')), ...routes];
    const { res } = await run('check_redirects', { url: 'https://example.com/' }, { routes: split });
    expect(res.text).toMatch(/do not all end at the same URL/i);
  });
  it('reports a direct 200 as no redirect', async () => {
    const { res } = await run('check_redirects', { url: 'https://example.com/new', variants: false }, { routes });
    expect(res.text).toMatch(/No redirect/);
  });
});

describe('check_robots', () => {
  const robots = 'User-agent: *\nDisallow: /admin/\nDisallow: /*?sort=\n\nSitemap: https://example.com/sitemap.xml\n';
  const routes = [route('GET', 'https://example.com/robots.txt', () => new Response(robots, { headers: { 'content-type': 'text/plain' } }))];
  it('tests paths against the rules that apply to the crawler', async () => {
    const { res } = await run('check_robots', { url: 'https://example.com/admin/users', paths: ['/blog/', '/shop?sort=price'] }, { routes });
    expect(res.text).toMatch(/\| \/admin\/users \| blocked \| Disallow: \/admin\/ \|/);
    expect(res.text).toMatch(/\| \/blog\/ \| allowed \| – \|/);
    expect(res.text).toMatch(/\| \/shop\?sort=price \| blocked \| Disallow: \/\*\?sort= \|/);
    expect(res.text).toContain('https://example.com/sitemap.xml');
  });
  it('explains what a missing file means', async () => {
    const { res } = await run('check_robots', { url: 'https://example.com/' }, { routes: [route('GET', '/robots.txt', () => new Response('nf', { status: 404 }))] });
    expect(res.text).toMatch(/404/);
    expect(res.text).toMatch(/no restrictions/i);
  });
  it('explains that a server error blocks crawling', async () => {
    const { res } = await run('check_robots', { url: 'https://example.com/' }, { routes: [route('GET', '/robots.txt', () => new Response('err', { status: 503 }))] });
    expect(res.text).toMatch(/503/);
    expect(res.text).toMatch(/stops crawling|not crawl/i);
  });
  it('flags a file that blocks the whole site', async () => {
    const { res } = await run('check_robots', { url: 'https://example.com/' }, { routes: [route('GET', '/robots.txt', () => new Response('User-agent: *\nDisallow: /\n'))] });
    expect(res.text).toMatch(/blocks the whole site/i);
  });
  it('flags an HTML page served in place of robots.txt', async () => {
    const { res } = await run('check_robots', { url: 'https://example.com/' }, { routes: [route('GET', '/robots.txt', html('<html><body>Welcome</body></html>'))] });
    expect(res.text).toMatch(/HTML/);
  });
});

describe('check_tls', () => {
  const cert = { authorized: true, authorizationError: null, protocol: 'TLSv1.3', subject: 'example.com', issuer: "Let's Encrypt", validFrom: '2026-11-01T00:00:00.000Z', validTo: '2027-01-30T00:00:00.000Z', altNames: ['example.com', '*.example.com'] };
  it('describes a healthy certificate', async () => {
    const { res } = await run('check_tls', { host: 'www.example.com' }, { tls: { 'www.example.com': cert } });
    expect(res.text).toMatch(/valid/i);
    expect(res.text).toContain('37 days');
    expect(res.text).toContain("Let's Encrypt");
    expect(res.text).toContain('TLSv1.3');
  });
  it('warns when it expires soon, is not trusted, or does not cover the host', async () => {
    const soon = await run('check_tls', { host: 'example.com' }, { tls: { 'example.com': { ...cert, validTo: '2026-12-30T00:00:00.000Z' } } });
    expect(soon.res.text).toMatch(/expires in 6 days/);
    const bad = await run('check_tls', { host: 'example.com' }, { tls: { 'example.com': { ...cert, authorized: false, authorizationError: 'CERT_HAS_EXPIRED', validTo: '2026-12-01T00:00:00.000Z' } } });
    expect(bad.res.text).toMatch(/not trusted.*CERT_HAS_EXPIRED/i);
    expect(bad.res.text).toMatch(/expired 22 days ago/);
    const other = await run('check_tls', { host: 'shop.other.com' }, { tls: { 'shop.other.com': cert } });
    expect(other.res.text).toMatch(/does not cover shop\.other\.com/);
  });
  it('reports a host that does not answer on 443 without failing', async () => {
    const { res } = await run('check_tls', { host: 'example.com' });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/could not connect|no TLS/i);
  });
  it('refuses private hosts', async () => {
    const { res } = await run('check_tls', { host: '10.0.0.1' });
    expect(res.isError).toBe(true);
  });
});

describe('check_page', () => {
  const page = (head: string) => `<html lang="en"><head>${head}</head><body><h1>Hello</h1></body></html>`;
  it('reports the signals that decide indexing', async () => {
    const routes = [
      route('GET', 'https://example.com/a', html(page('<title>A page</title><meta name="description" content="About A."><link rel="canonical" href="https://example.com/a"><script type="application/ld+json">{"@type":"Article"}</script>'))),
    ];
    const { res } = await run('check_page', { url: 'https://example.com/a' }, { routes });
    expect(res.isError).toBe(false);
    expect(res.text).toContain('Status: 200');
    expect(res.text).toMatch(/Indexable: yes/);
    expect(res.text).toContain('Title (6 characters): A page');
    expect(res.text).toMatch(/Canonical: https:\/\/example\.com\/a \(points to itself\)/);
    expect(res.text).toContain('Structured data: Article');
    expect(res.text).toMatch(/raw HTML/i);
  });
  it('finds noindex in the meta tag and in the header', async () => {
    const meta = await run('check_page', { url: 'https://example.com/a' }, { routes: [route('GET', 'https://example.com/a', html(page('<meta name="robots" content="noindex, follow">')))] });
    expect(meta.res.text).toMatch(/Indexable: no/);
    expect(meta.res.text).toMatch(/noindex.*meta/i);
    const header = await run('check_page', { url: 'https://example.com/a' }, { routes: [route('GET', 'https://example.com/a', html(page(''), { 'x-robots-tag': 'googlebot: noindex' }))] });
    expect(header.res.text).toMatch(/Indexable: no/);
    expect(header.res.text).toMatch(/X-Robots-Tag/);
  });
  it('flags a canonical that points elsewhere, redirects and error statuses', async () => {
    const canon = await run('check_page', { url: 'https://example.com/a' }, { routes: [route('GET', 'https://example.com/a', html(page('<link rel="canonical" href="https://example.com/b">')))] });
    expect(canon.res.text).toMatch(/Indexable: probably not/);
    expect(canon.res.text).toMatch(/canonical points to another URL/i);
    const moved = await run('check_page', { url: 'https://example.com/old' }, { routes: [route('GET', 'https://example.com/old', redirect('https://example.com/a')), route('GET', 'https://example.com/a', html(page('<title>A</title>')))] });
    expect(moved.res.text).toMatch(/redirects to https:\/\/example\.com\/a/);
    const gone = await run('check_page', { url: 'https://example.com/x' }, { routes: [route('GET', 'https://example.com/x', () => new Response('gone', { status: 404, headers: { 'content-type': 'text/html' } }))] });
    expect(gone.res.text).toContain('Status: 404');
    expect(gone.res.text).toMatch(/Indexable: no/);
  });
  it('points out missing basics and hreflang without a self reference', async () => {
    const { res } = await run('check_page', { url: 'https://example.com/a' }, { routes: [route('GET', 'https://example.com/a', html('<html><head><link rel="alternate" hreflang="fr" href="https://example.com/fr/a"></head><body></body></html>'))] });
    expect(res.text).toMatch(/Title: missing/);
    expect(res.text).toMatch(/Canonical: none declared/);
    expect(res.text).toMatch(/no hreflang entry points back to this page/i);
  });
  it('does not analyse a response that is not HTML', async () => {
    const { res } = await run('check_page', { url: 'https://example.com/f.pdf' }, { routes: [route('GET', 'https://example.com/f.pdf', () => new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }))] });
    expect(res.text).toContain('application/pdf');
    expect(res.text).not.toMatch(/Title/);
  });
});

describe('page_speed', () => {
  const psi = {
    loadingExperience: {
      overall_category: 'AVERAGE',
      metrics: {
        LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2900, category: 'AVERAGE' },
        INTERACTION_TO_NEXT_PAINT: { percentile: 180, category: 'FAST' },
        CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 27, category: 'SLOW' },
      },
    },
    lighthouseResult: {
      categories: { performance: { score: 0.62 } },
      audits: {
        'largest-contentful-paint': { displayValue: '3.4 s', numericValue: 3400 },
        'total-blocking-time': { displayValue: '250 ms' },
        'cumulative-layout-shift': { displayValue: '0.31' },
        'unused-javascript': { title: 'Reduce unused JavaScript', score: 0.4, displayValue: 'Est savings of 310 KiB', details: { type: 'opportunity', overallSavingsMs: 900 } },
        'render-blocking': { title: 'Eliminate render-blocking resources', score: 0.5, details: { type: 'opportunity', overallSavingsMs: 300 } },
        'fine-audit': { title: 'Fine', score: 1, details: { type: 'opportunity', overallSavingsMs: 0 } },
      },
    },
  };
  it('reports real-user Core Web Vitals, the lab score and the biggest savings', async () => {
    const { ctx, res } = await run('page_speed', { url: 'https://example.com/' }, { routes: [route('GET', 'pagespeedonline/v5/runPagespeed', psi)], env: { PAGESPEED_API_KEY: 'secret-key-123' } });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/LCP \| 2\.9 s \| needs improvement/);
    expect(res.text).toMatch(/INP \| 180 ms \| good/);
    expect(res.text).toMatch(/CLS \| 0\.27 \| poor/);
    expect(res.text).toMatch(/Core Web Vitals assessment: failed/);
    expect(res.text).toContain('Lab performance score: 62/100');
    expect(res.text.indexOf('Reduce unused JavaScript')).toBeLessThan(res.text.indexOf('Eliminate render-blocking'));
    expect(res.text).not.toContain('Fine');
    const url = ctx.fetch.calls[0]!.url;
    expect(url).toContain('strategy=mobile');
    expect(url).toContain('key=secret-key-123');
    expect(res.text).not.toContain('secret-key-123');
  });
  it('says when Google has no real-user data for the page', async () => {
    const { res } = await run('page_speed', { url: 'https://example.com/' }, { routes: [route('GET', 'runPagespeed', { lighthouseResult: psi.lighthouseResult })] });
    expect(res.text).toMatch(/no real-user data/i);
    expect(res.text).toContain('62/100');
  });
  it('explains a rate limit without leaking the key', async () => {
    const { res } = await run('page_speed', { url: 'https://example.com/' }, { routes: [route('GET', 'runPagespeed', () => Response.json({ error: { message: 'Quota exceeded for key=secret-key-123' } }, { status: 429 }))], env: { PAGESPEED_API_KEY: 'secret-key-123' } });
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain('secret-key-123');
    expect(res.text).toMatch(/PAGESPEED_API_KEY|quota/i);
  });
});
