import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { isUnderSite } from '../google/siteurl.js';
import { crawlSitemaps } from '../sitemap/parse.js';
import { indexState, inspectionsLeft, inspectMany, likelyCause } from '../tools/inspection.js';
import { listSitemaps } from '../tools/sitemaps.js';

const NO_STATUS = 'Google returned no index status for this URL.';

interface UrlRow {
  url: string;
  state: string | null;
  coverage: string | null;
  cause: string | null;
  google_canonical: string | null;
  user_canonical: string | null;
  inspected_at: string | null;
  last_error: string | null;
  prev_state: string | null;
  changed_at: string | null;
}

export function isWatching(ctx: Ctx, site: string): boolean {
  return ctx.store.get('SELECT 1 AS x FROM watch_sites WHERE site = ?', site) !== undefined;
}

function watchedCount(ctx: Ctx, site: string): number {
  return ctx.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM watch_urls WHERE site = ?', site)?.n ?? 0;
}

export interface StartResult {
  total: number;
  added: number;
  removed: number;
  /** Already watched, missing from this crawl, but kept because the crawl was incomplete. */
  kept: number;
  outside: number;
  sitemaps: string[];
  problems: string[];
  truncated: boolean;
}

/** Reads the sitemaps and makes their URLs the watch list, keeping what is already known about each. */
export async function startWatch(ctx: Ctx, site: string, sitemaps?: string[]): Promise<StartResult> {
  let roots = sitemaps ?? [];
  if (roots.length === 0) {
    roots = (await listSitemaps(site, ctx)).map((s) => s.path).filter((p): p is string => Boolean(p));
  }
  if (roots.length === 0) {
    throw new GscError(
      'INVALID_ARGUMENT',
      `${site} has no sitemaps submitted in Search Console, so there is no list of URLs to watch.`,
      'Pass the sitemap URLs in the "sitemaps" argument, or submit one with submit_sitemap.',
    );
  }
  const crawl = await crawlSitemaps(ctx, roots);
  const urls = crawl.urls.filter((u) => isUnderSite(u, site));
  if (urls.length === 0) {
    throw new GscError(
      'INVALID_ARGUMENT',
      `No URL of ${site} was found in ${roots.join(', ')}.${crawl.errors.length ? ` Problems: ${crawl.errors.slice(0, 3).join(' · ')}` : ''}`,
      'Check the sitemaps with sitemap_urls.',
    );
  }
  const now = ctx.now().toISOString();
  const wanted = new Set(urls);
  const { added, removed, kept } = ctx.store.tx(() => {
    const existing = new Set(ctx.store.all<{ url: string }>('SELECT url FROM watch_urls WHERE site = ?', site).map((r) => r.url));
    let add = 0;
    let remove = 0;
    let keep = 0;
    for (const url of urls) {
      if (!existing.has(url)) {
        ctx.store.run('INSERT INTO watch_urls (site, url, added_at) VALUES (?, ?, ?)', site, url, now);
        add++;
      }
    }
    for (const url of existing) {
      if (!wanted.has(url)) {
        // One failing sitemap must not wipe the results of the pages it lists.
        if (crawl.incomplete) {
          keep++;
          continue;
        }
        ctx.store.run('DELETE FROM watch_urls WHERE site = ? AND url = ?', site, url);
        remove++;
      }
    }
    ctx.store.run(
      'INSERT INTO watch_sites (site, started_at, sitemaps) VALUES (?, ?, ?) ON CONFLICT(site) DO UPDATE SET sitemaps = excluded.sitemaps',
      site,
      now,
      JSON.stringify(roots),
    );
    return { added: add, removed: remove, kept: keep };
  });
  return { total: urls.length + kept, added, removed, kept, outside: crawl.urls.length - urls.length, sitemaps: roots, problems: crawl.errors, truncated: crawl.truncated };
}

