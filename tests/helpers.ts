import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, SCOPE_FULL, SCOPE_READONLY, type Config } from '../src/config.js';
import { createCtx, type Ctx } from '../src/context.js';
import type { Net, TlsInfo } from '../src/net/net.js';
import type { AuthProvider, AuthState } from '../src/google/auth.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import type { ToolDef } from '../src/tools/types.js';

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

/** Shorthand route: method plus a substring of the URL. A non-function reply is sent as JSON. */
export function route(method: string, urlPart: string, respond: FakeRoute['respond'] | unknown): FakeRoute {
  return {
    match: (url, init) => (init.method ?? 'GET') === method && url.includes(urlPart),
    respond: typeof respond === 'function' ? (respond as FakeRoute['respond']) : () => Response.json(respond),
  };
}

export function fakeAuth(overrides: Partial<AuthState> = {}, stored?: string[]): AuthProvider {
  const state: AuthState = {
    mode: 'oauth',
    profile: 'default',
    grantedScopes: [overrides.canWrite ? SCOPE_FULL : SCOPE_READONLY],
    canWrite: false,
    ...overrides,
  };
  return {
    state: async () => state,
    accessToken: async () => (state.profile === 'default' ? 'test-access-token' : `test-access-token-${state.profile}`),
    login: async () => state,
    beginLogin: async () => ({ url: 'https://accounts.google.com/o/oauth2/v2/auth?fake=1', done: new Promise<AuthState>(() => undefined) }),
    profiles: () => stored ?? [state.profile],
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

export interface TestCtxOptions {
  env?: Record<string, string>;
  routes?: FakeRoute[];
  auth?: Partial<AuthState>;
  now?: Date;
  /** Addresses per host name. Unlisted hosts resolve to a public address. */
  hosts?: Record<string, string[]>;
  /** DNS records as `${host} ${TYPE}`. */
  dns?: Record<string, unknown[]>;
  tls?: Record<string, TlsInfo | Error>;
  /** Stored Google accounts. Each gets its own fake sign-in and access token. */
  profiles?: string[];
}

export function fakeNet(opts: Pick<TestCtxOptions, 'hosts' | 'dns' | 'tls'> = {}): Net {
  return {
    lookup: async (host) => opts.hosts?.[host] ?? ['93.184.216.34'],
    resolve: async (host, type) => opts.dns?.[`${host} ${type}`] ?? [],
    tls: async (host) => {
      const info = opts.tls?.[host];
      if (!info) throw new Error(`connect ECONNREFUSED ${host}`);
      if (info instanceof Error) throw info;
      return info;
    },
  };
}

export type TestCtx = Ctx & { fetch: ReturnType<typeof fakeFetch> };

/** A context wired to an in-memory store, fake auth and a fake fetch. */
export function testCtx(opts: TestCtxOptions = {}): TestCtx {
  const config = testConfig(opts.env);
  const fetch = fakeFetch(opts.routes ?? []);
  const ctx = createCtx(config, {
    store: new Store(':memory:'),
    auth: fakeAuth({ canWrite: config.allowWrite, ...opts.auth }, opts.profiles),
    authFor: (profile) => fakeAuth({ canWrite: config.allowWrite, ...opts.auth, profile }, opts.profiles),
    fetch,
    net: fakeNet(opts),
    now: () => opts.now ?? new Date('2026-12-23T20:00:00Z'),
    sleep: async () => undefined,
  });
  return ctx as TestCtx;
}

/** Calls that used a given HTTP method, for asserting nothing was written. */
export function callsOf(ctx: TestCtx, method: string): FakeCall[] {
  return ctx.fetch.calls.filter((c) => c.method === method);
}

export interface ConnectOptions {
  /** When set, the client supports confirmation prompts and answers this way. */
  elicit?: 'accept' | 'decline' | 'throw';
}

/** Connects an MCP client to a server built from the context. */
export async function connect(ctx: Ctx, tools?: ToolDef[], opts: ConnectOptions = {}): Promise<Client> {
  const server = createServer(ctx, tools);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'test-client', version: '0.0.0' },
    { capabilities: opts.elicit ? { elicitation: {} } : {} },
  );
  if (opts.elicit) {
    const action = opts.elicit;
    client.setRequestHandler(ElicitRequestSchema, async () => {
      if (action === 'throw') throw new Error('prompt UI crashed');
      return { action, content: {} };
    });
  }
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

/** Calls a tool and returns its text plus the error flag. */
export async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean; data: unknown }> {
  const res = (await client.callTool({ name, arguments: args })) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    structuredContent?: unknown;
  };
  const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
  return { text, isError: res.isError === true, data: res.structuredContent };
}

