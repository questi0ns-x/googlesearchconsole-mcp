import dns from 'node:dns/promises';
import tls from 'node:tls';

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
  /** Connects with TLS and describes the certificate the server presents. */
  tls(host: string, port: number): Promise<TlsInfo>;
}

const TLS_TIMEOUT_MS = 10_000;
const iso = (v: string | undefined) => (v ? new Date(v).toISOString() : null);
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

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
  tls: (host, port) =>
    new Promise<TlsInfo>((resolve, reject) => {
      // Certificate problems are part of the answer, so the handshake is allowed to finish.
      const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: TLS_TIMEOUT_MS }, () => {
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
