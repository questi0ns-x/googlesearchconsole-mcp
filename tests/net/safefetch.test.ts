import { describe, expect, it } from 'vitest';
import { isPrivateAddress, safeFetch } from '../../src/net/safefetch.js';
import { caught, route, testCtx } from '../helpers.js';

describe('isPrivateAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:10.0.0.1', '::'])(
    'treats %s as private',
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700::1111', '::ffff:8.8.8.8'])('treats %s as public', (ip) =>
    expect(isPrivateAddress(ip)).toBe(false),
  );
});

describe('safeFetch', () => {
  it('fetches a public page and returns status, headers and body', async () => {
    const ctx = testCtx({ routes: [route('GET', 'https://example.com/a', () => new Response('hello', { headers: { 'content-type': 'text/plain' } }))] });
    const res = await safeFetch(ctx, 'https://example.com/a');
    expect(res).toMatchObject({ status: 200, body: 'hello', url: 'https://example.com/a', truncated: false });
    expect(res.headers['content-type']).toBe('text/plain');
    expect(res.chain).toEqual([{ url: 'https://example.com/a', status: 200 }]);
  });

  it('refuses a host that resolves to a private address, without fetching', async () => {
    const ctx = testCtx({ hosts: { 'intranet.example.com': ['10.0.0.5'] } });
    const err = await caught(safeFetch(ctx, 'http://intranet.example.com/'));
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(err.message).toMatch(/private|internal/i);
    expect(ctx.fetch.calls).toHaveLength(0);
  });

  it('refuses literal private IPs, localhost and non-http schemes', async () => {
    const ctx = testCtx();
    for (const url of ['http://127.0.0.1:8080/', 'http://localhost/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'file:///etc/passwd', 'ftp://example.com/']) {
      expect((await caught(safeFetch(ctx, url))).code).toBe('INVALID_ARGUMENT');
    }
    expect(ctx.fetch.calls).toHaveLength(0);
  });

  it('checks every redirect hop and refuses one that leads inside', async () => {
    const ctx = testCtx({
      hosts: { 'evil.example.com': ['203.0.113.9'], 'inside.example.com': ['192.168.0.10'] },
      routes: [route('GET', 'https://evil.example.com/', () => new Response(null, { status: 302, headers: { location: 'http://inside.example.com/admin' } }))],
    });
    const err = await caught(safeFetch(ctx, 'https://evil.example.com/'));
    expect(err.code).toBe('INVALID_ARGUMENT');
    expect(ctx.fetch.calls.map((c) => c.url)).toEqual(['https://evil.example.com/']);
  });

  it('follows redirects and records the chain', async () => {
    const ctx = testCtx({
      routes: [
        route('GET', 'http://example.com/old', () => new Response(null, { status: 301, headers: { location: '/new' } })),
        route('GET', 'http://example.com/new', () => new Response('done')),
      ],
    });
    const res = await safeFetch(ctx, 'http://example.com/old');
    expect(res.url).toBe('http://example.com/new');
    expect(res.chain).toEqual([
      { url: 'http://example.com/old', status: 301 },
      { url: 'http://example.com/new', status: 200 },
    ]);
  });

  it('stops a redirect loop', async () => {
    const ctx = testCtx({ routes: [route('GET', 'https://example.com/loop', () => new Response(null, { status: 302, headers: { location: '/loop' } }))] });
    expect((await caught(safeFetch(ctx, 'https://example.com/loop'))).message).toMatch(/redirect/i);
  });

  it('allows private hosts when the operator enabled them', async () => {
    const ctx = testCtx({ env: { GSC_ALLOW_PRIVATE_HOSTS: '1' }, routes: [route('GET', 'http://127.0.0.1:3000/', () => new Response('dev'))] });
    expect((await safeFetch(ctx, 'http://127.0.0.1:3000/')).body).toBe('dev');
  });

  it('cuts a body that is too large and says so', async () => {
    const ctx = testCtx({ routes: [route('GET', 'https://example.com/big', () => new Response('x'.repeat(5000)))] });
    const res = await safeFetch(ctx, 'https://example.com/big', { maxBytes: 1000 });
    expect(res.body).toHaveLength(1000);
    expect(res.truncated).toBe(true);
  });

  it('does not follow redirects when asked not to', async () => {
    const ctx = testCtx({ routes: [route('GET', 'https://example.com/r', () => new Response(null, { status: 301, headers: { location: 'https://example.com/t' } }))] });
    const res = await safeFetch(ctx, 'https://example.com/r', { follow: false });
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('https://example.com/t');
  });
});
