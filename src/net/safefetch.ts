import net from 'node:net';
import type { Ctx } from '../context.js';
import { GscError } from '../errors.js';
import { VERSION } from '../version.js';

const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 10;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const USER_AGENT = `googlesearchconsole-mcp/${VERSION} (+https://github.com/questi0ns-x/googlesearchconsole-mcp)`;

function v4Private(ip: string): boolean {
  const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Expands an IPv6 address to eight 16-bit groups. */
function v6Groups(ip: string): number[] {
  let text = ip.split('%')[0]!;
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted[1]!.split('.').map(Number);
    text = text.slice(0, -dotted[1]!.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : new Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0');
  return [...h, ...fill, ...t].map((g) => parseInt(g || '0', 16));
}

/** True for loopback, private, link-local, carrier-NAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return v4Private(ip);
  if (!net.isIPv6(ip)) return true; // not an address at all: never treat as public
  const g = v6Groups(ip);
  const v4At = (i: number) => `${g[i]! >> 8}.${g[i]! & 255}.${g[i + 1]! >> 8}.${g[i + 1]! & 255}`;
  const embedded = () => v4At(6);
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    // ::ffff:a.b.c.d (mapped) and ::a.b.c.d, which also covers :: and ::1
    return v4Private(embedded());
  }
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return v4Private(embedded()); // ::ffff:0:a.b.c.d (translated)
  if (g[0] === 0x2002) return v4Private(v4At(1)); // 6to4
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4Private(embedded()); // NAT64
  const top = g[0]!;
  return (top & 0xfe00) === 0xfc00 || (top & 0xffc0) === 0xfe80 || (top & 0xffc0) === 0xfec0 || (top & 0xff00) === 0xff00;
}

/** Names that only exist inside a machine or a private network. */
export function isInternalName(host: string): boolean {
  const name = host.replace(/\.$/, '');
  return name === 'localhost' || /\.(localhost|local|internal|lan|intranet|corp|home|home\.arpa)$/.test(name);
}

/**
 * Refuses hosts that are, or resolve to, non-public addresses, so a model
 * cannot use this server to reach the operator's internal network. Returns
 * the addresses that were checked: connect to those, not to the name, which
 * could resolve differently a moment later.
 */
export async function assertPublicHost(ctx: Ctx, hostname: string): Promise<string[] | undefined> {
  if (ctx.config.allowPrivateHosts) return undefined;
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const refuse = (why: string) =>
    new GscError(
      'INVALID_ARGUMENT',
      `${host} ${why}, and this server does not contact private or internal addresses.`,
      'Use a public host name. The operator can allow internal hosts with GSC_ALLOW_PRIVATE_HOSTS=1.',
    );
  if (isInternalName(host)) throw refuse('is an internal name');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw refuse('is a private address');
    return [host];
  }
  let addresses: string[];
  try {
    addresses = await ctx.net.lookup(host);
  } catch {
    throw new GscError('INVALID_ARGUMENT', `${host} does not resolve: no DNS address was found for it.`, 'Check the host name.');
  }
  if (addresses.length === 0) throw new GscError('INVALID_ARGUMENT', `${host} does not resolve: no DNS address was found for it.`, 'Check the host name.');
  if (addresses.some(isPrivateAddress)) throw refuse('resolves to a private address');
  return addresses;
}

/** Parses a URL the model supplied, accepting only http and https. */
export function httpUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new GscError('INVALID_ARGUMENT', `"${input}" is not a valid URL.`, 'Pass a full URL starting with https:// or http://.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GscError('INVALID_ARGUMENT', `Only http and https URLs can be fetched, not ${url.protocol}//.`);
  }
  return url;
}

export interface SafeResponse {
  status: number;
  headers: Record<string, string>;
  /** Final URL after redirects. */
  url: string;
  body: string;
  bytes: Uint8Array;
  /** Every request made, in order. */
  chain: Array<{ url: string; status: number }>;
  /** The body was longer than the cap and was cut. */
  truncated: boolean;
}

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  maxBytes?: number;
  /** Follow redirects (default). When false the first response is returned as is. */
  follow?: boolean;
}

async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.length;
  }
  return { bytes, truncated };
}

/**
 * Fetches a URL chosen by the model. Each hop, including redirects, is
 * checked against private addresses before it is requested.
 */
export async function safeFetch(ctx: Ctx, input: string, opts: SafeFetchOptions = {}): Promise<SafeResponse> {
  const chain: SafeResponse['chain'] = [];
  const seen = new Set<string>();
  let url = httpUrl(input);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const addresses = await assertPublicHost(ctx, url.hostname);
    if (seen.has(url.href)) throw new GscError('UPSTREAM', `${input} is stuck in a redirect loop at ${url.href}.`);
    seen.add(url.href);
    let res: Response;
    try {
      res = await ctx.siteFetch(url.href, {
        method: opts.method ?? 'GET',
        headers: { 'user-agent': USER_AGENT, accept: '*/*', ...opts.headers },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }, addresses);
    } catch (err) {
      const reason = err instanceof Error ? (err.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS / 1000} seconds` : err.message) : String(err);
      throw new GscError('UPSTREAM', `Could not fetch ${url.href}: ${reason}.`);
    }
    chain.push({ url: url.href, status: res.status });
    const location = res.headers.get('location');
    if (opts.follow !== false && res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => undefined);
      url = httpUrl(new URL(location, url).href);
      continue;
    }
    let read: Awaited<ReturnType<typeof readCapped>>;
    try {
      read = await readCapped(res, opts.maxBytes ?? DEFAULT_MAX_BYTES);
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new GscError('UPSTREAM', `Could not read ${url.href}: ${timedOut ? `it did not finish within ${TIMEOUT_MS / 1000} seconds` : err instanceof Error ? err.message : String(err)}.`);
    }
    const { bytes, truncated } = read;
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      url: url.href,
      body: new TextDecoder('utf-8').decode(bytes),
      bytes,
      chain,
      truncated,
    };
  }
  throw new GscError('UPSTREAM', `${input} redirects more than ${MAX_REDIRECTS} times.`);
}
