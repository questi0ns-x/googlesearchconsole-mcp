import path from 'node:path';

export type Tier = 'read' | 'write' | 'destructive';

export const SCOPE_READONLY = 'https://www.googleapis.com/auth/webmasters.readonly';
export const SCOPE_FULL = 'https://www.googleapis.com/auth/webmasters';

export interface Config {
  /** Resolved config directory (tokens, database). */
  home: string;
  allowWrite: boolean;
  allowDestructive: boolean;
  scopes: string[];
  profile: string;
  serviceAccountFile?: string;
  serviceAccountJson?: string;
  oauthClientFile?: string;
  oauthClientJson?: string;
  dataState: 'final' | 'all';
  /** Let site checks reach private and loopback addresses. */
  allowPrivateHosts: boolean;
  /** Optional key for PageSpeed Insights. */
  pagespeedKey?: string;
  /** Shared secret for HTTP mode. */
  httpToken?: string;
  /** Optional keyword data provider. */
  dataforseoLogin?: string;
  dataforseoPassword?: string;
}

const TRUTHY = new Set(['1', 'true', 'yes']);

function flag(value: string | undefined): boolean {
  return value !== undefined && TRUTHY.has(value.trim().toLowerCase());
}

function nonEmpty(value: string | undefined): string | undefined {
  const v = value?.trim();
  // Installers that fill "${user_config.x}" placeholders can leave an optional one as it was.
  if (!v || /^\$\{[^}]*\}$/.test(v)) return undefined;
  return v;
}

function resolveHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const explicit = nonEmpty(env.GSC_MCP_HOME);
  if (explicit) return explicit;
  if (platform === 'win32') {
    const base = nonEmpty(env.LOCALAPPDATA) ?? path.win32.join(env.USERPROFILE ?? 'C:\\', 'AppData', 'Local');
    return path.win32.join(base, 'gsc-mcp');
  }
  const xdg = nonEmpty(env.XDG_CONFIG_HOME);
  if (xdg) return path.posix.join(xdg, 'gsc-mcp');
  return path.posix.join(env.HOME ?? '/', '.config', 'gsc-mcp');
}

export function loadConfig(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Config {
  const allowDestructive = flag(env.GSC_ALLOW_DESTRUCTIVE);
  const allowWrite = allowDestructive || flag(env.GSC_ALLOW_WRITE);

  const dataState = (nonEmpty(env.GSC_DATA_STATE) ?? 'all').toLowerCase();
  if (dataState !== 'final' && dataState !== 'all') {
    throw new Error(`GSC_DATA_STATE must be "final" or "all", got "${dataState}".`);
  }

  return {
    home: resolveHome(env, platform),
    allowWrite,
    allowDestructive,
    scopes: [allowWrite ? SCOPE_FULL : SCOPE_READONLY],
    profile: nonEmpty(env.GSC_PROFILE) ?? 'default',
    serviceAccountFile: nonEmpty(env.GSC_SERVICE_ACCOUNT_FILE),
    serviceAccountJson: nonEmpty(env.GSC_SERVICE_ACCOUNT_JSON),
    oauthClientFile: nonEmpty(env.GSC_OAUTH_CLIENT_FILE),
    oauthClientJson: nonEmpty(env.GSC_OAUTH_CLIENT_JSON),
    dataState,
    allowPrivateHosts: flag(env.GSC_ALLOW_PRIVATE_HOSTS),
    pagespeedKey: nonEmpty(env.PAGESPEED_API_KEY),
    httpToken: nonEmpty(env.GSC_MCP_HTTP_TOKEN),
    dataforseoLogin: nonEmpty(env.DATAFORSEO_LOGIN),
    dataforseoPassword: nonEmpty(env.DATAFORSEO_PASSWORD),
  };
}

export function tierAllowed(config: Config, tier: Tier): boolean {
  if (tier === 'read') return true;
  if (tier === 'write') return config.allowWrite;
  return config.allowDestructive;
}
