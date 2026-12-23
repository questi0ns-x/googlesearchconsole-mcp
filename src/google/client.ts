import { GscError } from '../errors.js';
import type { AuthProvider } from './auth.js';
import { RateLimiter } from './ratelimit.js';

const BASES = {
  webmasters: 'https://www.googleapis.com/webmasters/v3',
  searchconsole: 'https://searchconsole.googleapis.com/v1',
} as const;

const MAX_ATTEMPTS = 4;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_UPSTREAM_TEXT = 200;

export interface RequestOptions {
  base: keyof typeof BASES;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  query?: Record<string, string>;
  /** Rate-limit bucket, usually the site URL. */
  limitKey?: string;
  perMinute?: number;
}

export interface GscClientDeps {
  auth: AuthProvider;
  fetch?: typeof fetch;
  limiter?: RateLimiter;
  sleep?: (ms: number) => Promise<void>;
}

function googleMessage(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string };
    if (typeof parsed.error === 'string') return parsed.error;
    if (parsed.error && typeof parsed.error.message === 'string') return parsed.error.message;
  } catch {
    // not JSON
  }
  return undefined;
}

function toError(status: number, text: string): GscError {
  const message = googleMessage(text);
  switch (status) {
    case 400:
      return new GscError('INVALID_ARGUMENT', `Google rejected the request: ${message ?? 'bad request'}`);
    case 401:
      return new GscError(
        'NOT_AUTHENTICATED',
        'Google did not accept the credentials.',
        'Run `gsc-mcp auth` (or the auth_login tool) to sign in again.',
      );
    case 403:
      if (message && /insufficient.*scope|scope/i.test(message)) {
        return new GscError(
          'FORBIDDEN',
          'The current sign-in is read-only and this action needs write access.',
          'Start the server with GSC_ALLOW_WRITE=1 and run `gsc-mcp auth` again to grant write access.',
        );
      }
      return new GscError(
        'FORBIDDEN',
        `Google denied access: ${message ?? 'forbidden'}`,
        'Check that this Google account (or service account email) is listed under Settings > Users and permissions for the property in Search Console.',
      );
    case 404:
      return new GscError(
        'SITE_NOT_FOUND',
        `Google could not find that resource: ${message ?? 'not found'}`,
        'Run list_sites to see the exact property identifiers this account can use.',
      );
    case 429:
      // Google uses 429 for several limits. Only its own message tells the daily one apart.
      if (message && /per day|daily/i.test(message)) {
        return new GscError('QUOTA_EXCEEDED', `Google says a daily quota is used up: ${message}`, 'Daily quotas reset at midnight Pacific Time.');
      }
      return new GscError(
        'RATE_LIMITED',
        `Google is rate limiting this property: ${message ?? 'too many requests'}`,
        'Wait about 15 minutes before retrying, and narrow the date range or drop the page/query grouping.',
      );
    default: {
      // Only Google's own JSON message is safe to show; an HTML error page is not.
      const snippet = (message ?? '').slice(0, MAX_UPSTREAM_TEXT);
      return new GscError('UPSTREAM', `Google returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`, 'Try again shortly.');
    }
  }
}

export class GscClient {
  private readonly auth: AuthProvider;
  private readonly doFetch: typeof fetch;
  private readonly limiter: RateLimiter;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(deps: GscClientDeps) {
    this.auth = deps.auth;
    this.doFetch = deps.fetch ?? fetch;
    this.limiter = deps.limiter ?? new RateLimiter();
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async request<T>(opts: RequestOptions): Promise<T> {
    const url = new URL(`${BASES[opts.base]}/${opts.path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);

    let lastError: GscError | undefined;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (opts.limitKey && opts.perMinute) await this.limiter.take(opts.limitKey, opts.perMinute);
      const token = await this.auth.accessToken();

      let res: Response;
      try {
        res = await this.doFetch(url.toString(), {
          method: opts.method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
      } catch {
        lastError = new GscError('UPSTREAM', 'Could not reach Google (network error).', 'Check the connection and try again.');
        if (attempt < MAX_ATTEMPTS) await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }

      const text = await res.text();
      if (res.ok) {
        if (!text) return undefined as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new GscError('UPSTREAM', `Google returned a response that is not JSON (HTTP ${res.status}).`, 'Try again shortly.');
        }
      }

      lastError = toError(res.status, text);
      if (!RETRY_STATUS.has(res.status) || attempt === MAX_ATTEMPTS) throw lastError;

      const retryAfter = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : 1000 * 2 ** (attempt - 1);
      await this.sleep(wait);
    }
    throw lastError ?? new GscError('UPSTREAM', 'Request failed.');
  }
}
