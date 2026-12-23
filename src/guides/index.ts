export interface Guide {
  name: string;
  title: string;
  description: string;
  /** Markdown playbook. Tool names appear in backticks. */
  body: string;
}

const RULES = `## Rules
- Report only what the tools returned. If a tool says there is not enough data, say so and stop that step; never fill a gap with an estimate of your own.
- Quote the numbers behind every recommendation (clicks, impressions, position, dates).
- Keep labels the tools use: "estimate", "heuristic", "provisional". Do not turn them into facts.
- Start with \`list_notes\` for the property, and offer to save lasting context (brand terms, migrations, decisions) with \`add_note\`.`;

const guide = (name: string, title: string, description: string, steps: string): Guide => ({ name, title, description, body: `# ${title}\n\n${steps.trim()}\n\n${RULES}\n` });

export const GUIDES: Guide[] = [
  guide(
    'striking-distance',
    'Striking-distance queries',
    'Find queries ranking just off the first page and turn them into a short, prioritised action list.',
    `
Goal: queries at position 8-20 with real demand, where a small ranking gain brings clicks.

1. Run \`search_insights\` with \`insights: ["striking_distance"]\` over the last 28 days. Pass brand terms in \`exclude_queries: "brand|brand name"\` if the notes list them.
2. For the top 10 by impressions, find the page that ranks: \`search_analytics\` with \`dimensions: ["page"]\` and a filter on that query.
3. For each page, run \`check_page\` to read its title, H1 and description. Note whether the query's words appear in them.
4. Group the queries by page: one page ranking 8-20 for several related queries is the best candidate.

Deliver a table: query, position, impressions, ranking page, what the page lacks for that query, and the change to make (title, heading, a section answering the query, internal links from stronger pages). Order by impressions. Say that position is an average over the period and can hide day-to-day movement.
`,
  ),
  guide(
    'cannibalization',
    'Keyword cannibalisation',
    'Find queries where several pages of the site share impressions, and decide for each whether to merge, differentiate or leave alone.',
    `
Goal: queries where two or more pages split the impressions.

1. Run \`search_insights\` with \`insights: ["cannibalization"]\`.
2. For each query, compare the pages with \`search_analytics\` (\`dimensions: ["page", "date"]\`, filter on the query): do they alternate day by day, or appear together?
3. Read each page with \`check_page\` (title, H1, canonical). Check whether one canonicalises to the other already.
4. Decide per query:
   - Same intent, one page clearly stronger: merge the weaker into it and redirect (confirm the redirect later with \`check_redirects\`).
   - Different intent (for example a guide and a product page): keep both and make titles and headings distinct.
   - Both shown together in one result: this is not a problem; say so and leave it.

Deliver one line per query with the evidence (share of impressions and position per page) and the decision. The data shows the split, not the reason: state which case you believe it is and why.
`,
  ),
  guide(
    'low-ctr',
    'Low CTR on the first page',
    'Find first-page queries that are clicked far less than the site\'s own average at that position, and propose title and snippet fixes.',
    `
Goal: queries on the first page that earn fewer clicks than they should.

1. Run \`search_insights\` with \`insights: ["low_ctr"]\`. Exclude brand queries with \`exclude_queries: "brand"\`: they inflate the average at positions 1-2.
2. For the top results by estimated missed clicks, find the ranking page with \`search_analytics\` (\`dimensions: ["page"]\`, filter on the query).
3. Run \`check_page\` on each page: title and description length, and whether they answer the query.
4. Consider causes that a better title cannot fix: an AI Overview or ads above the result (check \`ai_performance\` for the page), a query whose intent the page does not match, or a position average that mixes very different days.

Deliver: query, position, CTR against the site's average, the current title and description, and a rewritten title (under 60 characters) and description (under 155). Present "missed clicks" as an estimate against the site's own average, never as a forecast.
`,
  ),
  guide(
    'content-decay',
    'Content decay',
    'Find pages losing clicks period after period and decide which to refresh, merge or retire.',
    `
Goal: pages whose clicks fell in each of the last three periods.

1. Run \`search_insights\` with \`insights: ["content_decay", "movers"]\`.
2. For each decaying page, run \`compare_periods\` with a page filter and \`dimension: "query"\` to see which queries it lost, and whether the loss is impressions (ranking or demand) or CTR.
3. Run \`inspect_url\` on the page: is it still indexed, when was it last crawled, did Google choose another canonical?
4. Run \`check_page\` for the live state: status, noindex, canonical.
5. Classify: outdated content (refresh and update the date only if the content really changed), demand gone (seasonal or a topic that faded: leave it), overtaken by a newer page of the same site (merge), or a technical cause (fix that first).

Deliver a table: page, clicks per period, main lost queries, cause, action. Warn that the last three days are provisional and can make a decline look worse.
`,
  ),
  guide(
    'indexing-audit',
    'Indexing audit',
    'Rebuild the Page indexing report for a property and explain why pages are not indexed, with the fix for each reason.',
    `
Goal: know which pages Google has indexed, which it has not, and why.

1. If the property is not watched yet, run \`index_watch_start\`. Then run \`index_watch_run\` until the batch you can afford today is done (2,000 inspections a day per property).
2. Run \`index_report\`. If it says the picture is partial, say how many URLs are still to inspect and continue with what exists.
3. For each reason, list its URLs with \`index_report\` and \`reason: "..."\`, then check two or three live with \`check_page\` and \`check_robots\`.
4. Map each reason to an action:
   - Excluded by noindex / blocked by robots.txt: intended or a mistake? If a mistake, remove the block.
   - Crawled or discovered, currently not indexed: a quality or priority signal. Improve or merge thin pages, link to them internally, and remove ones not worth indexing from the sitemap.
   - Duplicate, Google chose a different canonical: make the declared canonical, internal links and sitemap agree.
   - Not found (404), server error (5xx), redirect error: fix the response or drop the URL from the sitemap.
5. Compare the sitemap with reality using \`sitemap_urls\`: URLs that redirect or return errors should not be listed.

Deliver: totals, each reason with count, example URLs, cause and action, ordered by URLs affected. State that the report covers sitemap URLs only and that each status carries its own inspection date.
`,
  ),
  guide(
    'weekly-report',
    'Weekly SEO report',
    'A short weekly summary: what changed, why, and what to do this week.',
    `
Goal: a report someone can read in two minutes.

1. Run \`compare_periods\` for the last 7 settled days against the 7 before (end the range four days ago so no provisional day is included). Use \`dimension: "page"\`.
2. Run it again with \`dimension: "query"\`.
3. Run \`ai_performance\` for the same range.
4. Run \`index_report\` if the property is watched, for pages that entered or left the index.
5. If clicks fell by more than 5%, run \`diagnose_traffic_drop\` for the same ranges.

Deliver, in this order: (a) one sentence with clicks, impressions, CTR and position against the previous week; (b) how much of the click change came from impressions and how much from CTR; (c) top three pages and queries up and down; (d) AI Overviews and AI Mode clicks and impressions; (e) indexing changes; (f) at most three actions for this week, each tied to a number above. With under 50 clicks a week, say the week is too small to read and compare 28 days instead.
`,
  ),
  guide(
    'migration-check',
    'Site migration checks',
    'Verify a domain, protocol or URL-structure migration before and after launch.',
    `
Goal: confirm that old URLs lead to the right new ones and that Google can crawl and index the new site.

Before launch
1. Export the URLs that matter: \`search_analytics\` with \`dimensions: ["page"]\`, \`fetch_all: true\`, over 16 months. These are the URLs with search traffic; every one needs a destination.
2. Save the old sitemap's URLs with \`sitemap_urls\`.

After launch
3. For a sample of the top old URLs, run \`check_redirects\`: each should reach its new equivalent in one 301 hop (not the home page, not a chain, not a 302).
4. Run \`check_robots\` on the new site: nothing needed is blocked, and a staging "Disallow: /" was not carried over.
5. Run \`check_page\` on key new pages: status 200, no noindex left from staging, canonical pointing to the new URL.
6. Run \`check_tls\` and \`check_dns\` for the new host.
7. Run \`list_sitemaps\` and \`sitemap_urls\` for the new property: the sitemap lists new URLs only.
8. Run \`inspect_urls\` on the top new URLs over the following days, and \`search_chart\` weekly on the old property and on the new one: clicks should move from one to the other.

Deliver a checklist with pass or fail per item and the URLs that fail. Save the migration date with \`add_note\`: later drops must be read against it.
`,
  ),
  guide(
    'technical-audit',
    'Technical SEO audit',
    'A structured technical check of a site: reachability, crawling, indexing signals, sitemaps and speed.',
    `
Goal: find technical causes that stop pages from being crawled, indexed or ranked.

1. Reachability: \`check_dns\`, \`check_tls\` and \`check_redirects\` on the home page (http, https, www and non-www must end at one URL).
2. Crawling: \`check_robots\` for Googlebot against the main sections.
3. Sitemaps: \`list_sitemaps\` for errors and warnings as Google sees them, then \`sitemap_urls\` for format problems.
4. Templates: \`check_page\` on one page of each type (home, category, product or article, a paginated or filtered URL). Look for stray noindex, canonicals pointing elsewhere, missing titles, broken hreflang and invalid structured data.
5. Indexing: \`index_report\` if the property is watched, otherwise \`inspect_urls\` on the same sample.
6. Speed: \`page_speed\` on the home page and one page per template, mobile. Judge on real-user data when Google has it.

Deliver findings ordered by impact: what blocks indexing first, then what wastes crawling, then what slows the site. For each: evidence, affected URLs or templates, and the fix. Say which checks read raw HTML and therefore cannot see tags added by JavaScript.
`,
  ),
  guide(
    'ai-performance',
    'Performance in AI Overviews and AI Mode',
    'Understand how often the site is cited in Google\'s AI answers, which pages earn the citations, and what that means for clicks.',
    `
Goal: measure the site's presence in AI Overviews and AI Mode.

1. Run \`ai_performance\` for the last 28 days with \`dimension: "page"\`.
2. Run it with \`dimension: "date"\` and \`compare: false\` to see the trend, and with \`dimension: "country"\`.
3. For the pages cited most, compare their overall performance: \`compare_periods\` with a page filter. A page can gain AI impressions while losing classic clicks.
4. Run \`check_page\` on the most cited pages and on comparable pages that are not cited: note differences in title, H1 and structured data. A difference is an observation to test, not proof of why a page is cited.

Deliver: AI clicks and impressions with the change, the pages behind them, pages that stopped being cited, and how AI CTR compares with the site's overall CTR. State the limits plainly: Google reports no queries and no position for AI results, combines AI Overviews with AI Mode, and has data only from 2026-05-18. Do not guess which searches triggered the citations.
`,
  ),
  guide(
    'monthly-losses',
    'Explain last month\'s losses',
    'Explain where last month\'s lost clicks went: which pages, queries, countries and devices, since when, and the likely kind of cause.',
    `
Goal: a defensible explanation of a monthly decline.

1. Run \`diagnose_traffic_drop\` for the last full calendar month against the month before, using \`compare_to: "custom"\` with ranges of equal length (trim the longer month). Then run it again with \`compare_to: "previous_year"\` over the same dates to separate a seasonal dip from a real loss.
2. If the tool reports no significant drop, say so and stop.
3. For the pages with the largest share of the loss, run \`compare_periods\` with a page filter and \`dimension: "query"\`.
4. For pages reported as not indexed, run \`check_page\` and \`check_robots\` to find the live cause.
5. Check \`list_notes\` for changes made on or near the start date the tool reports (a migration, a redesign, removed content).

Deliver: the size of the loss; the split between impressions and CTR; since which day clicks stayed low; the pages, queries, countries and devices with their share of the clicks lost; index status of the worst pages; and the tool's reading, kept as "this pattern fits…". Finish with the checks that would confirm or rule out each candidate cause. Do not name a Google update as the cause unless the timing and a site-wide pattern both support it, and say it is an inference.
`,
  ),
];

export function findGuide(name: string): Guide | undefined {
  return GUIDES.find((g) => g.name === name.trim().toLowerCase());
}

/** The text a client sends as the user's message when it runs a guide as a prompt. */
export function promptText(guide: Guide, site: string | undefined): string {
  const who = site?.trim()
    ? `Property: ${site.trim()}`
    : 'No property was given: call `list_sites`, and ask which property to work on if there is more than one.';
  return `${who}\n\nFollow this playbook using the Search Console tools.\n\n${guide.body}`;
}