export interface RunResult {
  inspected: number;
  failed: number;
  /** How many had a known status before this run, so a change could be seen. */
  reinspected: number;
  watched: number;
  neverInspected: number;
  entered: string[];
  left: string[];
  stoppedBy: 'quota' | 'rate_limit' | 'time' | null;
  stopMessage?: string;
  quotaLeft: number;
  /** URLs still due in this pass because the budget, quota or time ran out. */
  budget: number;
}

/**
 * Inspects the URLs that were never inspected, then the ones inspected
 * longest ago, and saves each result as it arrives so nothing is lost if
 * the call is cut short.
 */
export async function runWatch(ctx: Ctx, site: string, opts: { budget: number; maxSeconds: number }): Promise<RunResult> {
  if (!isWatching(ctx, site)) {
    throw new GscError('INVALID_ARGUMENT', `${site} is not being watched yet.`, 'Call index_watch_start for this property first.');
  }
  const quota = inspectionsLeft(site, ctx);
  const take = Math.min(opts.budget, quota);
  const due = ctx.store
    .all<{ url: string; inspected_at: string | null }>('SELECT url, inspected_at FROM watch_urls WHERE site = ? ORDER BY inspected_at IS NOT NULL, inspected_at, rowid LIMIT ?', site, take);
  const dueSince = new Map(due.map((r) => [r.url, r.inspected_at]));

  const startedAt = ctx.now().toISOString();
  const runId = ctx.store.run('INSERT INTO watch_runs (site, started_at) VALUES (?, ?)', site, startedAt);
  const entered: string[] = [];
  const left: string[] = [];
  let failed = 0;
  let reinspected = 0;

  const many = await inspectMany(ctx, site, due.map((r) => r.url), {
    // Another run (a scheduled one, say) may have inspected it since this list was made.
    skip: (url) => (ctx.store.get<{ inspected_at: string | null }>('SELECT inspected_at FROM watch_urls WHERE site = ? AND url = ?', site, url)?.inspected_at ?? null) !== dueSince.get(url),
    deadline: ctx.now().getTime() + opts.maxSeconds * 1000,
    onResult: (r) => {
      const ts = ctx.now().toISOString();
      const state = r.summary ? indexState(r.summary) : 'unknown';
      if (!r.summary || state === 'unknown') {
        // Keep the last known status: a failed lookup says nothing about the index.
        failed++;
        ctx.store.run('UPDATE watch_urls SET inspected_at = ?, last_error = ? WHERE site = ? AND url = ?', ts, r.error ?? NO_STATUS, site, r.url);
        return;
      }
      const s = r.summary;
      const old = ctx.store.get<{ state: string | null }>('SELECT state FROM watch_urls WHERE site = ? AND url = ?', site, r.url)?.state ?? null;
      if (old !== null) reinspected++;
      const changed = old !== null && old !== state;
      ctx.store.tx(() => {
        ctx.store.run(
          `UPDATE watch_urls SET inspected_at = ?, state = ?, coverage = ?, cause = ?, verdict = ?, google_canonical = ?, user_canonical = ?,
             canonical_mismatch = ?, last_crawl = ?, last_error = NULL,
             prev_state = CASE WHEN ? THEN state ELSE prev_state END,
             changed_at = CASE WHEN ? THEN ? ELSE changed_at END,
             changed_run = CASE WHEN ? THEN ? ELSE changed_run END
           WHERE site = ? AND url = ?`,
          ts,
          state,
          s.coverageState,
          likelyCause(s),
          s.verdict,
          s.googleCanonical,
          s.userCanonical,
          s.canonicalMismatch ? 1 : 0,
          s.lastCrawlTime,
          changed ? 1 : 0,
          changed ? 1 : 0,
          ts,
          changed ? 1 : 0,
          runId,
          site,
          r.url,
        );
        if (old === null || changed) {
          ctx.store.run('INSERT INTO watch_history (site, url, ts, run_id, state, coverage) VALUES (?, ?, ?, ?, ?, ?)', site, r.url, ts, runId, state, s.coverageState);
        }
      });
      if (changed) (state === 'indexed' ? entered : left).push(r.url);
    },
  });

  ctx.store.run('UPDATE watch_runs SET finished_at = ?, inspected = ?, errors = ? WHERE id = ?', ctx.now().toISOString(), many.results.length, failed, runId);
  const stoppedBy = many.stoppedBy ?? (take < opts.budget && take < watchedCount(ctx, site) ? 'quota' : null);
  return {
    inspected: many.results.length,
    failed,
    reinspected,
    watched: watchedCount(ctx, site),
    neverInspected: ctx.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM watch_urls WHERE site = ? AND inspected_at IS NULL', site)?.n ?? 0,
    entered,
    left,
    stoppedBy,
    ...(many.stopMessage ? { stopMessage: many.stopMessage } : {}),
    quotaLeft: inspectionsLeft(site, ctx),
    budget: opts.budget,
  };
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const bullets = (urls: string[], max = 20) => [...urls.slice(0, max).map((u) => `  - ${u}`), ...(urls.length > max ? [`  …and ${urls.length - max} more`] : [])];

export function describeRun(site: string, r: RunResult): string {
  const lines = [`${site} — index watch`, `Inspected ${r.inspected.toLocaleString('en-US')} of ${plural(r.watched, 'watched URL', 'watched URLs')} in this run.`];
  if (r.failed > 0) lines.push(`${r.failed.toLocaleString('en-US')} could not be inspected (Google returned an error or no status); their last known status is kept.`);
  if (r.left.length > 0) lines.push(`${r.left.length} left the index:`, ...bullets(r.left));
  if (r.entered.length > 0) lines.push(`${r.entered.length} entered the index:`, ...bullets(r.entered));
  if (r.reinspected > 0 && r.left.length === 0 && r.entered.length === 0) lines.push('No page changed between indexed and not indexed among the ones re-inspected.');
  if (r.neverInspected > 0) lines.push(`${r.neverInspected.toLocaleString('en-US')} ${r.neverInspected === 1 ? 'has' : 'have'} never been inspected yet.`);
  if (r.stoppedBy === 'quota') lines.push("Stopped by today's URL inspection quota for this property (2,000 a day, resets at midnight Pacific Time).");
  if (r.stoppedBy === 'rate_limit') lines.push(`Stopped early. ${r.stopMessage ?? 'Google is rate limiting this property.'}`);
  if (r.stoppedBy === 'time') lines.push('Stopped at the time limit for one call; results so far are saved.');
  lines.push(`Inspections left today for this property: ${r.quotaLeft.toLocaleString('en-US')}`);
  lines.push(
    r.neverInspected > 0 && r.quotaLeft > 0
      ? `Next step: ${r.stoppedBy === 'rate_limit' ? 'wait about 15 minutes, then ' : ''}call index_watch_run again to continue, or index_report for what is known so far.`
      : 'Next step: index_report shows the full picture.',
  );
  return lines.join('\n');
}

/** Stops watching. The collected results stay unless `purge` is set. */
export function stopWatch(ctx: Ctx, site: string, purge: boolean): { wasWatching: boolean; urls: number } {
  const wasWatching = isWatching(ctx, site);
  const urls = watchedCount(ctx, site);
  ctx.store.tx(() => {
    ctx.store.run('DELETE FROM watch_sites WHERE site = ?', site);
    if (purge) {
      ctx.store.run('DELETE FROM watch_urls WHERE site = ?', site);
      ctx.store.run('DELETE FROM watch_history WHERE site = ?', site);
      ctx.store.run('DELETE FROM watch_runs WHERE site = ?', site);
    }
  });
  return { wasWatching, urls };
}

export interface Report {
  watched: number;
  inspected: number;
  neverInspected: number;
  indexed: number;
  notIndexed: number;
  failedLast: number;
  reasons: Array<{ coverage: string; count: number; cause: string | null; examples: string[] }>;
  canonicalMismatches: Array<{ url: string; declared: string | null; chosen: string | null }>;
  entered: Array<{ url: string; at: string }>;
  left: Array<{ url: string; at: string; coverage: string | null }>;
  oldestInspection: string | null;
  newestInspection: string | null;
  watching: boolean;
}

/** A cause that holds for every URL in the group; a cause that names one URL's canonical must not stand for all. */
function commonCause(rows: UrlRow[]): string | null {
  const causes = new Set(rows.map((r) => r.cause));
  if (causes.size === 1) return rows[0]!.cause;
  const all = [...causes];
  if (all.every((c) => c?.startsWith('Google indexes a different canonical instead'))) return 'Google indexes a different canonical instead of each of these.';
  return 'Differs by URL; inspect one with inspect_url.';
}

/** The page indexing report, rebuilt from saved inspections. */
export function buildReport(ctx: Ctx, site: string, opts: { examples: number; sinceDays: number }): Report {
  const rows = ctx.store.all<UrlRow>(
    'SELECT url, state, coverage, cause, google_canonical, user_canonical, inspected_at, last_error, prev_state, changed_at FROM watch_urls WHERE site = ? ORDER BY rowid',
    site,
  );
  const known = rows.filter((r) => r.state !== null);
  const notIndexed = known.filter((r) => r.state === 'not indexed');
  const byReason = new Map<string, UrlRow[]>();
  for (const r of notIndexed) {
    const key = r.coverage ?? 'No coverage state given';
    const list = byReason.get(key);
    if (list) list.push(r);
    else byReason.set(key, [r]);
  }
  const since = new Date(ctx.now().getTime() - opts.sinceDays * 86_400_000).toISOString();
  const changed = rows.filter((r) => r.changed_at !== null && r.changed_at >= since).sort((a, b) => (b.changed_at ?? '').localeCompare(a.changed_at ?? ''));
  const inspectedAt = rows.map((r) => r.inspected_at).filter((x): x is string => x !== null).sort();
  const mismatches = ctx.store.all<{ url: string; user_canonical: string | null; google_canonical: string | null }>(
    'SELECT url, user_canonical, google_canonical FROM watch_urls WHERE site = ? AND canonical_mismatch = 1 ORDER BY rowid',
    site,
  );
  return {
    watched: rows.length,
    inspected: rows.filter((r) => r.inspected_at !== null).length,
    neverInspected: rows.filter((r) => r.inspected_at === null).length,
    indexed: known.length - notIndexed.length,
    notIndexed: notIndexed.length,
    failedLast: rows.filter((r) => r.last_error !== null).length,
    reasons: [...byReason.entries()]
      .map(([coverage, list]) => ({ coverage, count: list.length, cause: commonCause(list), examples: list.slice(0, opts.examples).map((r) => r.url) }))
      .sort((a, b) => b.count - a.count || a.coverage.localeCompare(b.coverage)),
    canonicalMismatches: mismatches.map((m) => ({ url: m.url, declared: m.user_canonical, chosen: m.google_canonical })),
    entered: changed.filter((r) => r.state === 'indexed').map((r) => ({ url: r.url, at: r.changed_at! })),
    left: changed.filter((r) => r.state === 'not indexed').map((r) => ({ url: r.url, at: r.changed_at!, coverage: r.coverage })),
    oldestInspection: inspectedAt[0] ?? null,
    newestInspection: inspectedAt[inspectedAt.length - 1] ?? null,
    watching: isWatching(ctx, site),
  };
}

/** URLs that are not indexed for a reason containing `reason` (case-insensitive). */
export function urlsForReason(ctx: Ctx, site: string, reason: string, limit: number): Array<{ url: string; coverage: string | null; inspectedAt: string | null }> {
  return ctx.store
    .all<{ url: string; coverage: string | null; inspected_at: string | null }>(
      "SELECT url, coverage, inspected_at FROM watch_urls WHERE site = ? AND state = 'not indexed' AND LOWER(COALESCE(coverage, '')) LIKE ? ORDER BY rowid LIMIT ?",
      site,
      `%${reason.toLowerCase()}%`,
      limit,
    )
    .map((r) => ({ url: r.url, coverage: r.coverage, inspectedAt: r.inspected_at }));
}
