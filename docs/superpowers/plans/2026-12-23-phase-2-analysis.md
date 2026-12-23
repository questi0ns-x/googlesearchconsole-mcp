# Phase 2 — Analysis Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Four read-only tools that turn raw Search Console rows into findings: `compare_periods`, `search_insights`, `ai_performance`, `diagnose_traffic_drop`.

**Architecture:** Pure functions in `src/analysis/*` take `AnalyticsRow[]` and return typed findings; they do no I/O and carry all the thresholds as parameters. Thin tools in `src/tools/*` fetch rows through the existing `runAnalytics`, call the pure functions and format the result. Every number shown is either reported by Google or derived from Google's numbers by arithmetic that the output names.

**Tech Stack:** unchanged from phase 1.

**Spec:** `docs/superpowers/specs/2026-12-23-gsc-mcp-design.md` (sections "Rendimiento" and "Aclaraciones tras la revisión").

## Global Constraints

- All four tools are tier `read`.
- No invented data. No external CTR curve. Any estimate is computed from the property's own rows and labelled as an estimate with its basis.
- Click change is split exactly between impressions and CTR with the midpoint identity `Δclicks = Δimpressions × mean(CTR) + ΔCTR × mean(impressions)`. Position is shown as context only.
- Row queries use one request of at most 25,000 rows per period and dimension. When a result is full, the output says findings cover the top rows by clicks only.
- AI data (`scope: generativeAi`) starts on `2026-05-18`; ranges are clamped to it and the output says so. No query or position for AI rows.
- Tests inject `fetch`; fake routes answer from the request body (dimensions, dates, scope).
- Every task ends with `npm test` and `npm run typecheck` green, one commit, pushed to `main`.

## Review Focus

1. **A property with no or almost no traffic.** Expect: each tool says there is not enough data, not a table of zeros or a division by zero. Tests in every task.
2. **A page or query present in only one period (new or lost).** Expect: shown as new/lost with the other side as 0, not dropped from the comparison. Test in Task 1.
3. **The current period includes provisional days.** Expect: comparisons warn that the latest days undercount, since that alone can look like a drop. Test in Tasks 1 and 4.
4. **Result capped at 25,000 rows.** Expect: the output states the cap and that long-tail items are not ranked. Test in Task 1.
5. **AI range starting before 2026-05-18, or a property with no AI data.** Expect: clamped with a note; "no AI data" explained with the usual reasons. Test in Task 3.

---

### Task 1: Periods, comparison core and `compare_periods`

**Files:** Create `src/analysis/periods.ts`, `src/analysis/compare.ts`, `src/tools/compare.ts`, tests for each.

**Interfaces — Produces:**

```ts
// periods.ts
export interface Period { startDate: string; endDate: string }
export function daysIn(p: Period): number;                       // inclusive
export function previousPeriod(p: Period): Period;               // same length, ending the day before p starts
export function yearBefore(p: Period): Period;                   // shifted back 364 days (keeps weekdays aligned)

// compare.ts
export interface Totals { clicks: number; impressions: number; ctr: number; position: number | null }
export function totalsOf(rows: AnalyticsRow[]): Totals;          // position = impression-weighted mean
export interface Decomposition { clickChange: number; fromImpressions: number; fromCtr: number }
export function decompose(before: Totals, after: Totals): Decomposition;
export interface Mover {
  key: string; status: 'new' | 'lost' | 'both';
  before: Totals; after: Totals; clickChange: number; impressionChange: number; ctrChange: number; positionChange: number | null;
}
export function joinPeriods(before: AnalyticsRow[], after: AnalyticsRow[]): Mover[];   // key = keys.join(' › ')
export async function fetchPeriodRows(ctx: Ctx, base: Omit<AnalyticsQuery,'startDate'|'endDate'|'rowLimit'|'startRow'|'fetchAll'|'maxRows'>, p: Period, rowLimit?: number): Promise<AnalyticsResult>;
```

Tool `compare_periods` params: the shared `analyticsShape`, plus `compare_to` (`previous_period` default | `previous_year` | `custom`), `previous_start`, `previous_end`, `dimension` (`none` | `query` | `page` | `country` | `device`, default `page`), `show` (`all` default | `gains` | `losses`), `limit` (default 20, max 200), `min_impressions` (default 0; applies to the larger of the two periods).

Output: both date ranges; totals table (clicks, impressions, CTR, position; before, after, change, % change); one sentence splitting the click change between impressions and CTR; movers table sorted by absolute click change; notes for provisional days, the 25,000-row cap, and unequal period lengths.

Totals come from a `dimensions: []` request per period (so anonymised queries are included). Movers come from one request per period.

- [ ] **Step 1: Failing tests** — `previousPeriod({2026-12-01..2026-12-28})` is `2026-11-03..2026-11-30`; `yearBefore` shifts by 364 days; `decompose` of (1000 imp, 5% CTR) → (800 imp, 4% CTR) gives `clickChange -18`, `fromImpressions -9`, `fromCtr -9` and the two parts sum to the change; `totalsOf` weights position by impressions and returns `null` when no row has a position; `joinPeriods` marks a key present only after as `new` with `before.clicks 0`, only before as `lost`; tool e2e: totals and movers rendered, `show: 'losses'` hides gains, a full 25,000-row page adds the cap note, a range reaching the last 3 days adds the provisional note, zero impressions in both periods yields "not enough data".
- [ ] **Step 2:** Implement, register, green, commit `feat: add compare_periods with exact click attribution`, push.

### Task 2: `search_insights`

**Files:** Create `src/analysis/insights.ts`, `src/tools/insights.ts`, tests.

**Interfaces — Produces** (pure, rows in, findings out):

