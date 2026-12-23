import path from 'node:path';
import type { Config } from './config.js';
import { createAuth, type AuthProvider } from './google/auth.js';
import { GscClient } from './google/client.js';
import { nodeNet, pinnedFetch, type Net, type SiteFetch } from './net/net.js';
import { Store } from './store.js';

/** Everything a tool may touch. Tools never read process.env themselves. */
export interface Ctx {
  config: Config;
  store: Store;
  auth: AuthProvider;
  client: GscClient;
  /** Sign-in and API client of another stored Google account (profile). The same objects on every call. */
  accounts: (profile: string) => { auth: AuthProvider; client: GscClient };
  /** For fixed services (PageSpeed, autocomplete, DataForSEO). */
  fetch: typeof fetch;
  /** For hosts the model chose. Only safeFetch should call it. */
  siteFetch: SiteFetch;
  /** DNS and TLS, for site checks and for refusing private hosts. */
  net: Net;
  now: () => Date;
  /**
   * Asks the person to approve an action, when the connected client supports
   * prompts. Set per tool call by the server; absent in tests and CLI use.
   */
  askUser?: (message: string) => Promise<'accepted' | 'declined' | 'unsupported'>;
}

export interface CtxDeps {
  store?: Store;
  auth?: AuthProvider;
  /** Builds the sign-in of another profile. Defaults to the real one. */
  authFor?: (profile: string) => AuthProvider;
  fetch?: typeof fetch;
  net?: Net;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export function createCtx(config: Config, deps: CtxDeps = {}): Ctx {
  const doFetch = deps.fetch ?? fetch;
  const auth = deps.auth ?? createAuth(config, { fetch: doFetch });
  const others = new Map<string, { auth: AuthProvider; client: GscClient }>();
  const accounts = (profile: string) => {
    let entry = others.get(profile);
    if (!entry) {
      const other = deps.authFor ? deps.authFor(profile) : createAuth({ ...config, profile }, { fetch: doFetch });
      entry = { auth: other, client: new GscClient({ auth: other, fetch: doFetch, sleep: deps.sleep }) };
      others.set(profile, entry);
    }
    return entry;
  };
  return {
    config,
    store: deps.store ?? new Store(path.join(config.home, 'data.sqlite')),
    auth,
    client: new GscClient({ auth, fetch: doFetch, sleep: deps.sleep }),
    accounts,
    fetch: doFetch,
    siteFetch: deps.fetch ? (url, init) => deps.fetch!(url, { ...init, redirect: 'manual' }) : pinnedFetch,
    net: deps.net ?? nodeNet,
    now: deps.now ?? (() => new Date()),
  };
}
