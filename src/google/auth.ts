import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { SCOPE_FULL, type Config } from '../config.js';
import { GscError } from '../errors.js';

export interface AuthState {
  mode: 'service_account' | 'oauth' | 'none';
  profile: string;
  /** Service account address. Not known for OAuth users. */
  email?: string;
  grantedScopes: string[];
  /** True when the granted scopes include full Search Console access. */
  canWrite: boolean;
}

export interface AuthProvider {
  state(): Promise<AuthState>;
  accessToken(): Promise<string>;
  /** Signs in and waits for the person to approve in the browser. */
  login(opts?: { openBrowser?: boolean }): Promise<AuthState>;
  /** Starts a sign-in and returns the consent URL at once; `done` settles when it finishes. */
  beginLogin(opts?: { openBrowser?: boolean }): Promise<{ url: string; done: Promise<AuthState> }>;
  profiles(): string[];
}

export interface AuthDeps {
  fetch?: typeof fetch;
  /** Opens the consent URL. Defaults to the system browser. */
  open?: (url: string) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri: string;
}

interface OAuthClient {
  client_id: string;
  client_secret: string;
  auth_uri: string;
  token_uri: string;
}

interface StoredToken {
  refresh_token: string;
  scope: string;
  client_id: string;
}

const PROFILE_RE = /^[a-z0-9_-]{1,32}$/;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
const LOGIN_HINT = 'Run `gsc-mcp auth` (or the auth_login tool) to sign in with Google.';
const CLIENT_HINT =
  'Create an OAuth client of type "Desktop app" in Google Cloud, then set GSC_OAUTH_CLIENT_FILE to the downloaded JSON (or GSC_OAUTH_CLIENT_JSON to its contents). A service account works too: set GSC_SERVICE_ACCOUNT_FILE.';

export function isProfileName(profile: string): boolean {
  return PROFILE_RE.test(profile);
}

function assertProfile(profile: string): void {
  if (!PROFILE_RE.test(profile)) {
    throw new Error(`Invalid profile name "${profile}". Use 1-32 characters from a-z, 0-9, "_" and "-".`);
  }
}

export function tokenPath(config: Config, profile: string): string {
  assertProfile(profile);
  return path.join(config.home, 'tokens', `${profile}.json`);
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new GscError('NOT_AUTHENTICATED', `${what} is not valid JSON.`, CLIENT_HINT);
  }
}

function readSource(json: string | undefined, file: string | undefined, what: string): unknown | undefined {
  if (json) return parseJson(json, what);
  if (!file) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new GscError('NOT_AUTHENTICATED', `${what} file could not be read: ${file}`, CLIENT_HINT);
  }
  return parseJson(text, what);
}

function loadServiceAccount(config: Config): ServiceAccount | undefined {
  const raw = readSource(config.serviceAccountJson, config.serviceAccountFile, 'Service account key') as
    | Record<string, unknown>
    | undefined;
  if (!raw) return undefined;
  if (typeof raw.client_email !== 'string' || typeof raw.private_key !== 'string') {
    throw new GscError(
      'NOT_AUTHENTICATED',
      'Service account key is missing client_email or private_key.',
      'Download a JSON key for the service account from Google Cloud.',
    );
  }
  return {
    client_email: raw.client_email,
    private_key: raw.private_key,
    token_uri: typeof raw.token_uri === 'string' ? raw.token_uri : DEFAULT_TOKEN_URI,
  };
}

function loadOAuthClient(config: Config): OAuthClient | undefined {
  const raw = readSource(config.oauthClientJson, config.oauthClientFile, 'OAuth client') as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (!raw) return undefined;
  const body = raw.installed ?? raw.web ?? (raw as unknown as Record<string, unknown>);
  if (typeof body.client_id !== 'string' || typeof body.client_secret !== 'string') {
    throw new GscError('NOT_AUTHENTICATED', 'OAuth client JSON is missing client_id or client_secret.', CLIENT_HINT);
  }
  return {
    client_id: body.client_id,
    client_secret: body.client_secret,
    auth_uri: DEFAULT_AUTH_URI,
    token_uri: typeof body.token_uri === 'string' ? body.token_uri : DEFAULT_TOKEN_URI,
  };
}

function readStoredToken(file: string): StoredToken | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const raw = JSON.parse(text) as Partial<StoredToken>;
    if (typeof raw.refresh_token === 'string' && typeof raw.scope === 'string' && typeof raw.client_id === 'string') {
      return { refresh_token: raw.refresh_token, scope: raw.scope, client_id: raw.client_id };
    }
  } catch {
    // fall through
  }
  return undefined;
}

