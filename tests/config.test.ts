import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, tierAllowed } from '../src/config.js';

const READONLY = 'https://www.googleapis.com/auth/webmasters.readonly';
const FULL = 'https://www.googleapis.com/auth/webmasters';

describe('loadConfig', () => {
  it('uses GSC_MCP_HOME when set', () => {
    expect(loadConfig({ GSC_MCP_HOME: '/x' }, 'linux').home).toBe('/x');
  });

  it('uses LOCALAPPDATA on Windows', () => {
    const c = loadConfig({ LOCALAPPDATA: 'C:\\L' }, 'win32');
    expect(c.home).toBe(path.win32.join('C:\\L', 'gsc-mcp'));
  });

  it('uses XDG_CONFIG_HOME elsewhere', () => {
    expect(loadConfig({ XDG_CONFIG_HOME: '/c' }, 'linux').home).toBe('/c/gsc-mcp');
  });

  it('falls back to ~/.config', () => {
    expect(loadConfig({ HOME: '/home/u' }, 'linux').home).toBe('/home/u/.config/gsc-mcp');
  });

  it('is read-only by default', () => {
    const c = loadConfig({ GSC_MCP_HOME: '/x' }, 'linux');
    expect(c.scopes).toEqual([READONLY]);
    expect(tierAllowed(c, 'read')).toBe(true);
    expect(tierAllowed(c, 'write')).toBe(false);
    expect(tierAllowed(c, 'destructive')).toBe(false);
    expect(c.profile).toBe('default');
    expect(c.dataState).toBe('all');
  });

  it('enables write only with GSC_ALLOW_WRITE', () => {
    const c = loadConfig({ GSC_MCP_HOME: '/x', GSC_ALLOW_WRITE: 'yes' }, 'linux');
    expect(c.scopes).toEqual([FULL]);
    expect(tierAllowed(c, 'write')).toBe(true);
    expect(tierAllowed(c, 'destructive')).toBe(false);
  });

  it('destructive implies write', () => {
    const c = loadConfig({ GSC_MCP_HOME: '/x', GSC_ALLOW_DESTRUCTIVE: 'TRUE' }, 'linux');
    expect(c.allowWrite).toBe(true);
    expect(c.scopes).toEqual([FULL]);
    expect(tierAllowed(c, 'write')).toBe(true);
    expect(tierAllowed(c, 'destructive')).toBe(true);
  });

  it('treats 0 as false', () => {
    expect(loadConfig({ GSC_MCP_HOME: '/x', GSC_ALLOW_WRITE: '0' }, 'linux').allowWrite).toBe(false);
  });

  it('rejects an unknown data state and names the allowed values', () => {
    expect(() => loadConfig({ GSC_MCP_HOME: '/x', GSC_DATA_STATE: 'bogus' }, 'linux')).toThrow(/final.*all/);
  });

  it('reads credential locations and profile', () => {
    const c = loadConfig(
      { GSC_MCP_HOME: '/x', GSC_PROFILE: 'agency', GSC_OAUTH_CLIENT_FILE: '/k.json', GSC_SERVICE_ACCOUNT_JSON: '{}' },
      'linux',
    );
    expect(c.profile).toBe('agency');
    expect(c.oauthClientFile).toBe('/k.json');
    expect(c.serviceAccountJson).toBe('{}');
  });

  it('treats a placeholder the installer left unfilled as not set', () => {
    const c = loadConfig({ GSC_MCP_HOME: '/h', GSC_OAUTH_CLIENT_FILE: '${user_config.oauth_client_file}', PAGESPEED_API_KEY: '${user_config.pagespeed_key}', GSC_ALLOW_WRITE: '${user_config.allow_write}' }, 'linux');
    expect(c.oauthClientFile).toBeUndefined();
    expect(c.pagespeedKey).toBeUndefined();
    expect(c.allowWrite).toBe(false);
  });
});
