# googlesearchconsole-mcp

An open-source [MCP](https://modelcontextprotocol.io) server that connects any AI client — Claude Desktop, Claude Code, Cursor, VS Code, Windsurf and anything else that speaks MCP over stdio or HTTP — to Google Search Console.

It runs on your machine with your own Google credentials. There are no usage quotas beyond Google's own, and your data and tokens never leave your computer.

> **Status:** all seven planned phases are implemented and covered by an offline test suite. The DataForSEO tools are written against the provider's v3 documentation and have not been run against a live account.

## Tools

| Tool | What it does | Tier |
| --- | --- | --- |
| `list_sites` | Every property the account can access, with type and permission | read |
| `get_site` | Details of one property | read |
| `search_analytics` | Clicks, impressions, CTR and position by query, page, country, device, date, hour or search appearance. Regex and brand/non-brand filters, every search type, AI Overviews + AI Mode scope, automatic paging, client-side sorting | read |
| `compare_periods` | Two date ranges side by side: totals, an exact split of the click change into impressions versus CTR, and the pages, queries, countries or devices that moved most, including new and lost ones | read |
| `search_chart` | A metric over time by day, week or month, as a text chart plus the series as data | read |
| `search_insights` | Striking-distance queries, queries with a CTR far below the site's own average, cannibalisation, rising and falling pages, content decay, content gap candidates — each with its evidence | read |
| `ai_performance` | Clicks and impressions from AI Overviews and AI Mode against the previous period, by page, country, device or day | read |
| `diagnose_traffic_drop` | Size of a drop, impressions versus CTR, the day it started, what lost the most and its share of the loss, index status of the worst pages, and a reading of the likely cause | read |
| `inspect_url` | Index status of a URL: indexed or not and why, last crawl, robots and noindex state, declared vs Google-chosen canonical, sitemaps, rich result issues | read |
| `inspect_urls` | Index status of up to 200 URLs in one call, with counts and likely causes | read |
| `index_watch_start` | Build the list of URLs to monitor from the property's sitemaps | read (local data) |
| `index_watch_run` | Inspect the next batch: never-inspected URLs first, then the stalest | read (local data) |
| `index_report` | The Page indexing report Google has no API for: indexed and not indexed, every reason with examples, canonical conflicts, pages that entered or left the index | read |
| `index_watch_stop` | Stop monitoring; optionally delete the saved results | read (local data) |
| `sitemap_urls` | Download a sitemap or sitemap index and list its URLs and format problems (no sign-in needed) | read |
| `check_page` | Live indexing signals of a URL: status, redirects, noindex (meta and header), canonical, title, description, hreflang, structured data | read |
| `check_robots` | Test paths against robots.txt with Google's matching rules | read |
| `check_redirects` | Every hop of a redirect, plus whether http/https and www/non-www end at one URL | read |
| `check_dns` | DNS records, and whether the Google verification record is present | read |
| `check_tls` | Certificate trust, coverage and expiry | read |
| `page_speed` | Real-user Core Web Vitals and the Lighthouse lab score | read |
| `add_note`, `list_notes`, `delete_note` | Context per property that survives between conversations: brand terms, migration dates, decisions | read (local data) |
| `list_skills`, `read_skill` | Ten SEO playbooks, also offered as MCP prompts and resources | read |
| `keyword_ideas` | Google autocomplete suggestions for a keyword, free; optional volumes from the provider | read |
| `keyword_data`, `serp_results`, `domain_keywords`, `backlinks_overview` | Search volumes, live results, a domain's rankings and backlink counts. Only present with DataForSEO credentials (paid) | read |
| `list_sitemaps` | Submitted sitemaps with status, errors, warnings and URL counts | read |
| `get_sitemap` | Details of one sitemap | read |
| `get_capabilities` | What is enabled, which account is signed in, today's inspection quota | read |
| `auth_status`, `auth_login` | Check or start the Google sign-in, also for a second account | read |
| `submit_sitemap` | Submit or re-submit a sitemap | write |
| `delete_sitemap` | Remove a sitemap submission | destructive |
| `add_site` | Add a property (unverified until you verify it) | destructive |
| `delete_site` | Remove a property from the account | destructive |

Write and destructive tools are not even visible to the AI unless you turn them on. See [Safety](#safety).

## Requirements

- Node.js 22.13 or newer
- A Google account with access to at least one Search Console property
- A Google Cloud project (free) to create credentials in

## Setup

### 1. Create Google credentials

In the [Google Cloud Console](https://console.cloud.google.com/):

1. Create a project, or pick an existing one.
2. Enable the **Google Search Console API** (APIs & Services > Library).
3. Choose one of the two credential types.

**Option A — OAuth (your own Google account).** Best for personal use.

1. APIs & Services > OAuth consent screen: configure it, and add your Google account as a test user.
2. APIs & Services > Credentials > Create credentials > OAuth client ID > **Desktop app**.
3. Download the JSON file and keep it somewhere private, outside any git repository.

**Option B — Service account.** Best for servers and automation.

1. IAM & Admin > Service accounts > Create service account, then create a JSON key for it.
2. In Search Console, open each property > Settings > Users and permissions > Add user, and add the service account's email address.

### 2. Sign in (OAuth only)

```bash
GSC_OAUTH_CLIENT_FILE=/path/to/client_secret.json npx -y github:questi0ns-x/googlesearchconsole-mcp auth
```

On Windows PowerShell:

```powershell
$env:GSC_OAUTH_CLIENT_FILE = 'C:\path\to\client_secret.json'
npx -y github:questi0ns-x/googlesearchconsole-mcp auth
```

A browser window opens for Google's consent screen. The resulting token is stored in the config directory (see [Environment variables](#environment-variables)).

### 3. Add the server to your AI client

Every client below starts the same command; only where you write it changes.

**Claude Code**

```bash
claude mcp add search-console \
  -e GSC_OAUTH_CLIENT_FILE=/path/to/client_secret.json \
  -- npx -y github:questi0ns-x/googlesearchconsole-mcp
```

**Claude Desktop** (`claude_desktop_config.json`), **Cursor** (`~/.cursor/mcp.json`), **Windsurf** (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "search-console": {
      "command": "npx",
      "args": ["-y", "github:questi0ns-x/googlesearchconsole-mcp"],
      "env": {
        "GSC_OAUTH_CLIENT_FILE": "/path/to/client_secret.json"
      }
    }
  }
}
```

**VS Code** (`.vscode/mcp.json`) uses the same block under the key `servers` instead of `mcpServers`.

**Claude Desktop, one file.** Clone the repository, run `npm install && npm run mcpb`, and open the resulting `googlesearchconsole-mcp.mcpb`. The installer asks for the credential file and the permission switches.

**Any other client** that can start a local MCP server: command `npx`, arguments `-y github:questi0ns-x/googlesearchconsole-mcp`, plus the environment variables. For clients that only connect to a URL, see [HTTP mode](#http-mode).

With a service account, replace the variable with `GSC_SERVICE_ACCOUNT_FILE` and skip step 2.

Then ask your AI: *"List my Search Console properties."*

## Several Google accounts

Sign in to each account under its own name:

```bash
gsc-mcp auth                    # the default account
gsc-mcp auth --profile agency   # a second one
```

`list_sites` then shows the properties of every account and which account each belongs to. Tools that work on a property take an `account` argument (`account: "agency"`); without it they use the default account (`GSC_PROFILE`). The AI can also add an account itself with `auth_login`.

## HTTP mode

For clients that connect to a URL instead of starting a program:

```bash
export GSC_MCP_HTTP_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
gsc-mcp --http --port 8787
```

The server answers at `http://127.0.0.1:8787/mcp` (Streamable HTTP). Every request must carry `Authorization: Bearer <token>`; the server refuses to start without a token of at least 16 characters.

- It listens on `127.0.0.1` only unless you pass `--host`. There is no TLS: to reach it from another machine, put an HTTPS reverse proxy in front.
- Anyone with the token can do everything the server is allowed to do with your Search Console account. Keep write tiers off unless you need them.
- Requests whose `Host` or `Origin` header is not this machine are refused, so a web page cannot reach the server through your browser.
- Each request is independent (no sessions). Confirmation prompts are not available over HTTP; deletions rely on the `confirm` argument.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `GSC_OAUTH_CLIENT_FILE` | – | Path to the OAuth desktop client JSON |
| `GSC_OAUTH_CLIENT_JSON` | – | The same JSON, inline (wins over the file) |
| `GSC_SERVICE_ACCOUNT_FILE` | – | Path to a service account key |
| `GSC_SERVICE_ACCOUNT_JSON` | – | The same key, inline (wins over the file) |
| `GSC_ALLOW_WRITE` | off | `1` enables `submit_sitemap` and requests write access from Google |
| `GSC_ALLOW_DESTRUCTIVE` | off | `1` also enables `delete_sitemap`, `add_site`, `delete_site` |
| `GSC_PROFILE` | `default` | Which stored Google sign-in is the default. Run `gsc-mcp auth --profile name` to add one |
| `GSC_DATA_STATE` | `all` | `all` includes the latest provisional days; `final` only settled data |
| `GSC_ALLOW_PRIVATE_HOSTS` | off | Let site checks reach private and loopback addresses |
| `PAGESPEED_API_KEY` | – | Optional key for a higher PageSpeed Insights quota |
| `GSC_MCP_HTTP_TOKEN` | – | Secret for [HTTP mode](#http-mode); required there |
| `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | – | Optional paid provider for [keyword data](#keyword-data) |
| `GSC_MCP_HOME` | see below | Directory for tokens and the local database |

Config directory: `%LOCALAPPDATA%\gsc-mcp` on Windows, `$XDG_CONFIG_HOME/gsc-mcp` or `~/.config/gsc-mcp` elsewhere.

A service account takes precedence over a stored OAuth sign-in when both are configured.

## Safety

- **Read-only by default.** The server asks Google for the read-only scope, and write tools are not registered.
- **Three tiers.** `read` is always on. `GSC_ALLOW_WRITE=1` adds sitemap submission. `GSC_ALLOW_DESTRUCTIVE=1` adds deletions and property changes.
- **Deletions need the exact target.** `delete_site` and `delete_sitemap` refuse to run unless `confirm` equals the exact identifier being deleted. Clients that support MCP prompts also ask you directly.
- **`dry_run`** on every write shows the request without sending it.
- **Audit log.** Every write attempt — previewed, blocked, done or failed — is recorded in the local database.
- **Scopes are never widened silently.** If you enable write tools after signing in read-only, they fail with the exact step to re-authorise, and read tools keep working.
- **Secrets stay local.** Tokens are stored with owner-only permissions and never appear in tool output or logs.
- **No probing of your network.** Tools that fetch a host the AI chose refuse private and loopback addresses (see below).

After enabling write access, run `gsc-mcp auth` again so Google grants the wider scope.

## Playbooks

Ten step-by-step SEO procedures ship with the server. Each says which tools to call, in what order, and what to deliver: `striking-distance`, `cannibalization`, `low-ctr`, `content-decay`, `indexing-audit`, `weekly-report`, `migration-check`, `technical-audit`, `ai-performance`, `monthly-losses`.

Clients that support MCP prompts show them as slash commands or a prompt menu; clients that support resources can attach `gsc-guide://<name>`; any client can ask the model to call `read_skill`.

Notes (`add_note`) are plain text in the local database. The server refuses text that looks like a token or key.

## Site checks and private networks

The `check_*` tools and `sitemap_urls` fetch hosts the AI chooses. To stop a model from using the server to probe your internal network, they refuse `localhost`, private, link-local and other non-public addresses, and re-check every redirect. Set `GSC_ALLOW_PRIVATE_HOSTS=1` to test a staging site on a private address. `PAGESPEED_API_KEY` is optional and raises the PageSpeed Insights quota.

Known limit: the address is checked when the name is resolved, just before the request, and not pinned for the connection itself. A hostile DNS server that changes its answer in between could still point a request at a private address. Do not rely on this check as the only barrier on a machine that holds sensitive internal services.

`check_page` reads the HTML the server sends. It does not run JavaScript, so tags a page adds in the browser are not seen.

## Keyword data

Search Console only knows the queries your site already appeared for. Two additions cover the rest:

- `keyword_ideas` is free: it lists Google's autocomplete suggestions for a keyword. No volumes, and the endpoint is unofficial, so it can change or throttle.
- With `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` set ([DataForSEO](https://dataforseo.com/) API credentials, a paid service billed per request), four more tools appear: `keyword_data`, `serp_results`, `domain_keywords` and `backlinks_overview`. Every answer states what the request cost and which figures are third-party estimates. Without the credentials these tools are not shown to the AI at all.

## Index Watch

Search Console's API does not expose the Page indexing report. This server rebuilds it: `index_watch_start` reads your sitemaps, `index_watch_run` inspects the URLs in batches, and `index_report` summarises what Google said about each.

Google allows 2,000 inspections a day per property, so a large site takes several days for a full pass, and each status is as of that page's own inspection date. An MCP server only runs while a chat client is open, so schedule the batch yourself:

```bash
# cron, daily at 06:00
0 6 * * * GSC_OAUTH_CLIENT_FILE=/path/client.json gsc-mcp watch --site sc-domain:example.com --budget 500
```

On Windows, create a daily Task Scheduler task that runs the same command. Add `--refresh` to re-read the sitemaps first. Results live in the local database; nothing is sent anywhere but Google.

## How the analysis tools stay honest

- Every figure is either reported by Google or computed from Google's figures by arithmetic the output names. No external CTR curves, no made-up search volumes.
- A click change is split exactly: `Δclicks = Δimpressions × mean(CTR) + ΔCTR × mean(impressions)`. Position is shown as context, never given a share.
- "Missed clicks" in the low-CTR insight is an estimate against **your own** average CTR at the same position, and is labelled as such.
- Content gap candidates come from a heuristic and say so.
- Comparisons say from which date figures are provisional (the last three days read low and can look like a drop). With `data_state: "final"`, days Google has not settled yet are missing, so both periods are shortened alike instead of reporting the gap as a drop.
- Too little data means no conclusion: below 50 clicks and 1,000 impressions the tools show Google's figures and stop.
- Comparisons that reach past the 16 months Search Console keeps are refused, because the older period would be incomplete.
- `diagnose_traffic_drop` dates a drop against the same weekday in the earlier period, measures each item's share against all clicks lost (never above 100%), and words its reading as "this pattern fits…", not as a verdict.
- An item missing from a period that hit the row cap is left out instead of being called new or lost.
- Breakdowns use Google's top 25,000 rows by clicks per period and say when that cap was reached.

## What the Search Console API cannot do

Google's public API covers properties, sitemaps, search performance and URL inspection. It has **no** endpoint for requesting indexing of ordinary pages, URL removals, disavowing links, managing users, the links report, or the Page indexing report. This server does not pretend otherwise. The Page indexing report is rebuilt from URL inspections by [Index Watch](#index-watch); backlink counts are only available from a third party (see [Keyword data](#keyword-data)).

Limits set by Google: 2,000 URL inspections per property per day, 25,000 rows per performance request, 16 months of history. AI Overviews and AI Mode data starts on 2026-05-18 and has no queries or positions; brand/non-brand data starts on 2026-02-21.

## Roadmap

All seven planned phases are done: core; analysis; Index Watch; site checks; notes and playbooks; several accounts, HTTP mode, charts and packaging; optional keyword data.

Not done yet: publishing to npm, a signed `.mcpb` release, charts as an interactive widget, and a run of every tool against a property with real traffic.

## Development

```bash
npm install
npm test          # builds, then runs the suite (no network, no real credentials)
npm run typecheck
npm run dev       # run the server from source on stdio
npm run mcpb      # build the one-file bundle for Claude Desktop
```

Design and plans live in `docs/superpowers/`.

## License

MIT
