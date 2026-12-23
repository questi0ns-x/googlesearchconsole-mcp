import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { startHttp, type HttpHandle } from '../src/http.js';
import { caught, route, testCtx } from './helpers.js';

const TOKEN = 'test-token-0123456789abcdef';
const SITES = route('GET', '/webmasters/v3/sites', { siteEntry: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }] });
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });

let handle: HttpHandle | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

async function start(extra: Partial<Parameters<typeof startHttp>[1]> = {}) {
  handle = await startHttp(testCtx({ routes: [SITES] }), { port: 0, host: '127.0.0.1', token: TOKEN, ...extra });
  return handle;
}

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A raw request, so headers such as Host can be set freely. */
function raw(h: HttpHandle, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: h.port, method: opts.method ?? 'POST', path: opts.path ?? '/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...opts.headers } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

const auth = { authorization: `Bearer ${TOKEN}` };

describe('http transport', () => {
  it('refuses to start without a token', async () => {
    const err = await caught(startHttp(testCtx(), { port: 0, host: '127.0.0.1', token: undefined }));
    expect(String(err.message)).toContain('GSC_MCP_HTTP_TOKEN');
  });

  it('refuses a token short enough to guess', async () => {
    const err = await caught(startHttp(testCtx(), { port: 0, host: '127.0.0.1', token: 'hunter2' }));
    expect(String(err.message)).toMatch(/at least 16/);
  });

  it('answers 401 without a token and with a wrong one, and says nothing else', async () => {
    const h = await start();
    for (const headers of [{}, { authorization: 'Bearer wrong-token-0123456789abc' }, { authorization: `Basic ${TOKEN}` }, { authorization: `Bearer ${TOKEN}x` }] as Array<Record<string, string>>) {
      const res = await raw(h, { headers, body: INIT });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toMatch(/^Bearer/);
      expect(res.body).not.toContain('googlesearchconsole');
    }
  });

  it('serves the tools to a client that sends the token', async () => {
    const h = await start();
    const client = new Client({ name: 'http-test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(h.url), { requestInit: { headers: auth } }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('search_analytics');
    const res = await client.callTool({ name: 'list_sites', arguments: {} });
    expect((res.content as Array<{ text: string }>)[0]!.text).toContain('sc-domain:example.com');
    await client.close();
  });

  it('rejects a request whose Host header is not this machine (DNS rebinding)', async () => {
    const h = await start();
    const res = await raw(h, { headers: { ...auth, host: 'evil.example.com' }, body: INIT });
    expect(res.status).toBe(403);
  });

  it('rejects a request sent by a web page from another origin', async () => {
    const h = await start();
    const res = await raw(h, { headers: { ...auth, origin: 'https://evil.example.com' }, body: INIT });
    expect(res.status).toBe(403);
  });

  it('answers 404 for other paths and 405 for other methods', async () => {
    const h = await start();
    expect((await raw(h, { path: '/other', headers: auth, body: INIT })).status).toBe(404);
    expect((await raw(h, { method: 'GET', headers: auth })).status).toBe(405);
    expect((await raw(h, { method: 'DELETE', headers: auth })).status).toBe(405);
  });

  it('rejects a body larger than the limit', async () => {
    const h = await start({ maxBodyBytes: 1024 });
    const res = await raw(h, { headers: auth, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(5000) } }) });
    expect(res.status).toBe(413);
  });

  it('answers 400 for a body that is not JSON', async () => {
    const h = await start();
    expect((await raw(h, { headers: auth, body: '{nope' })).status).toBe(400);
  });

  it('has a health check that needs no token and reveals nothing', async () => {
    const h = await start();
    const res = await raw(h, { method: 'GET', path: '/health' });
    expect(res.status).toBe(200);
    expect(res.body).toBe('ok');
  });
});
