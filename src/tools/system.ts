import { tierAllowed } from '../config.js';
import type { Ctx } from '../context.js';
import { ok } from '../format.js';
import type { AuthState } from '../google/auth.js';
import { pacificDay } from '../google/ratelimit.js';
import { VERSION } from '../version.js';
import { defineTool, type ToolDef } from './types.js';

export const INSPECT_PER_DAY = 2000;

const SIGN_IN_HELP =
  'Not signed in. Run `gsc-mcp auth` in a terminal (or call auth_login). This needs an OAuth client of type "Desktop app": set GSC_OAUTH_CLIENT_FILE to its JSON. A service account also works: set GSC_SERVICE_ACCOUNT_FILE and add its email to each property in Search Console.';

function describeAuth(state: AuthState): string[] {
  if (state.mode === 'none') return [SIGN_IN_HELP];
  const who = state.mode === 'service_account' ? `service account ${state.email}` : `Google user (profile "${state.profile}")`;
  return [`Signed in as: ${who}`, `Access granted by Google: ${state.canWrite ? 'read and write' : 'read-only'}`];
}

/** Built at registration time so get_capabilities can list what is actually exposed. */
export function systemTools(registered: () => string[]): ToolDef[] {
  return [
    defineTool({
      name: 'get_capabilities',
      title: 'Server capabilities',
      description:
        'Shows what this server can do right now: the signed-in account, whether write and destructive tools are enabled and how to enable them, the tools exposed, and how much of today\'s URL inspection quota each property has used. Call this first when a tool seems to be missing.',
      tier: 'read',
      input: {},
      handler: async (_args, ctx: Ctx) => {
        const state = await ctx.auth.state();
        const { config } = ctx;
        const lines = [`googlesearchconsole-mcp ${VERSION}`, ...describeAuth(state), ''];

        lines.push('Permission tiers:');
        lines.push('- read: on (always)');
        lines.push(
          tierAllowed(config, 'write')
            ? '- write (submit sitemaps): on'
            : '- write (submit sitemaps): off. The server is read-only. Set GSC_ALLOW_WRITE=1 and restart to enable.',
        );
        lines.push(
          tierAllowed(config, 'destructive')
            ? '- destructive (delete sitemaps, add or delete properties): on'
            : '- destructive (delete sitemaps, add or delete properties): off. Set GSC_ALLOW_DESTRUCTIVE=1 and restart to enable.',
        );
        if (config.allowWrite && state.mode !== 'none' && !state.canWrite) {
          lines.push(
            'Warning: write tools are enabled but the stored sign-in is read-only, so they will fail. Run `gsc-mcp auth` again with GSC_ALLOW_WRITE=1 to grant write access.',
          );
        }

        const day = pacificDay(ctx.now());
        const usage = ctx.store.quotaForDay(day).filter((q) => q.bucket.startsWith('inspect:'));
        lines.push('', `URL inspection quota today (${day}, Pacific Time; ${INSPECT_PER_DAY} per property per day):`);
        if (usage.length === 0) lines.push('- nothing used yet');
        for (const q of usage) lines.push(`- ${q.bucket.slice('inspect:'.length)}: ${q.used} / ${INSPECT_PER_DAY}`);

        const tools = registered();
        lines.push('', `Tools (${tools.length}): ${tools.join(', ')}`);
        return ok(lines.join('\n'), {
          version: VERSION,
          auth: state,
          tiers: { read: true, write: config.allowWrite, destructive: config.allowDestructive },
          inspectionQuota: usage.map((q) => ({ site: q.bucket.slice('inspect:'.length), used: q.used, limit: INSPECT_PER_DAY })),
          tools,
        });
      },
    }),
    defineTool({
      name: 'auth_status',
      title: 'Sign-in status',
      description: 'Shows which Google account or service account the server is using, what access it was granted, and the other stored accounts (profiles).',
      tier: 'read',
      account: true,
      input: {},
      handler: async (_args, ctx: Ctx) => {
        const state = await ctx.auth.state();
        const profiles = ctx.auth.profiles();
        const lines = describeAuth(state);
        if (profiles.length > 0) lines.push(`Stored profiles: ${profiles.join(', ')} (pass one as "account" to a tool; GSC_PROFILE sets the default)`);
        return ok(lines.join('\n'), { ...state, profiles });
      },
    }),
    defineTool({
      name: 'auth_login',
      title: 'Sign in with Google',
      description:
        'Starts the Google sign-in flow in the browser on the machine running this server and stores the result for the current profile. Use when auth_status reports no sign-in, or to re-grant access after enabling write tools. Pass a new account name to add another Google account next to the existing ones.',
      tier: 'read',
      account: true,
      input: {},
      handler: async (_args, ctx: Ctx) => {
        const before = await ctx.auth.state();
        if (before.mode === 'service_account') {
          return ok(`Nothing to do: the server uses the service account ${before.email}. Sign-in only applies to Google user accounts.`);
        }
        // Returning the link at once keeps this call short and works when the
        // server cannot open a browser (remote or headless machines).
        const { url, done } = await ctx.auth.beginLogin();
        done.catch(() => undefined);
        return ok(
          [
            `Sign-in started for the account "${ctx.config.profile}". A browser window should have opened on the machine running this server.`,
            'If it did not, ask the person to open this link on that machine (it redirects to 127.0.0.1 there):',
            url,
            '',
            'The link is valid for 5 minutes. After they approve, call auth_status to confirm.',
          ].join('\n'),
          { url },
        );
      },
    }),
  ];
}
