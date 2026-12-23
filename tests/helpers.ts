import { loadConfig, SCOPE_FULL, SCOPE_READONLY, type Config } from '../src/config.js';
import type { AuthProvider, AuthState } from '../src/google/auth.js';

export interface FakeCall {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}

export interface FakeRoute {
  match: (url: string, init: RequestInit) => boolean;
  respond: (call: FakeCall) => Response;
}

/** A fetch stand-in that answers from a route list and records every call. */
export function fakeFetch(routes: FakeRoute[]): typeof fetch & { calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    let body: unknown = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // keep the raw string
      }
    }
    const call: FakeCall = {
      url,
      method: init.method ?? 'GET',
      body,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
    };
    calls.push(call);
    const route = routes.find((r) => r.match(url, init));
    if (!route) return Response.json({ error: { message: `no fake route for ${call.method} ${url}` } }, { status: 404 });
    return route.respond(call);
  }) as typeof fetch;
  return Object.assign(f, { calls });
}

/** Shorthand route: method plus a substring of the URL. */
export function route(method: string, urlPart: string, respond: FakeRoute['respond'] | unknown): FakeRoute {
  return {
    match: (url, init) => (init.method ?? 'GET') === method && url.includes(urlPart),
    respond: typeof respond === 'function' ? (respond as FakeRoute['respond']) : () => Response.json(respond),
  };
}

export function fakeAuth(overrides: Partial<AuthState> = {}): AuthProvider {
  const state: AuthState = {
    mode: 'oauth',
    profile: 'default',
    grantedScopes: [overrides.canWrite ? SCOPE_FULL : SCOPE_READONLY],
    canWrite: false,
    ...overrides,
  };
  return {
    state: async () => state,
    accessToken: async () => 'test-access-token',
    login: async () => state,
    profiles: () => [state.profile],
  };
}

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ GSC_MCP_HOME: '/tmp/gsc-mcp-test', ...env }, 'linux');
}

/** Resolves with whatever the promise rejected with, for asserting on errors. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function caught(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected the promise to reject, but it resolved');
}
