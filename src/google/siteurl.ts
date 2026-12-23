import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';

export interface SiteEntry {
  siteUrl: string;
  permissionLevel: string;
}

const DOMAIN_PREFIX = 'sc-domain:';
const CACHE_MS = 5 * 60 * 1000;
// Keyed on the store (the server hands each tool call a shallow copy of the context), then on the account.
const cache = new WeakMap<object, Map<string, { at: number; sites: SiteEntry[] }>>();

function cacheOf(ctx: Ctx): Map<string, { at: number; sites: SiteEntry[] }> {
  let map = cache.get(ctx.store);
  if (!map) {
    map = new Map();
    cache.set(ctx.store, map);
  }
  return map;
}

export function isDomainProperty(site: string): boolean {
  return site.startsWith(DOMAIN_PREFIX);
}

/**
 * Canonical spelling of a property identifier. A bare host has no canonical
 * property form, so it comes back as a lowercased host for resolveSite.
 */
export function normalizeSiteUrl(input: string): string {
  const raw = input.trim();
  if (raw.toLowerCase().startsWith(DOMAIN_PREFIX)) {
    const host = raw.slice(DOMAIN_PREFIX.length).trim().toLowerCase().replace(/\/+$/, '').replace(/\.$/, '');
    return `${DOMAIN_PREFIX}${host}`;
  }
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
      return `${url.protocol}//${url.host}${pathname}`;
    } catch {
      return raw;
    }
  }
  return raw.toLowerCase().replace(/\/+$/, '');
}

export function sitePath(site: string): string {
  return `sites/${encodeURIComponent(site)}`;
}

/** Whether a URL belongs to the property, so Google will accept it for that property. */
export function isUnderSite(url: string, site: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (isDomainProperty(site)) {
    const domain = site.slice(DOMAIN_PREFIX.length);
    return parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`);
  }
  return parsed.href.startsWith(site);
}

/** Properties the signed-in account can see. Cached for five minutes per context. */
export async function listSites(ctx: Ctx): Promise<SiteEntry[]> {
  const hit = cacheOf(ctx).get(ctx.config.profile);
  const now = ctx.now().getTime();
  if (hit && now - hit.at < CACHE_MS) return hit.sites;
  const res = await ctx.client.request<{ siteEntry?: SiteEntry[] }>({ base: 'webmasters', method: 'GET', path: 'sites' });
  const sites = res?.siteEntry ?? [];
  cacheOf(ctx).set(ctx.config.profile, { at: now, sites });
  return sites;
}

/** Call after adding or deleting a property. */
export function forgetSites(ctx: Ctx): void {
  cacheOf(ctx).delete(ctx.config.profile);
}

function hostOf(value: string): string | undefined {
  if (isDomainProperty(value)) return value.slice(DOMAIN_PREFIX.length);
  try {
    return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Maps what the caller typed to the exact property identifier the account
 * has. Fixes spelling (case, trailing slash) and expands a bare host; never
 * swaps one property for a different one.
 */
export async function resolveSite(input: string, ctx: Ctx): Promise<string> {
  const sites = await listSites(ctx);
  const ids = sites.map((s) => s.siteUrl);
  if (ids.includes(input)) return input;

  const normalized = normalizeSiteUrl(input);
  if (ids.includes(normalized)) return normalized;

  const isBareHost = !isDomainProperty(normalized) && !/^https?:\/\//i.test(normalized) && !normalized.includes('/');
  if (isBareHost) {
    const bare = normalized.replace(/^www\./, '');
    const candidates = [
      `${DOMAIN_PREFIX}${normalized}`,
      `${DOMAIN_PREFIX}${bare}`,
      `https://${normalized}/`,
      `https://www.${bare}/`,
      `https://${bare}/`,
      `http://${normalized}/`,
      `http://www.${bare}/`,
      `http://${bare}/`,
    ];
    const found = candidates.find((c) => ids.includes(c));
    if (found) return found;
  }

  const host = hostOf(normalized)?.replace(/^www\./, '');
  const related = host ? ids.filter((id) => hostOf(id)?.endsWith(host) || host.endsWith(hostOf(id)?.replace(/^www\./, '') ?? '\0')) : [];
  const shown = (related.length > 0 ? related : ids).slice(0, 10);
  const action =
    ids.length === 0
      ? 'This account has no Search Console properties. Check auth_status to see which account is signed in.'
      : `Use one of these exact identifiers${related.length > 0 ? ' (closest matches)' : ''}: ${shown.join(', ')}${ids.length > shown.length && related.length === 0 ? `, and ${ids.length - shown.length} more (see list_sites)` : ''}`;
  throw new GscError('SITE_NOT_FOUND', `"${input}" is not a Search Console property this account can access.`, action);
}
