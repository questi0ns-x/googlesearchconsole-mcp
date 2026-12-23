import { describe, expect, it } from 'vitest';
import { GscClient } from '../../src/google/client.js';
import { pacificDay, RateLimiter } from '../../src/google/ratelimit.js';
import { caught, fakeAuth, fakeFetch } from '../helpers.js';

function sequence(responses: Array<() => Response>) {
  let i = 0;
  return fakeFetch([{ match: () => true, respond: () => responses[Math.min(i++, responses.length - 1)]!() }]);
}

function client(fetch: typeof globalThis.fetch) {
  const sleeps: number[] = [];
  const c = new GscClient({ auth: fakeAuth(), fetch, sleep: async (ms) => void sleeps.push(ms) });
  return { c, sleeps };
}

describe('GscClient', () => {
  it('sends the bearer token and a JSON body to the right base', async () => {
    const fetch = sequence([() => Response.json({ rows: [] })]);
    const { c } = client(fetch);
    const out = await c.request({ base: 'webmasters', method: 'POST', path: 'sites/x/searchAnalytics/query', body: { a: 1 } });
    expect(out).toEqual({ rows: [] });
    const call = fetch.calls[0]!;
    expect(call.url).toBe('https://www.googleapis.com/webmasters/v3/sites/x/searchAnalytics/query');
    expect(call.headers.authorization).toBe('Bearer test-access-token');
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.body).toEqual({ a: 1 });
  });

  it('uses the searchconsole base and query parameters', async () => {
    const fetch = sequence([() => Response.json({})]);
    const { c } = client(fetch);
    await c.request({ base: 'searchconsole', method: 'GET', path: 'x', query: { sitemapIndex: 'https://a/b' } });
    expect(fetch.calls[0]!.url).toBe('https://searchconsole.googleapis.com/v1/x?sitemapIndex=https%3A%2F%2Fa%2Fb');
  });

  it('retries transient failures with growing waits', async () => {
    const fetch = sequence([
      () => new Response('busy', { status: 503 }),
      () => new Response('busy', { status: 503 }),
      () => Response.json({ ok: true }),
    ]);
    const { c, sleeps } = client(fetch);
    expect(await c.request({ base: 'webmasters', method: 'GET', path: 'sites' })).toEqual({ ok: true });
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('honours Retry-After', async () => {
    const fetch = sequence([
      () => new Response('', { status: 429, headers: { 'retry-after': '7' } }),
      () => Response.json({}),
    ]);
    const { c, sleeps } = client(fetch);
    await c.request({ base: 'webmasters', method: 'GET', path: 'sites' });
    expect(sleeps).toEqual([7000]);
  });

  it('gives up on persistent 429 with a rate-limit error', async () => {
    const fetch = sequence([() => Response.json({ error: { message: 'Quota exceeded' } }, { status: 429 })]);
    const { c } = client(fetch);
    const err = await caught(c.request({ base: 'webmasters', method: 'GET', path: 'sites' }));
    expect(err.code).toBe('RATE_LIMITED');
    expect(fetch.calls).toHaveLength(4);
  });

  it('does not retry permission errors and says how to fix them', async () => {
    const fetch = sequence([
      () => Response.json({ error: { message: "User does not have sufficient permission for site 'x'." } }, { status: 403 }),
    ]);
    const { c } = client(fetch);
    const err = await caught(c.request({ base: 'webmasters', method: 'GET', path: 'sites/x' }));
    expect(err.code).toBe('FORBIDDEN');
    expect(err.action).toMatch(/Users and permissions/);
    expect(fetch.calls).toHaveLength(1);
  });

  it('points at re-authentication when the scope is too narrow', async () => {
    const fetch = sequence([
      () => Response.json({ error: { message: 'Request had insufficient authentication scopes.' } }, { status: 403 }),
    ]);
    const { c } = client(fetch);
    const err = await caught(c.request({ base: 'webmasters', method: 'PUT', path: 'sites/x' }));
    expect(err.code).toBe('FORBIDDEN');
    expect(err.action).toContain('GSC_ALLOW_WRITE=1');
    expect(err.action).toContain('gsc-mcp auth');
  });

  it('maps 401, 404 and 400', async () => {
    for (const [status, code] of [
      [401, 'NOT_AUTHENTICATED'],
      [404, 'SITE_NOT_FOUND'],
      [400, 'INVALID_ARGUMENT'],
    ] as const) {
      const fetch = sequence([() => Response.json({ error: { message: 'Bad thing happened' } }, { status })]);
      const err = await caught(client(fetch).c.request({ base: 'webmasters', method: 'GET', path: 'p' }));
      expect(err.code).toBe(code);
      expect(fetch.calls).toHaveLength(1);
    }
  });

  it('keeps Google\'s explanation on a bad request', async () => {
    const fetch = sequence([() => Response.json({ error: { message: 'Invalid value at startDate' } }, { status: 400 })]);
    const err = await caught(client(fetch).c.request({ base: 'webmasters', method: 'POST', path: 'p' }));
    expect(err.message).toContain('Invalid value at startDate');
  });

  it('bounds the message for an HTML error page', async () => {
    const fetch = sequence([() => new Response(`<html>${'x'.repeat(5000)}</html>`, { status: 502 })]);
    const err = await caught(client(fetch).c.request({ base: 'webmasters', method: 'GET', path: 'p' }));
    expect(err.code).toBe('UPSTREAM');
    expect(err.message).toContain('502');
    expect(err.message.length).toBeLessThan(320);
    expect(fetch.calls).toHaveLength(4);
  });

  it('wraps a network failure', async () => {
    const failing = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const err = await caught(client(failing).c.request({ base: 'webmasters', method: 'GET', path: 'p' }));
    expect(err.code).toBe('UPSTREAM');
  });

  it('returns undefined for an empty success', async () => {
    const fetch = sequence([() => new Response(null, { status: 204 })]);
    expect(await client(fetch).c.request({ base: 'webmasters', method: 'DELETE', path: 'p' })).toBeUndefined();
  });
});

describe('RateLimiter', () => {
  it('makes the call over the per-minute limit wait for the window', async () => {
    let t = 0;
    const limiter = new RateLimiter(
      () => t,
      async (ms) => {
        t += ms;
      },
    );
    await limiter.take('site', 2);
    t += 1000;
    await limiter.take('site', 2);
    expect(t).toBe(1000);
    await limiter.take('site', 2);
    expect(t).toBe(60_000);
    await limiter.take('other', 2);
    expect(t).toBe(60_000);
  });
});

describe('pacificDay', () => {
  it('uses the Pacific calendar date', () => {
    expect(pacificDay(new Date('2026-12-23T07:30:00Z'))).toBe('2026-12-22');
    expect(pacificDay(new Date('2026-12-23T08:30:00Z'))).toBe('2026-12-23');
  });
});

describe('error bodies', () => {
  it('never puts HTML markup in the message', async () => {
    const fetch = sequence([() => new Response('<!DOCTYPE html><html lang=en><title>Error 502</title>', { status: 502 })]);
    const err = await caught(client(fetch).c.request({ base: 'webmasters', method: 'GET', path: 'p' }));
    expect(err.code).toBe('UPSTREAM');
    expect(err.message).toContain('502');
    expect(err.message).not.toMatch(/[<>]/);
  });
});
