import { z } from 'zod';
import { withAccount } from '../accounts.js';
import { GscError } from '../errors.js';
import { ok, table } from '../format.js';
import { forgetSites, isDomainProperty, listSites, normalizeSiteUrl, resolveSite, sitePath, type SiteEntry } from '../google/siteurl.js';
import { describeDryRun, guardedWrite } from './guard.js';
import { defineTool, type ToolDef } from './types.js';

const API = 'https://www.googleapis.com/webmasters/v3';
const UNVERIFIED = 'siteUnverifiedUser';

const PERMISSION: Record<string, string> = {
  siteOwner: 'owner',
  siteFullUser: 'full',
  siteRestrictedUser: 'restricted',
  siteUnverifiedUser: 'unverified',
};

export const siteArg = z
  .string()
  .min(1)
  .describe('Search Console property. Exact identifier from list_sites ("sc-domain:example.com" or "https://example.com/"); a bare domain is resolved to the matching property.');

function kind(site: string): string {
  return isDomainProperty(site) ? 'domain' : 'url-prefix';
}

function row(s: SiteEntry): string[] {
  return [s.siteUrl, kind(s.siteUrl), PERMISSION[s.permissionLevel] ?? s.permissionLevel];
}

export const sitesTools: ToolDef[] = [
  defineTool({
    name: 'list_sites',
    title: 'List properties',
    description:
      'Lists every Search Console property the signed-in account can access, with its type (domain or url-prefix) and permission level. Call this first: other tools need the exact property identifier shown here.',
    tier: 'read',
    account: true,
    input: {
      include_unverified: z.boolean().default(false).describe('Also list properties that were added but never verified. They have no data.'),
    },
    handler: async (args, ctx) => {
      const profiles = ctx.auth.profiles();
      const state = await ctx.auth.state();
      const named = (args as { account?: string }).account;
      if (!named && state.mode !== 'service_account' && profiles.length > 1) {
        // Several Google accounts are signed in: show them all, so the model can find a property without guessing the account.
        const rows: Array<{ account: string; entry: SiteEntry }> = [];
        const failures: string[] = [];
        for (const profile of profiles) {
          try {
            for (const entry of await listSites(withAccount(ctx, profile))) rows.push({ account: profile, entry });
          } catch (err) {
            failures.push(`- ${profile}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const hiddenCount = rows.filter((r) => r.entry.permissionLevel === UNVERIFIED).length;
        const visible = (args.include_unverified ? rows : rows.filter((r) => r.entry.permissionLevel !== UNVERIFIED)).sort(
          (a, b) => a.account.localeCompare(b.account) || a.entry.siteUrl.localeCompare(b.entry.siteUrl),
        );
        const out = [
          `${visible.length} ${visible.length === 1 ? 'property' : 'properties'} across ${profiles.length} Google accounts:`,
          '',
          table(['property', 'type', 'permission', 'account'], visible.map((r) => [...row(r.entry), r.account])),
        ];
        const other = visible.find((r) => r.account !== ctx.config.profile)?.account ?? profiles.find((p) => p !== ctx.config.profile);
        out.push('', `The default account is "${ctx.config.profile}". To work on a property of another account, pass its name to the tool, e.g. account: "${other}".`);
        if (!args.include_unverified && hiddenCount > 0) out.push(`${hiddenCount} unverified ${hiddenCount === 1 ? 'property is' : 'properties are'} hidden (include_unverified: true shows them).`);
        if (failures.length > 0) out.push('', 'Accounts that could not be read:', ...failures);
        return ok(out.join('\n'), { sites: visible.map((r) => ({ site: r.entry.siteUrl, type: kind(r.entry.siteUrl), permission: r.entry.permissionLevel, account: r.account })) });
      }
      const all = await listSites(ctx);
      if (all.length === 0) {
        return ok('This account has no Search Console properties. Check auth_status to confirm which account is signed in; a service account must be added to each property under Settings > Users and permissions.');
      }
      const hidden = all.filter((s) => s.permissionLevel === UNVERIFIED).length;
      const shown = (args.include_unverified ? all : all.filter((s) => s.permissionLevel !== UNVERIFIED)).sort((a, b) =>
        a.siteUrl.localeCompare(b.siteUrl),
      );
      const lines = [`${shown.length} ${shown.length === 1 ? 'property' : 'properties'}:`, '', table(['property', 'type', 'permission'], shown.map(row))];
      if (!args.include_unverified && hidden > 0) lines.push('', `${hidden} unverified ${hidden === 1 ? 'property is' : 'properties are'} hidden (include_unverified: true shows them).`);
      return ok(lines.join('\n'), { sites: shown.map((s) => ({ site: s.siteUrl, type: kind(s.siteUrl), permission: s.permissionLevel })) });
    },
  }),
  defineTool({
    name: 'get_site',
    title: 'Property details',
    description: 'Shows the type and permission level of one Search Console property, and confirms the exact identifier to use for it.',
    tier: 'read',
    input: { site: siteArg },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const entry = await ctx.client.request<SiteEntry>({ base: 'webmasters', method: 'GET', path: sitePath(site) });
      const permission = PERMISSION[entry.permissionLevel] ?? entry.permissionLevel;
      const note = isDomainProperty(site)
        ? 'A domain property covers every subdomain and both http and https.'
        : 'A URL-prefix property covers only URLs that start with this exact prefix.';
      return ok(`Property: ${entry.siteUrl}\nType: ${kind(site)}\nPermission: ${permission}\n${note}`, {
        site: entry.siteUrl,
        type: kind(site),
        permission: entry.permissionLevel,
      });
    },
  }),
  defineTool({
    name: 'add_site',
    title: 'Add a property',
    description:
      'Adds a property to the signed-in account\'s Search Console. The property stays unverified, with no data, until ownership is verified (DNS record, HTML file or tag) in Search Console. Supports dry_run.',
    tier: 'destructive',
    account: true,
    input: {
      site_url: z.string().min(1).describe('Property to add: "https://example.com/" for a URL-prefix property or "sc-domain:example.com" for a domain property.'),
      dry_run: z.boolean().default(false).describe('Show the request without sending it.'),
    },
    handler: async (args, ctx) => {
      const site = normalizeSiteUrl(args.site_url);
      const valid = isDomainProperty(site) || /^https?:\/\//.test(site) || site.toLowerCase().startsWith('sc-creator-profile:');
      if (!valid) {
        throw new GscError(
          'INVALID_ARGUMENT',
          `"${args.site_url}" is not a property identifier.`,
          `Use "sc-domain:${site}" for a domain property or "https://${site}/" for a URL-prefix property.`,
        );
      }
      const request = { method: 'PUT', url: `${API}/${sitePath(site)}` };
      const out = await guardedWrite(ctx, {
        tool: 'add_site',
        tier: 'destructive',
        site,
        dryRun: args.dry_run,
        summary: `Add the property ${site} to Search Console.`,
        request,
        run: () => ctx.client.request<void>({ base: 'webmasters', method: 'PUT', path: sitePath(site) }),
      });
      if (out.dryRun) return ok(describeDryRun(out.request));
      forgetSites(ctx);
      return ok(`Added ${site}. It is unverified: verify ownership in Search Console (Settings > Ownership verification) before it collects data.`, { site, added: true });
    },
  }),
  defineTool({
    name: 'delete_site',
    title: 'Delete a property',
    description:
      'Removes a property from the signed-in account\'s Search Console. Its data becomes inaccessible to this account. Requires confirm set to the exact property identifier; use dry_run to preview. Only call this when the person explicitly asked to remove the property.',
    tier: 'destructive',
    input: {
      site: siteArg,
      confirm: z.string().optional().describe('Must equal the exact property identifier being deleted.'),
      dry_run: z.boolean().default(false).describe('Show the request without sending it.'),
    },
    handler: async (args, ctx) => {
      const site = await resolveSite(args.site, ctx);
      const request = { method: 'DELETE', url: `${API}/${sitePath(site)}` };
      const out = await guardedWrite(ctx, {
        tool: 'delete_site',
        tier: 'destructive',
        site,
        dryRun: args.dry_run,
        confirm: args.confirm,
        requireConfirm: site,
        summary: `Remove the property ${site} from Search Console.`,
        request,
        run: () => ctx.client.request<void>({ base: 'webmasters', method: 'DELETE', path: sitePath(site) }),
      });
      if (out.dryRun) return ok(describeDryRun(out.request));
      forgetSites(ctx);
      return ok(`Deleted ${site} from this account's Search Console.`, { site, deleted: true });
    },
  }),
];
