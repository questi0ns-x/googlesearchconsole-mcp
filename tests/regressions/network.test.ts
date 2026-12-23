import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pinnedFetch } from '../../src/net/net.js';
import { isPrivateAddress, safeFetch } from '../../src/net/safefetch.js';
import { startHttp } from '../../src/http.js';
import { call, connect, route, testCtx } from '../helpers.js';

let server: http.Server;
let port = 0;
const seen: http.IncomingMessage[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push(req);
    if (req.url === '/gzip') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'x-robots-tag': ['noindex', 'nofollow'] });
      res.end(gzipSync('compressed body'));
    } else if (req.url === '/none') {
      res.writeHead(204);
      res.end();
    } else if (req.url === '/slow') {
      res.writeHead(200);
      res.write('start');
    } else if (req.url === '/endless') {
      res.writeHead(200);
      const t = setInterval(() => res.write('x'.repeat(65536)), 1);
      res.on('close', () => clearInterval(t));
    } else {
      res.writeHead(302, { location: '/gzip' });
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe('pinnedFetch', () => {
  it('connects to the vetted address, whatever the name would resolve to now', async () => {
    const res = await pinnedFetch(`http://name-that-does-not-exist.invalid:${port}/gzip`, {}, ['127.0.0.1']);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('compressed body');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(seen.at(-1)!.headers.host).toBe(`name-that-does-not-exist.invalid:${port}`);
  });
  it('does not follow redirects and copes with an empty answer', async () => {
    expect((await pinnedFetch(`http://h.invalid:${port}/r`, {}, ['127.0.0.1'])).headers.get('location')).toBe('/gzip');
    expect((await pinnedFetch(`http://h.invalid:${port}/none`, {}, ['127.0.0.1'])).status).toBe(204);
  });
  it('times out while the body is still coming', async () => {
    const res = await pinnedFetch(`http://h.invalid:${port}/slow`, { signal: AbortSignal.timeout(200) }, ['127.0.0.1']);
    await expect(res.text()).rejects.toThrow();
  });
  it('stops an endless body when the reader has enough', async () => {
    const res = await pinnedFetch(`http://h.invalid:${port}/endless`, {}, ['127.0.0.1']);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
  });
  it('reports a refused connection as an error', async () => {
    await expect(pinnedFetch('http://h.invalid:1/', {}, ['127.0.0.1'])).rejects.toThrow();
  });
});

describe('private address checks', () => {
  it('hands the vetted addresses to the connection on every hop', async () => {
    const ctx = testCtx({
      hosts: { 'a.example.com': ['203.0.113.1'], 'b.example.com': ['203.0.113.2'] },
      routes: [route('GET', 'https://a.example.com/', () => new Response(null, { status: 301, headers: { location: 'https://b.example.com/' } })), route('GET', 'https://b.example.com/', () => new Response('ok'))],
    });
    const pins: unknown[] = [];
    const siteFetch = ctx.siteFetch;
    ctx.siteFetch = (url, init, addresses) => {
      pins.push(addresses);
      return siteFetch(url, init, addresses);
    };
    await safeFetch(ctx, 'https://a.example.com/');
    expect(pins).toEqual([['203.0.113.1'], ['203.0.113.2']]);
  });
  it.each(['2002:7f00:1::', '2002:c0a8:101::1', '::ffff:0:7f00:1', 'fec0::1'])('treats %s as private', (ip) => expect(isPrivateAddress(ip)).toBe(true));
  it('check_tls connects to the vetted address', async () => {
    const ctx = testCtx({ hosts: { 'example.com': ['203.0.113.7'] } });
    let used: string | undefined;
    ctx.net.tls = async (_h, _p, address) => {
      used = address;
      throw new Error('stop');
    };
    await call(await connect(ctx), 'check_tls', { host: 'example.com' });
    expect(used).toBe('203.0.113.7');
  });
  it('check_dns refuses internal names and withholds private addresses', async () => {
    const dns = { 'db.corp.internal A': ['10.1.2.3'], 'vpn.example.com A': ['10.1.2.3'], 'vpn.example.com TXT': [['hello']] };
    const client = await connect(testCtx({ dns }));
    const internal = await call(client, 'check_dns', { host: 'db.corp.internal' });
    expect(internal.isError).toBe(true);
    expect(internal.text).not.toContain('10.1.2.3');
    const split = await call(client, 'check_dns', { host: 'vpn.example.com' });
    expect(split.text + JSON.stringify(split.data)).not.toContain('10.1.2.3');
    expect(split.text).toMatch(/private address/i);
    expect((await call(client, 'check_dns', { host: '8.8.8.8' })).isError).toBe(true);
    const allowed = await call(await connect(testCtx({ dns, env: { GSC_ALLOW_PRIVATE_HOSTS: '1' } })), 'check_dns', { host: 'db.corp.internal' });
    expect(allowed.text).toContain('10.1.2.3');
  });
});

describe('http limits', () => {
  const token = 'x'.repeat(32);
  it('answers 413 and hangs up instead of reading an endless body', async () => {
    const h = await startHttp(testCtx(), { port: 0, host: '127.0.0.1', token, maxBodyBytes: 1000 });
    try {
      const sent = { bytes: 0 };
      const status = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('still reading after 3 s')), 3000);
        const req = http.request({ host: '127.0.0.1', port: h.port, method: 'POST', path: '/mcp', headers: { authorization: `Bearer ${token}`, 'transfer-encoding': 'chunked' } }, (res) => {
          clearTimeout(timer);
          resolve(res.statusCode ?? 0);
          res.resume();
        });
        const pump = setInterval(() => {
          req.write('y'.repeat(16384));
          sent.bytes += 16384;
        }, 5);
        req.on('error', () => undefined);
        req.on('close', () => clearInterval(pump));
      });
      expect(status).toBe(413);
    } finally {
      await h.close();
    }
  });
  it('checks the Host header before anything else, on any loopback address', async () => {
    const h = await startHttp(testCtx(), { port: 0, host: '127.0.0.1', token });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: h.port, path: '/health', headers: { host: 'evil.example' } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on('error', reject);
      });
      expect(status).toBe(403);
    } finally {
      await h.close();
    }
  });
});