export interface AnalyticsBody {
  startDate: string;
  endDate: string;
  dimensions: string[];
  type: string;
  scope?: string;
  rowLimit: number;
  startRow: number;
  dimensionFilterGroups?: unknown;
}

/** One Search Analytics row as Google returns it. Position is omitted when not given. */
export function gscRow(keys: string[], clicks: number, impressions: number, position?: number) {
  return { keys, clicks, impressions, ctr: impressions ? clicks / impressions : 0, ...(position === undefined ? {} : { position }) };
}

/** Fake Search Analytics endpoint that answers from the request body. */
export function analyticsRoute(rows: (body: AnalyticsBody) => unknown[] | Record<string, unknown>): FakeRoute {
  return route('POST', '/searchAnalytics/query', (c: FakeCall) => {
    const out = rows(c.body as AnalyticsBody);
    return Response.json(Array.isArray(out) ? { rows: out } : out);
  });
}

export const EXAMPLE_SITES = route('GET', '/webmasters/v3/sites', {
  siteEntry: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }],
});

/** Bodies of the Search Analytics requests made so far. */
export function analyticsBodies(ctx: TestCtx): AnalyticsBody[] {
  return ctx.fetch.calls.filter((c) => c.url.includes('/searchAnalytics/query')).map((c) => c.body as AnalyticsBody);
}

export type FakeIndexState = 'indexed' | 'noindex' | 'crawled' | 'canonical' | 'unknown' | 'error';

const INSPECTIONS: Record<Exclude<FakeIndexState, 'error'>, unknown> = {
  indexed: { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', indexingState: 'INDEXING_ALLOWED', robotsTxtState: 'ALLOWED', pageFetchState: 'SUCCESSFUL', lastCrawlTime: '2026-12-20T10:00:00Z' } },
  noindex: { indexStatusResult: { verdict: 'NEUTRAL', coverageState: "Excluded by 'noindex' tag", indexingState: 'BLOCKED_BY_META_TAG', robotsTxtState: 'ALLOWED', pageFetchState: 'SUCCESSFUL' } },
  crawled: { indexStatusResult: { verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed', indexingState: 'INDEXING_ALLOWED', robotsTxtState: 'ALLOWED', pageFetchState: 'SUCCESSFUL' } },
  canonical: { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', googleCanonical: 'https://example.com/other', userCanonical: 'https://example.com/declared' } },
  unknown: {},
};

/** Fake URL inspection endpoint. `states` is read on every call, so a test can change it between runs. */
export function inspectRoute(states: Record<string, FakeIndexState>, fallback: FakeIndexState = 'indexed'): FakeRoute {
  return route('POST', 'index:inspect', (c: FakeCall) => {
    const state = states[(c.body as { inspectionUrl: string }).inspectionUrl] ?? fallback;
    if (state === 'error') return Response.json({ error: { message: 'Invalid URL' } }, { status: 400 });
    return Response.json({ inspectionResult: INSPECTIONS[state] });
  });
}

export function inspectionCalls(ctx: TestCtx): string[] {
  return ctx.fetch.calls.filter((c) => c.url.includes('index:inspect')).map((c) => (c.body as { inspectionUrl: string }).inspectionUrl);
}

/** A property with one submitted sitemap that lists the given URLs. */
export function sitemapRoutes(urls: () => string[]): FakeRoute[] {
  return [
    route('GET', '/sitemaps', { sitemap: [{ path: 'https://example.com/sitemap.xml' }] }),
    route('GET', 'https://example.com/sitemap.xml', () => new Response(`<urlset>${urls().map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`)),
  ];
}
