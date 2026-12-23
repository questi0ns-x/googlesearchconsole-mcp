import { describe, expect, it } from 'vitest';
import { extractHead } from '../../src/checks/html.js';
import { matchRobots, parseRobots } from '../../src/checks/robots.js';
import { parseSitemap } from '../../src/sitemap/parse.js';

/** These parsers run on whatever a stranger's server sends, on the thread that serves every other request. */
const BUDGET_MS = 1500;
const timed = (fn: () => unknown) => {
  const start = performance.now();
  fn();
  return performance.now() - start;
};
const MB = 1024 * 1024;
const fill = (unit: string, bytes = 2 * MB) => unit.repeat(Math.ceil(bytes / unit.length));

describe('parsers stay linear on hostile input', () => {
  it.each(['<!--', '<h1>', '<title>', '<script>', '<script type="application/ld+json">', '<a "', '<a x="', '<', '<h1><', '<meta ', '<svg>', '<h1>&', '<meta name=robots content="noindex,"', '<html lang='])('html: repeated %s', (unit) => {
    expect(timed(() => extractHead(fill(unit), 'https://example.com/'))).toBeLessThan(BUDGET_MS);
  });
  it.each(['<url>', '<url ', '<url><loc>', '<url><loc><![CDATA[', '<!--', '<url></url>', '<url><loc>&#x41;', '<urlx>'])('sitemap: repeated %s', (unit) => {
    expect(timed(() => parseSitemap(`<urlset>${fill(unit)}`))).toBeLessThan(BUDGET_MS);
  });
  it('robots: many wildcards', () => {
    const r = parseRobots(`User-agent: *\nDisallow: /${'*a'.repeat(200)}*b\nDisallow: /${'*'.repeat(5000)}b$`);
    expect(timed(() => matchRobots(r, 'Googlebot', `/${'a'.repeat(5000)}`))).toBeLessThan(200);
  });
});

describe('messy HTML', () => {
  const head = (inner: string, body = '') => extractHead(`<html><head>${inner}</head><body>${body}</body></html>`, 'https://example.com/a');
  it('ignores tags inside scripts, styles, templates, noscript and textareas', () => {
    const h = head(`<script>var t = '<meta name="robots" content="noindex">';</script><style>/* <link rel="canonical" href="/x"> */</style><noscript><meta name="robots" content="noindex"></noscript>`, '<template><meta name="robots" content="noindex"></template><textarea><meta name="robots" content="noindex"></textarea>');
    expect(h.robots).toEqual([]);
    expect(h.canonicals).toEqual([]);
  });
  it('keeps ">" inside quoted attributes', () => {
    expect(head('<meta name="description" content="a > b, more text">').description).toBe('a > b, more text');
  });
  it('separates a canonical in the body, which Google ignores', () => {
    const h = head('<title>T</title>', '<div><link rel="canonical" href="https://spam.example/"></div>');
    expect(h.canonicals).toEqual([]);
    expect(h.bodyCanonicals).toEqual(['https://spam.example/']);
  });
  it('treats an element that cannot be in the head as the start of the body, as browsers do', () => {
    const h = head('<title>T</title><img src="x.png"><link rel="canonical" href="/late">');
    expect(h.canonicals).toEqual([]);
    expect(h.bodyCanonicals).toEqual(['https://example.com/late']);
  });
  it('still honours a robots meta in the body', () => {
    expect(head('', '<meta name="robots" content="noindex">').robots).toEqual([{ agent: 'robots', content: 'noindex' }]);
  });
  it('resolves against <base href> and does not take an svg title for the page title', () => {
    const h = extractHead('<html><head><base href="https://cdn.example.com/x/"><link rel="canonical" href="b"></head><body><svg><title>icon</title></svg></body></html>', 'https://example.com/a');
    expect(h.canonicals).toEqual(['https://cdn.example.com/x/b']);
    expect(h.title).toBeNull();
  });
  it('reads unquoted attributes and uppercase closers', () => {
    const h = extractHead('<HTML LANG=es><HEAD><TITLE>Hola</TITLE><LINK REL=canonical HREF=/a></HEAD><BODY><H1>Uno</H1></BODY></HTML>', 'https://example.com/');
    expect(h).toMatchObject({ lang: 'es', title: 'Hola', canonicals: ['https://example.com/a'], h1: ['Uno'] });
  });
});

describe('robots.txt as Google reads it', () => {
  const verdict = (file: string, path: string, agent = 'Googlebot') => matchRobots(parseRobots(file), agent, path);
  it('matches non-ASCII and percent-encoded rules in either form', () => {
    expect(verdict('User-agent: *\nDisallow: /café', '/caf%C3%A9').allowed).toBe(false);
    expect(verdict('User-agent: *\nDisallow: /caf%c3%a9', '/caf%C3%A9').allowed).toBe(false);
    expect(verdict('User-agent: *\nDisallow: /a%3cd', '/a%3Cd').allowed).toBe(false);
    expect(verdict('User-agent: *\nDisallow: /foo/%62%61%7A', '/foo/baz').allowed).toBe(false);
    expect(verdict('User-agent: *\nDisallow: /café', '/caf%C3%A9').rule).toBe('Disallow: /café');
  });
  it('cuts a version off the user-agent line', () => {
    expect(verdict('User-agent: *\nAllow: /\nUser-agent: Googlebot/2.1\nDisallow: /x', '/x')).toMatchObject({ allowed: false, group: 'googlebot' });
  });
  it('does not apply a group whose name is only the start of a word', () => {
    expect(verdict('User-agent: Goo\nDisallow: /', '/').allowed).toBe(true);
    expect(verdict('User-agent: Googlebot\nDisallow: /', '/', 'Googlebot-Image').allowed).toBe(false);
  });
  it('merges several groups for the same crawler', () => {
    const f = 'User-agent: Googlebot\nDisallow: /a\nUser-agent: *\nDisallow: /c\nUser-agent: Googlebot\nDisallow: /b';
    expect([verdict(f, '/a').allowed, verdict(f, '/b').allowed, verdict(f, '/c').allowed]).toEqual([false, false, true]);
  });
  it('anchors $ at the end, also after a wildcard', () => {
    const f = 'User-agent: *\nDisallow: /*.pdf$\nDisallow: /exact$';
    expect([verdict(f, '/a.pdf').allowed, verdict(f, '/a.pdf.pdf').allowed, verdict(f, '/a.pdf?x').allowed, verdict(f, '/exact').allowed, verdict(f, '/exact/x').allowed]).toEqual([false, false, true, false, true]);
  });
});

describe('sitemap edge cases', () => {
  it('survives an invalid character reference', () => {
    expect(parseSitemap('<urlset><url><loc>https://example.com/&#x110000;</loc></url></urlset>').locs).toHaveLength(1);
  });
  it('reads a sitemap whose elements carry a namespace prefix', () => {
    expect(parseSitemap('<sm:urlset xmlns:sm="x"><sm:url><sm:loc>https://example.com/a</sm:loc></sm:url></sm:urlset>')).toMatchObject({ kind: 'urlset', locs: ['https://example.com/a'] });
  });
  it('ignores commented-out entries', () => {
    expect(parseSitemap('<urlset><!-- <url><loc>https://example.com/old</loc></url> --><url><loc>https://example.com/a</loc></url></urlset>').locs).toEqual(['https://example.com/a']);
  });
  it('says when a file is cut off in the middle', () => {
    const p = parseSitemap('<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://exam');
    expect(p.locs).toEqual(['https://example.com/a']);
    expect(p.errors.join()).toMatch(/cut off/i);
  });
});
