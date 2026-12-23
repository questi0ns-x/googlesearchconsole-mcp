import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, SCOPE_FULL, SCOPE_READONLY } from '../../src/config.js';
import { GscError } from '../../src/errors.js';
import { createAuth, tokenPath } from '../../src/google/auth.js';

const dirs: string[] = [];
function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsc-auth-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const CLIENT_JSON = JSON.stringify({
  installed: {
    client_id: 'cid.apps.googleusercontent.com',
    client_secret: 'CLIENT-SECRET-VALUE',
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
  },
});

function serviceAccountJson(): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return JSON.stringify({
    type: 'service_account',
    client_email: 'bot@project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: 'https://oauth2.googleapis.com/token',
  });
}

function recordingFetch(respond: (url: string, body: string) => Response) {
  const calls: Array<{ url: string; body: string }> = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? '');
    calls.push({ url, body });
    return respond(url, body);
  }) as typeof fetch;
  return Object.assign(f, { calls });
}

function writeToken(home: string, profile: string, scope: string): void {
  const file = path.join(home, 'tokens', `${profile}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ refresh_token: 'REFRESH-TOKEN-VALUE', scope, client_id: 'cid.apps.googleusercontent.com' }),
  );
}

describe('createAuth', () => {
  it('reports no credentials and explains how to log in', async () => {
    const config = loadConfig({ GSC_MCP_HOME: tempHome() });
    const auth = createAuth(config);
    expect((await auth.state()).mode).toBe('none');
    const err = await auth.accessToken().catch((e) => e);
    expect(err).toBeInstanceOf(GscError);
    expect(err.code).toBe('NOT_AUTHENTICATED');
    expect(`${err.message} ${err.action}`).toContain('gsc-mcp auth');
  });

  it('uses a service account from the environment', async () => {
    const config = loadConfig({ GSC_MCP_HOME: tempHome(), GSC_SERVICE_ACCOUNT_JSON: serviceAccountJson() });
    const state = await createAuth(config).state();
    expect(state.mode).toBe('service_account');
    expect(state.email).toBe('bot@project.iam.gserviceaccount.com');
    expect(state.grantedScopes).toEqual([SCOPE_READONLY]);
    expect(state.canWrite).toBe(false);
  });

  it('exchanges a signed assertion for a service account token and caches it', async () => {
    const config = loadConfig({
      GSC_MCP_HOME: tempHome(),
      GSC_SERVICE_ACCOUNT_JSON: serviceAccountJson(),
      GSC_ALLOW_WRITE: '1',
    });
    const fetch = recordingFetch(() => Response.json({ access_token: 'sa-access', expires_in: 3600 }));
    const auth = createAuth(config, { fetch });
    expect(await auth.accessToken()).toBe('sa-access');
    expect(await auth.accessToken()).toBe('sa-access');
    expect(fetch.calls).toHaveLength(1);
    const params = new URLSearchParams(fetch.calls[0]!.body);
    expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const payload = JSON.parse(Buffer.from(params.get('assertion')!.split('.')[1]!, 'base64url').toString());
    expect(payload.scope).toBe(SCOPE_FULL);
    expect(payload.iss).toBe('bot@project.iam.gserviceaccount.com');
  });

  it('keeps a read-only token read-only even when the server asks for write', async () => {
    const home = tempHome();
    writeToken(home, 'default', SCOPE_READONLY);
    const config = loadConfig({ GSC_MCP_HOME: home, GSC_OAUTH_CLIENT_JSON: CLIENT_JSON, GSC_ALLOW_WRITE: '1' });
    const fetch = recordingFetch(() => Response.json({ access_token: 'user-access', expires_in: 3600 }));
    const auth = createAuth(config, { fetch });

    const state = await auth.state();
    expect(state.mode).toBe('oauth');
    expect(state.grantedScopes).toEqual([SCOPE_READONLY]);
    expect(state.canWrite).toBe(false);

    expect(await auth.accessToken()).toBe('user-access');
    const params = new URLSearchParams(fetch.calls[0]!.body);
    expect(params.get('grant_type')).toBe('refresh_token');
    expect(params.get('refresh_token')).toBe('REFRESH-TOKEN-VALUE');
    // Never widen the scope on refresh: Google rejects it with invalid_scope.
    expect(params.get('scope')).toBeNull();
  });

  it('turns a revoked refresh token into a login instruction', async () => {
    const home = tempHome();
    writeToken(home, 'default', SCOPE_READONLY);
    const config = loadConfig({ GSC_MCP_HOME: home, GSC_OAUTH_CLIENT_JSON: CLIENT_JSON });
    const fetch = recordingFetch(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const err = await createAuth(config, { fetch }).accessToken().catch((e) => e);
    expect(err.code).toBe('NOT_AUTHENTICATED');
    expect(`${err.message} ${err.action}`).toContain('gsc-mcp auth');
    expect(fs.existsSync(tokenPath(config, 'default'))).toBe(true);
  });

  it('rejects unsafe profile names', () => {
    const config = loadConfig({ GSC_MCP_HOME: tempHome(), GSC_PROFILE: '../x' });
    expect(() => createAuth(config)).toThrow(/profile/i);
    expect(() => tokenPath(config, 'a/b')).toThrow(/profile/i);
  });

  it('never exposes secrets through state or errors', async () => {
    const home = tempHome();
    writeToken(home, 'default', SCOPE_READONLY);
    const sa = serviceAccountJson();
    const oauth = createAuth(loadConfig({ GSC_MCP_HOME: home, GSC_OAUTH_CLIENT_JSON: CLIENT_JSON }), {
      fetch: recordingFetch(() => new Response('<html>REFRESH-TOKEN-VALUE CLIENT-SECRET-VALUE</html>', { status: 500 })),
    });
    const err = await oauth.accessToken().catch((e) => e);
    const dump = JSON.stringify([await oauth.state(), err.message, err.action, { ...err }]);
    expect(dump).not.toContain('REFRESH-TOKEN-VALUE');
    expect(dump).not.toContain('CLIENT-SECRET-VALUE');

    const saState = await createAuth(loadConfig({ GSC_MCP_HOME: tempHome(), GSC_SERVICE_ACCOUNT_JSON: sa })).state();
    expect(JSON.stringify(saState)).not.toContain('PRIVATE KEY');
  });

  it('lists stored profiles', () => {
    const home = tempHome();
    writeToken(home, 'default', SCOPE_READONLY);
    writeToken(home, 'agency', SCOPE_FULL);
    const auth = createAuth(loadConfig({ GSC_MCP_HOME: home }));
    expect(auth.profiles()).toEqual(['agency', 'default']);
  });

  it('completes the loopback login and stores only what refresh needs', async () => {
    const home = tempHome();
    const config = loadConfig({ GSC_MCP_HOME: home, GSC_OAUTH_CLIENT_JSON: CLIENT_JSON, GSC_ALLOW_WRITE: '1' });
    const tokenFetch = recordingFetch(() =>
      Response.json({ access_token: 'fresh-access', refresh_token: 'NEW-REFRESH', expires_in: 3600, scope: SCOPE_FULL }),
    );
    let authUrl: URL | undefined;
    const auth = createAuth(config, {
      fetch: tokenFetch,
      open: async (url) => {
        authUrl = new URL(url);
        const redirect = new URL(authUrl.searchParams.get('redirect_uri')!);
        redirect.searchParams.set('code', 'AUTH-CODE');
        redirect.searchParams.set('state', authUrl.searchParams.get('state')!);
        const res = await fetch(redirect);
        expect(res.status).toBe(200);
      },
    });

    const state = await auth.login();
    expect(state.mode).toBe('oauth');
    expect(state.canWrite).toBe(true);

    expect(authUrl!.searchParams.get('scope')).toBe(SCOPE_FULL);
    expect(authUrl!.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl!.searchParams.get('access_type')).toBe('offline');
    expect(new URL(authUrl!.searchParams.get('redirect_uri')!).hostname).toBe('127.0.0.1');

    const exchange = new URLSearchParams(tokenFetch.calls[0]!.body);
    expect(exchange.get('code')).toBe('AUTH-CODE');
    expect(exchange.get('code_verifier')).toBeTruthy();

    const stored = JSON.parse(fs.readFileSync(tokenPath(config, 'default'), 'utf8'));
    expect(stored).toEqual({ refresh_token: 'NEW-REFRESH', scope: SCOPE_FULL, client_id: 'cid.apps.googleusercontent.com' });
    expect(await auth.accessToken()).toBe('fresh-access');
  });

  it('rejects a callback with the wrong state', async () => {
    const config = loadConfig({ GSC_MCP_HOME: tempHome(), GSC_OAUTH_CLIENT_JSON: CLIENT_JSON });
    const auth = createAuth(config, {
      fetch: recordingFetch(() => Response.json({})),
      open: async (url) => {
        const redirect = new URL(new URL(url).searchParams.get('redirect_uri')!);
        redirect.searchParams.set('code', 'AUTH-CODE');
        redirect.searchParams.set('state', 'forged');
        await fetch(redirect);
      },
    });
    await expect(auth.login()).rejects.toThrow(/state/i);
  });

  it('explains that login needs an OAuth client', async () => {
    const auth = createAuth(loadConfig({ GSC_MCP_HOME: tempHome() }));
    const err = await auth.login().catch((e) => e);
    expect(err.code).toBe('NOT_AUTHENTICATED');
    expect(`${err.message} ${err.action}`).toContain('GSC_OAUTH_CLIENT_FILE');
  });
});

describe('token cache', () => {
  it('picks up a new sign-in made by another process', async () => {
    const home = tempHome();
    writeToken(home, 'default', SCOPE_READONLY);
    const config = loadConfig({ GSC_MCP_HOME: home, GSC_OAUTH_CLIENT_JSON: CLIENT_JSON, GSC_ALLOW_WRITE: '1' });
    let n = 0;
    const fetch = recordingFetch(() => Response.json({ access_token: `access-${++n}`, expires_in: 3600 }));
    const auth = createAuth(config, { fetch });
    expect(await auth.accessToken()).toBe('access-1');
    expect(await auth.accessToken()).toBe('access-1');
    // `gsc-mcp auth` run in a terminal replaces the token file.
    writeToken(home, 'default', SCOPE_FULL);
    expect((await auth.state()).canWrite).toBe(true);
    expect(await auth.accessToken()).toBe('access-2');
  });
});

describe('beginLogin', () => {
  it('returns the consent URL before the person has approved', async () => {
    const config = loadConfig({ GSC_MCP_HOME: tempHome(), GSC_OAUTH_CLIENT_JSON: CLIENT_JSON });
    const tokenFetch = recordingFetch(() =>
      Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: SCOPE_READONLY }),
    );
    const auth = createAuth(config, { fetch: tokenFetch, open: async () => undefined, log: () => undefined });
    const { url, done } = await auth.beginLogin();
    const authUrl = new URL(url);
    expect(authUrl.hostname).toBe('accounts.google.com');
    expect((await auth.state()).mode).toBe('none');

    const redirect = new URL(authUrl.searchParams.get('redirect_uri')!);
    redirect.searchParams.set('code', 'C');
    redirect.searchParams.set('state', authUrl.searchParams.get('state')!);
    await fetch(redirect);
    expect((await done).mode).toBe('oauth');
  });
});
