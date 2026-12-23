import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as Record<string, any>;

describe('packaging', () => {
  it('keeps the bundle manifest in step with the package', () => {
    const pkg = read('package.json');
    const manifest = read('manifest.json');
    expect(manifest.manifest_version).toBe('0.4');
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.name).toBe(pkg.name);
    expect(manifest.server.mcp_config.args).toEqual(['${__dirname}/dist/cli.js']);
    expect(pkg.bin['gsc-mcp']).toBe('dist/cli.js');
  });

  it('maps every install setting to an environment variable the server reads', () => {
    const manifest = read('manifest.json');
    const config = fs.readFileSync(path.join(root, 'src', 'config.ts'), 'utf8');
    const env = manifest.server.mcp_config.env as Record<string, string>;
    const used = new Set<string>();
    for (const [name, value] of Object.entries(env)) {
      expect(config, `${name} is not read by the server`).toContain(`env.${name}`);
      const key = /^\$\{user_config\.([a-z_]+)\}$/.exec(value)?.[1];
      expect(key, `${name} is not bound to a setting`).toBeDefined();
      expect(manifest.user_config[key!], `setting ${key} is not declared`).toBeDefined();
      used.add(key!);
    }
    expect([...used].sort()).toEqual(Object.keys(manifest.user_config).sort());
  });

  it('asks the installer for no secret values, only for where the credential file is', () => {
    const manifest = read('manifest.json');
    expect(manifest.user_config.oauth_client_file.type).toBe('file');
    expect(manifest.user_config.service_account_file.type).toBe('file');
    expect(manifest.user_config.pagespeed_key.sensitive).toBe(true);
  });

  it('publishes the built server, the manifest and the licence, and nothing private', () => {
    const pkg = read('package.json');
    expect(pkg.files).toEqual(expect.arrayContaining(['dist', 'manifest.json', 'README.md', 'LICENSE']));
    for (const entry of pkg.files as string[]) expect(entry).not.toMatch(/secret|token|\.env|tests|docs/);
  });
});
