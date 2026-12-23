import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable, type Transform } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';

export interface TlsInfo {
  authorized: boolean;
  authorizationError: string | null;
  protocol: string | null;
  subject: string | null;
  issuer: string | null;
  validFrom: string | null;
  validTo: string | null;
  altNames: string[];
}

/** Network operations that are not plain HTTP. Injected so tests never touch the network. */
export interface Net {
  /** Every address a host name resolves to. */
  lookup(host: string): Promise<string[]>;
  /** DNS records of one type; an empty list when there are none. */
  resolve(host: string, type: string): Promise<unknown[]>;
  /** Connects with TLS (to `address` when given) and describes the certificate the server presents. */
  tls(host: string, port: number, address?: string): Promise<TlsInfo>;
}

const TLS_TIMEOUT_MS = 10_000;
const iso = (v: string | undefined) => (v ? new Date(v).toISOString() : null);
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

/** Fetches one URL without following redirects. With `addresses`, connects to one of those and never resolves the name again. */
export type SiteFetch = (url: string, init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }, addresses?: string[]) => Promise<Response>;

const DECODERS: Record<string, () => Transform> = {
  gzip: () => zlib.createGunzip(),
  'x-gzip': () => zlib.createGunzip(),
  deflate: () => zlib.createInflate(),
  br: () => zlib.createBrotliDecompress(),
};

/**
 * The built-in fetch resolves the host by itself, so a hostile DNS server
 * could answer with a public address when it is checked and a private one
 * when it is used. This connects to the address that was checked; the Host
 * header and the certificate still go by name.
 */
export const pinnedFetch: SiteFetch = (input, init, addresses) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(input);
    const lookup: LookupFunction | undefined = addresses?.length
      ? (_host, options, callback) => {
          const all = addresses.map((address) => ({ address, family: isIP(address) }));
          if (options.all) callback(null, all);
          else callback(null, all[0]!.address, all[0]!.family);
        }
      : undefined;
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      { method: init.method ?? 'GET', headers: { 'accept-encoding': 'gzip, deflate, br', ...init.headers }, signal: init.signal, agent: false, ...(lookup ? { lookup } : {}) },
      (res) => {
        try {
          const headers = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
          const status = res.statusCode ?? 0;
          if (status === 204 || status === 205 || status === 304 || init.method === 'HEAD') {
            res.resume();
            resolve(new Response(null, { status, headers }));
            return;
          }
          const decoder = DECODERS[(headers.get('content-encoding') ?? '').trim().toLowerCase()]?.();
          let body: Readable = res;
          if (decoder) {
            res.on('error', (err) => decoder.destroy(err));
            decoder.on('close', () => res.destroy());
            body = res.pipe(decoder);
          }
          resolve(new Response(Readable.toWeb(body) as unknown as ReadableStream, { status, headers }));
        } catch (err) {
          res.destroy();
          reject(err as Error);
        }
      },
    );
    req.on('error', (err) => reject(init.signal?.aborted ? (init.signal.reason as Error) : err));
    req.end();
  });

export const nodeNet: Net = {
  lookup: async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address),
  resolve: async (host, type) => {
    try {
      return (await dns.resolve(host, type)) as unknown[];
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENODATA' || code === 'ENOTFOUND') return [];
      throw err;
    }
  },
  tls: (host, port, address) =>
    new Promise<TlsInfo>((resolve, reject) => {
      // Certificate problems are part of the answer, so the handshake is allowed to finish.
      const socket = tls.connect({ host: address ?? host, port, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: false, timeout: TLS_TIMEOUT_MS }, () => {
        const cert = socket.getPeerCertificate();
        resolve({
          authorized: socket.authorized,
          authorizationError: socket.authorized ? null : String(socket.authorizationError ?? 'unknown'),
          protocol: socket.getProtocol(),
          subject: first(cert?.subject?.CN),
          issuer: first(cert?.issuer?.O) ?? first(cert?.issuer?.CN),
          validFrom: iso(cert?.valid_from),
          validTo: iso(cert?.valid_to),
          altNames: (cert?.subjectaltname ?? '')
            .split(',')
            .map((s) => s.trim().replace(/^DNS:/, ''))
            .filter(Boolean),
        });
        socket.end();
      });
      socket.on('timeout', () => socket.destroy(new Error(`TLS connection to ${host}:${port} timed out`)));
      socket.on('error', reject);
    }),
};
