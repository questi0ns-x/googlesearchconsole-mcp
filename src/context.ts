import path from 'node:path';
import type { Config } from './config.js';
import { createAuth, type AuthProvider } from './google/auth.js';
import { GscClient } from './google/client.js';
import { nodeNet, type Net } from './net/net.js';
import { Store } from './store.js';

/** Everything a tool may touch. Tools never read process.env themselves. */
export interface Ctx {
  config: Config;
  store: Store;
  auth: AuthProvider;
  client: GscClient;
  /** For non-Google requests (sitemaps, site checks). */
  fetch: typeof fetch;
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
  fetch?: typeof fetch;
  net?: Net;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export function createCtx(config: Config, deps: CtxDeps = {}): Ctx {
  const doFetch = deps.fetch ?? fetch;
  const auth = deps.auth ?? createAuth(config, { fetch: doFetch });
  return {
    config,
    store: deps.store ?? new Store(path.join(config.home, 'data.sqlite')),
    auth,
    client: new GscClient({ auth, fetch: doFetch, sleep: deps.sleep }),
    fetch: doFetch,
    net: deps.net ?? nodeNet,
    now: deps.now ?? (() => new Date()),
  };
}