```ts
export function strikingDistance(queryRows: AnalyticsRow[], o: { minPosition: number; maxPosition: number; minImpressions: number }): Array<{ query: string; position: number; impressions: number; clicks: number; ctr: number }>;
export function ctrBaseline(queryRows: AnalyticsRow[]): Map<number, number>;   // rounded position 1..10 → pooled CTR, buckets with <500 impressions omitted
export function lowCtr(rows: AnalyticsRow[], baseline: Map<number, number>, o: { minImpressions: number; ratio: number }): Array<{ key: string; position: number; impressions: number; ctr: number; expectedCtr: number; missedClicks: number }>;
export function cannibalization(queryPageRows: AnalyticsRow[], o: { minImpressions: number; minShare: number }): Array<{ query: string; impressions: number; pages: Array<{ page: string; clicks: number; impressions: number; share: number; position: number | null }> }>;
export function contentDecay(periods: AnalyticsRow[][], o: { minClicks: number; minDrop: number }): Array<{ page: string; clicks: number[]; drop: number }>;   // periods oldest → newest, clicks strictly falling
export function contentGaps(queryPageRows: AnalyticsRow[], o: { minImpressions: number; minPosition: number }): Array<{ query: string; impressions: number; position: number; page: string }>;
```

Definitions: striking distance = position 8–20 with at least `min_impressions`, ranked by impressions. Low CTR = position ≤ 10 and CTR below `ratio` (default 0.5) × the property's own pooled CTR at that rounded position; `missedClicks = impressions × (expected − actual)`, labelled an estimate against the site's own average. Cannibalisation = a query where at least two pages each take ≥ `minShare` (default 0.2) of its impressions. Decay = clicks falling across three consecutive equal periods with total drop ≥ `minDrop` (default 0.3). Content gap candidates = queries whose best page ranks beyond position 20 and whose URL path shares no word of four or more letters with the query (a heuristic, labelled as such).

Tool params: `analyticsShape`, `insights` (array of `striking_distance` | `low_ctr` | `cannibalization` | `movers` | `content_decay` | `content_gaps`, default all), `limit` (default 10 per insight), `min_impressions` (default 50), `exclude_queries` (RE2 regex, e.g. brand terms). Fetches only what the selected insights need: query rows, page rows for up to three periods, query+page rows.

- [ ] **Step 1: Failing tests** for each pure function with small hand-computed fixtures, including: baseline bucket below 500 impressions is skipped and rows at that position are not flagged; a query split 90/10 is not cannibalised, 60/40 is; decay requires strictly falling clicks; gap ignores a query whose word appears in the URL slug. Tool e2e: only the requests needed for the chosen insights are made; an empty property returns one "not enough data" line; each section names its definition in one line.
- [ ] **Step 2:** Implement, register, green, commit `feat: add search_insights`, push.

### Task 3: `ai_performance`

**Files:** Create `src/tools/ai.ts`, test.

Params: `site`, dates, `type` (`web` | `webMultimodal` | `discover`), `dimension` (`page` default | `country` | `device` | `date`), `countries`, `devices`, `limit` (default 10), `compare` (default true).

Output: AI totals for the period and the previous one with change; a table by dimension with clicks, impressions, CTR and click change; the property's overall totals for the same period as a separate context line with no ratio; fixed notes — AI Overviews and AI Mode are one combined figure, no queries or positions, an impression means a link was shown.

- [ ] **Step 1: Failing tests:** requests carry `scope: 'generativeAi'`; a start date before `2026-05-18` is clamped and noted, and a range entirely before it is refused with the reason; no rows → explanation listing the three usual reasons; previous period wholly before the start date → comparison skipped with a note.
- [ ] **Step 2:** Implement, register, green, commit `feat: add ai_performance`, push.

### Task 4: `diagnose_traffic_drop`

**Files:** Create `src/analysis/drop.ts`, `src/tools/drop.ts`, tests.

**Interfaces — Produces:**

```ts
export function findOnset(daily: Array<{ date: string; clicks: number }>, baseline: number, o: { threshold: number; minRun: number }): string | null;  // first day of a run of ≥minRun days below baseline×threshold
export function lossShare(movers: Mover[], totalLoss: number, top: number): Array<{ key: string; clickChange: number; share: number }>;
export function concentration(shares: Array<{ share: number }>): 'concentrated' | 'broad';   // top 3 ≥ 0.6 of the loss
```

Tool params: `site`, dates (current period), `compare_to` (`previous_period` | `previous_year`), `type`, `inspect_top` (default 3, max 10), `limit` (default 5).

Steps: daily series for both periods (totals come from summing them); if clicks fell less than 5% say there is no drop and stop; otherwise report the split between impressions and CTR, the onset date if there is one (threshold 0.8, run of 3 days), the top losing pages, queries, countries and devices with each one's share of the loss, whether the loss is concentrated or broad, and the index status of the top losing pages via `inspectUrl`. A closing "Reading" paragraph maps the pattern to the usual causes: impressions down on few pages with index problems → indexing; impressions down broadly with position down → ranking; impressions flat with CTR down → snippet or SERP layout; one device or country → technical or regional.

- [ ] **Step 1: Failing tests:** `findOnset` returns the first day of the run and `null` for a gradual decline; no-drop case makes no breakdown requests and no inspections; `inspect_top: 0` makes no inspection calls; a spent inspection budget is reported without failing the diagnosis; provisional days in the current period are flagged as a possible false drop.
- [ ] **Step 2:** Implement, register, green, commit `feat: add diagnose_traffic_drop`, push.

### Task 5: Docs

- [ ] Update the README tool table and roadmap; save a Brain note; commit `docs: document phase 2 tools`, push.
