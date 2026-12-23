#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { createCtx } from './context.js';
import { GscError } from './errors.js';
import { createAuth } from './google/auth.js';
import { resolveSite } from './google/siteurl.js';
import { startHttp } from './http.js';
import { describeRun, isWatching, runWatch, startWatch } from './watch/watch.js';
import { createServer } from './server.js';
import { VERSION } from './version.js';

const USAGE = `googlesearchconsole-mcp ${VERSION}
MCP server for Google Search Console.

Usage:
  gsc-mcp                      Start the MCP server on stdio (what AI clients run)
  gsc-mcp --http [--port 8787] [--host 127.0.0.1]
                               Serve over HTTP at /mcp instead (needs GSC_MCP_HTTP_TOKEN)
  gsc-mcp auth [--profile p]   Sign in with Google and store the token
  gsc-mcp watch --site <property> [--budget 500] [--refresh]
                               Inspect the next batch of watched URLs (for cron or Task Scheduler)
  gsc-mcp --version
  gsc-mcp --help

Credentials (one of):
  GSC_OAUTH_CLIENT_FILE        Path to an OAuth "Desktop app" client JSON (then run: gsc-mcp auth)
  GSC_OAUTH_CLIENT_JSON        Same, as inline JSON
  GSC_SERVICE_ACCOUNT_FILE     Path to a service account key JSON
  GSC_SERVICE_ACCOUNT_JSON     Same, as inline JSON

Options:
  GSC_ALLOW_WRITE=1            Enable submit_sitemap (requests write access)
  GSC_ALLOW_DESTRUCTIVE=1      Also enable delete_sitemap, add_site, delete_site
  GSC_PROFILE                  Named Google account to use (default: "default")
  GSC_DATA_STATE               "all" (default, includes fresh data) or "final"
  GSC_ALLOW_PRIVATE_HOSTS=1    Let site checks reach private and loopback addresses
  PAGESPEED_API_KEY            Optional key for a higher PageSpeed Insights quota
  DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD
                               Optional paid provider: adds search volumes, live results, backlinks
  GSC_MCP_HTTP_TOKEN           Secret that HTTP clients send as "Authorization: Bearer <token>"
  GSC_MCP_HOME                 Where tokens and the local database live
`;

function err(line: string): void {
  process.stderr.write(`${line}\n`);
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
        profile: { type: 'string' },
        site: { type: 'string' },
        budget: { type: 'string' },
        refresh: { type: 'boolean' },
        http: { type: 'boolean' },
        port: { type: 'string' },
        host: { type: 'string' },
      },
    });
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const command = positionals[0];
  if (command !== undefined && command !== 'auth' && command !== 'watch') {
    err(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }

  let budget = 500;
  if (command === 'watch') {
    if (!values.site) {
      err('watch needs --site <property>, for example: gsc-mcp watch --site sc-domain:example.com');
      return 2;
    }
    if (values.budget !== undefined) {
      budget = Number(values.budget);
      if (!Number.isInteger(budget) || budget < 1 || budget > 2000) {
        err('--budget must be a whole number between 1 and 2000 (Google allows 2000 inspections a day per property).');
        return 2;
      }
    }
  }

  let port = 8787;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      err('--port must be a whole number between 0 and 65535.');
      return 2;
    }
  }

  const env = values.profile ? { ...process.env, GSC_PROFILE: values.profile } : process.env;
  const config = loadConfig(env);

  if (command === 'watch') {
    const ctx = createCtx(config);
    try {
      const site = await resolveSite(values.site!, ctx);
      if (values.refresh || !isWatching(ctx, site)) {
        const started = await startWatch(ctx, site);
        err(`Watch list: ${started.total} URLs (${started.added} added, ${started.removed} removed${started.kept ? `, ${started.kept} kept because a sitemap could not be read` : ''}).`);
      }
      // No chat client is waiting here, so the budget is the only bound.
      const result = await runWatch(ctx, site, { budget, maxSeconds: 6 * 60 * 60 });
      process.stdout.write(`${describeRun(site, result)}\n`);
      return 0;
    } finally {
      ctx.store.close();
    }
  }

  if (command === 'auth') {
    const state = await createAuth(config).login();
    err(`Signed in (profile "${state.profile}"). Access: ${state.canWrite ? 'read and write' : 'read-only'}.`);
    return 0;
  }

  if (values.http) {
    const host = values.host ?? '127.0.0.1';
    const handle = await startHttp(createCtx(config), { port, host, token: config.httpToken, log: err });
    err(`googlesearchconsole-mcp ${VERSION} listening on ${handle.url}`);
    err('Clients must send the header "Authorization: Bearer <GSC_MCP_HTTP_TOKEN>".');
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
      err('Warning: this address is reachable from other machines and the connection is not encrypted. Put an HTTPS reverse proxy in front of it.');
    }
    return -1;
  }

  const server = createServer(createCtx(config));
  await server.connect(new StdioServerTransport());
  // Keep running until the client closes the pipe.
  return -1;
}

main().then(
  (code) => {
    // Set the code and let Node exit on its own: process.exit() here can
    // race with handles that are still closing (seen on Windows after sign-in).
    if (code >= 0) process.exitCode = code;
  },
  (e: unknown) => {
    if (e instanceof GscError) err(e.action ? `${e.message}\n${e.action}` : e.message);
    else err(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
