import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'dist', 'cli.js');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
let home: string;

function run(args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, GSC_MCP_HOME: home } });
}

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsc-cli-'));
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'pipe' });
}, 120_000);

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('cli', () => {
  it('prints the package version', () => {
    const res = run(['--version']);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(pkg.version);
  });

  it('prints usage with --help', () => {
    const res = run(['--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('gsc-mcp auth');
    expect(res.stdout).toContain('GSC_ALLOW_WRITE');
  });

  it('documents the watch command and refuses to run it without a property', () => {
    expect(run(['--help']).stdout).toContain('gsc-mcp watch --site');
    const res = run(['watch']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--site');
  });

  it('rejects a watch budget that is not a number between 1 and 2000', () => {
    const res = run(['watch', '--site', 'example.com', '--budget', 'lots']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--budget');
  });

  it('rejects an unknown command with exit code 2', () => {
    const res = run(['frobnicate']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('frobnicate');
    expect(res.stdout).toBe('');
  });

  it('serves the read tools over stdio and keeps stdout clean', async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli],
      env: { ...env, GSC_MCP_HOME: home, GSC_ALLOW_WRITE: '', GSC_ALLOW_DESTRUCTIVE: '' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'cli-test', version: '0.0.0' });
    // A non-JSON line on stdout would surface here as a transport error.
    const errors: Error[] = [];
    transport.onerror = (e) => errors.push(e);
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      for (const expected of ['get_capabilities', 'auth_status', 'list_sites', 'get_site', 'search_analytics', 'inspect_url', 'list_sitemaps', 'get_sitemap']) {
        expect(names).toContain(expected);
      }
      for (const hidden of ['submit_sitemap', 'delete_sitemap', 'add_site', 'delete_site']) {
        expect(names).not.toContain(hidden);
      }
      const res = (await client.callTool({ name: 'list_sites', arguments: {} })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain('gsc-mcp auth');
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
