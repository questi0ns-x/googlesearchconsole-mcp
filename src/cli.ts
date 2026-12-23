#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { createCtx } from './context.js';
import { GscError } from './errors.js';
import { createAuth } from './google/auth.js';
import { createServer } from './server.js';
import { VERSION } from './version.js';

const USAGE = `googlesearchconsole-mcp ${VERSION}
MCP server for Google Search Console.

Usage:
  gsc-mcp                      Start the MCP server on stdio (what AI clients run)
  gsc-mcp auth [--profile p]   Sign in with Google and store the token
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
  if (command !== undefined && command !== 'auth') {
    err(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }

  const env = values.profile ? { ...process.env, GSC_PROFILE: values.profile } : process.env;
  const config = loadConfig(env);

  if (command === 'auth') {
    const state = await createAuth(config).login();
    err(`Signed in (profile "${state.profile}"). Access: ${state.canWrite ? 'read and write' : 'read-only'}.`);
    return 0;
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
