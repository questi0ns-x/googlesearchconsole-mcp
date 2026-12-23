import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Ctx } from './context.js';
import { createServer } from './server.js';

export interface HttpOptions {
  port: number;
  host: string;
  /** Shared secret every request must send as "Authorization: Bearer <token>". */
  token: string | undefined;
  maxBodyBytes?: number;
  log?: (line: string) => void;
}

export interface HttpHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

export const MIN_TOKEN_LENGTH = 16;
const DEFAULT_MAX_BODY = 4 * 1024 * 1024;
const isLoopback = (host: string) => host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Compares in constant time, whatever the lengths. */
function sameToken(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

function hostName(header: string | undefined): string {
  if (!header) return '';
  try {
    return new URL(`http://${header}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

function send(res: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(message);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | 'too-large'> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) return resolve('too-large');
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= limit) return void chunks.push(chunk);
      req.pause();
      resolve('too-large');
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Serves MCP over Streamable HTTP at /mcp. Stateless: every request gets a
 * fresh server, so nothing is kept between requests and no session can be
 * hijacked. There is no TLS here; put a reverse proxy in front for anything
 * other than this machine.
 */
export async function startHttp(ctx: Ctx, opts: HttpOptions): Promise<HttpHandle> {
  const token = opts.token?.trim();
  if (!token) {
    throw new Error('HTTP mode needs a secret: set GSC_MCP_HTTP_TOKEN to a long random value. Clients send it as "Authorization: Bearer <token>".');
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`GSC_MCP_HTTP_TOKEN must have at least ${MIN_TOKEN_LENGTH} characters. Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
  }
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const local = isLoopback(opts.host);

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      opts.log?.(`request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) send(res, 500, 'Internal error');
      else res.end();
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    // A web page can make the browser call 127.0.0.1 under its own host name
    // (DNS rebinding). Browsers always send the page's name as Host and Origin.
    if (local && !isLoopback(hostName(req.headers.host))) return send(res, 403, 'Forbidden');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost = '';
      try {
        originHost = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      } catch {
        // stays empty and is refused
      }
      if (!isLoopback(originHost)) return send(res, 403, 'Forbidden');
    }

    if (path === '/health' && req.method === 'GET') return send(res, 200, 'ok');

    const header = req.headers.authorization ?? '';
    const given = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() ?? '';
    if (!sameToken(given, token!)) return send(res, 401, 'Unauthorized', { 'www-authenticate': 'Bearer realm="mcp"' });

    if (path !== '/mcp') return send(res, 404, 'Not found');
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { allow: 'POST' });

    const body = await readBody(req, maxBody);
    if (body === 'too-large') {
      // Hang up once the answer is out, instead of reading the rest.
      res.on('finish', () => req.socket.destroySoon());
      return send(res, 413, 'Request body too large', { connection: 'close' });
    }
    let message: unknown;
    try {
      message = JSON.parse(body.toString('utf8'));
    } catch {
      return send(res, 400, 'The request body is not valid JSON');
    }

    const mcp = createServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void mcp.close().catch(() => undefined);
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, message);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const shownHost = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  return {
    url: `http://${shownHost}:${port}/mcp`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