function writeStoredToken(file: string, token: StoredToken): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(token), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function defaultOpen(url: string): Promise<void> {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The URL is also printed, so the user can open it by hand.
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
}

export function createAuth(config: Config, deps: AuthDeps = {}): AuthProvider {
  assertProfile(config.profile);
  const doFetch = deps.fetch ?? fetch;
  const open = deps.open ?? defaultOpen;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const tokenFile = tokenPath(config, config.profile);

  /** `key` ties the cached token to the credential it came from. */
  let cached: { token: string; expiresAt: number; key: string } | undefined;

  /** POSTs a form to a token endpoint. Never echoes the response body. */
  async function tokenRequest(uri: string, form: Record<string, string>): Promise<{ status: number; body: TokenResponse }> {
    const res = await doFetch(uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    let body: TokenResponse = {};
    try {
      body = (await res.json()) as TokenResponse;
    } catch {
      // Non-JSON error page; keep the body out of any message.
    }
    return { status: res.status, body };
  }

  function remember(body: TokenResponse, key: string): string {
    const token = body.access_token as string;
    cached = { token, expiresAt: now() + ((body.expires_in ?? 3600) - 60) * 1000, key };
    return token;
  }

  async function serviceAccountToken(sa: ServiceAccount): Promise<string> {
    const iat = Math.floor(now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({ iss: sa.client_email, scope: config.scopes.join(' '), aud: sa.token_uri, iat, exp: iat + 3600 }),
    );
    let signature: string;
    try {
      signature = b64url(crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), sa.private_key));
    } catch {
      throw new GscError(
        'NOT_AUTHENTICATED',
        'The service account private key could not be used to sign a request.',
        'Download a fresh JSON key for the service account.',
      );
    }
    const { status, body } = await tokenRequest(sa.token_uri, {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${signature}`,
    });
    if (!body.access_token) {
      throw new GscError(
        'NOT_AUTHENTICATED',
        `Google rejected the service account (${body.error ?? `HTTP ${status}`}).`,
        'Check that the key is still active and that the Search Console API is enabled in its project.',
      );
    }
    return remember(body, saKey(sa));
  }

  async function refreshToken(client: OAuthClient, stored: StoredToken): Promise<string> {
    // No scope parameter: a refresh always returns the scopes that were
    // granted, and asking for wider ones fails with invalid_scope.
    const { status, body } = await tokenRequest(client.token_uri, {
      grant_type: 'refresh_token',
      refresh_token: stored.refresh_token,
      client_id: client.client_id,
      client_secret: client.client_secret,
    });
    if (!body.access_token) {
      const reason = body.error ?? `HTTP ${status}`;
      throw new GscError('NOT_AUTHENTICATED', `Google did not accept the stored sign-in (${reason}).`, LOGIN_HINT);
    }
    return remember(body, oauthKey(stored));
  }

  function oauthState(stored: StoredToken): AuthState {
    const grantedScopes = stored.scope.split(/\s+/).filter(Boolean);
    return { mode: 'oauth', profile: config.profile, grantedScopes, canWrite: grantedScopes.includes(SCOPE_FULL) };
  }

  async function state(): Promise<AuthState> {
    const sa = loadServiceAccount(config);
    if (sa) {
      return {
        mode: 'service_account',
        profile: config.profile,
        email: sa.client_email,
        grantedScopes: [...config.scopes],
        canWrite: config.allowWrite,
      };
    }
    const stored = readStoredToken(tokenFile);
    if (stored) return oauthState(stored);
    return { mode: 'none', profile: config.profile, grantedScopes: [], canWrite: false };
  }

  const saKey = (sa: ServiceAccount) => `sa:${sa.client_email}:${config.scopes.join(' ')}`;
  const oauthKey = (t: StoredToken) => `oauth:${crypto.createHash('sha256').update(`${t.refresh_token}|${t.scope}`).digest('hex')}`;
  const fresh = (key: string) => (cached && cached.key === key && cached.expiresAt > now() ? cached.token : undefined);

  async function accessToken(): Promise<string> {
    // The credential is re-read every time so a sign-in made elsewhere
    // (`gsc-mcp auth` in a terminal) takes effect without a restart.
    const sa = loadServiceAccount(config);
    if (sa) return fresh(saKey(sa)) ?? serviceAccountToken(sa);

    const stored = readStoredToken(tokenFile);
    if (stored) {
      const hit = fresh(oauthKey(stored));
      if (hit) return hit;
    }
    if (!stored) {
      throw new GscError('NOT_AUTHENTICATED', 'No Google credentials are configured.', `${LOGIN_HINT} ${CLIENT_HINT}`);
    }
    const client = loadOAuthClient(config);
    if (!client) {
      throw new GscError(
        'NOT_AUTHENTICATED',
        'A sign-in is stored but the OAuth client it belongs to is not configured.',
        CLIENT_HINT,
      );
    }
    if (client.client_id !== stored.client_id) {
      throw new GscError('NOT_AUTHENTICATED', 'The stored sign-in was created with a different OAuth client.', LOGIN_HINT);
    }
    return refreshToken(client, stored);
  }

  async function beginLogin(opts: { openBrowser?: boolean } = {}): Promise<{ url: string; done: Promise<AuthState> }> {
    if (loadServiceAccount(config)) {
      throw new GscError(
        'INVALID_ARGUMENT',
        'A service account is configured, so there is nothing to sign in to.',
        'Unset GSC_SERVICE_ACCOUNT_FILE / GSC_SERVICE_ACCOUNT_JSON to use a Google user account instead.',
      );
    }
    const client = loadOAuthClient(config);
    if (!client) {
      throw new GscError('NOT_AUTHENTICATED', 'Signing in needs an OAuth client.', CLIENT_HINT);
    }

    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const expectedState = b64url(crypto.randomBytes(24));

    const server = http.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;

    const codePromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new GscError('NOT_AUTHENTICATED', 'Sign-in timed out after 5 minutes.', LOGIN_HINT)),
        LOGIN_TIMEOUT_MS,
      );
      timer.unref();
      server.on('request', (req, res) => {
        const url = new URL(req.url ?? '/', redirectUri);
        if (url.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        const finish = (status: number, text: string, outcome: () => void) => {
          res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(text);
          clearTimeout(timer);
          outcome();
        };
        const error = url.searchParams.get('error');
        const code = url.searchParams.get('code');
        if (url.searchParams.get('state') !== expectedState) {
          finish(400, 'Sign-in failed: state mismatch. Close this tab and try again.', () =>
            reject(new GscError('NOT_AUTHENTICATED', 'Sign-in callback had an unexpected state value.', LOGIN_HINT)),
          );
        } else if (error || !code) {
          finish(400, 'Sign-in was cancelled. You can close this tab.', () =>
            reject(new GscError('NOT_AUTHENTICATED', `Google sign-in was not completed (${error ?? 'no code'}).`, LOGIN_HINT)),
          );
        } else {
          finish(200, 'Signed in. You can close this tab and return to your AI client.', () => resolve(code));
        }
      });
    });
    // Avoid an unhandled rejection if opening the browser throws first.
    codePromise.catch(() => undefined);

    const authUrl = new URL(client.auth_uri);
    authUrl.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: config.scopes.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state: expectedState,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();

    const finish = async (): Promise<AuthState> => {
      try {
        const code = await codePromise;
        const { status, body } = await tokenRequest(client.token_uri, {
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          client_secret: client.client_secret,
          redirect_uri: redirectUri,
        });
        if (!body.access_token || !body.refresh_token) {
          throw new GscError(
            'NOT_AUTHENTICATED',
            `Google did not return a usable sign-in (${body.error ?? `HTTP ${status}`}).`,
            LOGIN_HINT,
          );
        }
        const stored: StoredToken = {
          refresh_token: body.refresh_token,
          scope: body.scope ?? config.scopes.join(' '),
          client_id: client.client_id,
        };
        writeStoredToken(tokenFile, stored);
        remember(body, oauthKey(stored));
        return oauthState(stored);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    };
    const done = finish();
    // The caller may not be awaiting yet when a failure arrives.
    done.catch(() => undefined);

    log(`Open this URL to sign in with Google:\n${authUrl.toString()}`);
    if (opts.openBrowser !== false) {
      try {
        await open(authUrl.toString());
      } catch {
        // The URL is returned and logged, so it can be opened by hand.
      }
    }
    return { url: authUrl.toString(), done };
  }

  async function login(opts: { openBrowser?: boolean } = {}): Promise<AuthState> {
    return (await beginLogin(opts)).done;
  }

  function profiles(): string[] {
    try {
      return fs
        .readdirSync(path.join(config.home, 'tokens'))
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -'.json'.length))
        .filter((p) => PROFILE_RE.test(p))
        .sort();
    } catch {
      return [];
    }
  }

  return { state, accessToken, login, beginLogin, profiles };
}
