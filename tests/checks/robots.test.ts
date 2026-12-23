import { describe, expect, it } from 'vitest';
import { matchRobots, parseRobots } from '../../src/checks/robots.js';

const FILE = `
# comment
User-agent: *
Disallow: /private/
Allow: /private/press/
Disallow: /*.pdf$
Disallow: /search

User-agent: Googlebot
User-agent: Bingbot
Disallow: /no-google/
Allow: /

User-agent: googlebot-news
Disallow: /

Sitemap: https://example.com/sitemap.xml
sitemap: https://example.com/news.xml
Crawl-delay: 5
`;

describe('parseRobots', () => {
  const r = parseRobots(FILE);
  it('reads groups, shared user-agent lines and sitemaps', () => {
    expect(r.groups.map((g) => g.agents)).toEqual([['*'], ['googlebot', 'bingbot'], ['googlebot-news']]);
    expect(r.sitemaps).toEqual(['https://example.com/sitemap.xml', 'https://example.com/news.xml']);
  });
  it('ignores empty disallow lines and unknown directives', () => {
    const open = parseRobots('User-agent: *\nDisallow:\nNoindex: /x\n');
    expect(open.groups[0]!.rules).toEqual([]);
  });
});

describe('matchRobots', () => {
  const r = parseRobots(FILE);
  const allowed = (agent: string, path: string) => matchRobots(r, agent, path).allowed;
  it('uses the most specific group for the crawler, not the wildcard group as well', () => {
    expect(allowed('Googlebot', '/private/x')).toBe(true); // only the Googlebot group applies
    expect(allowed('Googlebot', '/no-google/x')).toBe(false);
    expect(allowed('Googlebot-News', '/anything')).toBe(false);
    expect(allowed('Googlebot-Image', '/no-google/x')).toBe(false); // falls back to googlebot
    expect(allowed('DuckDuckBot', '/private/x')).toBe(false);
  });
  it('lets the longest matching rule win, and allow win a tie', () => {
    expect(allowed('SomeBot', '/private/press/release')).toBe(true);
    expect(allowed('SomeBot', '/private/other')).toBe(false);
    const tie = parseRobots('User-agent: *\nDisallow: /page\nAllow: /page\n');
    expect(matchRobots(tie, 'x', '/page').allowed).toBe(true);
  });
  it('supports * and $ in patterns', () => {
    expect(allowed('SomeBot', '/files/report.pdf')).toBe(false);
    expect(allowed('SomeBot', '/files/report.pdf?download=1')).toBe(true);
    expect(allowed('SomeBot', '/search?q=x')).toBe(false);
  });
  it('names the rule that decided', () => {
    expect(matchRobots(r, 'SomeBot', '/private/x')).toEqual({ allowed: false, rule: 'Disallow: /private/', group: '*' });
    expect(matchRobots(r, 'SomeBot', '/open')).toEqual({ allowed: true, rule: null, group: '*' });
    expect(matchRobots(parseRobots(''), 'SomeBot', '/x')).toEqual({ allowed: true, rule: null, group: null });
  });
});
