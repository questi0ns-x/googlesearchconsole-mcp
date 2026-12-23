import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { GscError } from '../src/errors.js';
import { ok } from '../src/format.js';
import { allTools } from '../src/server.js';
import type { ToolDef } from '../src/tools/types.js';
import { call, connect, testCtx } from './helpers.js';

const dangerous: ToolDef = {
  name: 'dummy_destroy',
  title: 'Dummy destroy',
  description: 'Test-only destructive tool.',
  tier: 'destructive',
  input: {},
  handler: async () => ok('destroyed'),
};
const writer: ToolDef = { ...dangerous, name: 'dummy_write', tier: 'write' };
const thrower: ToolDef = {
  name: 'dummy_throw',
  title: 'Dummy throw',
  description: 'Test-only failing tool.',
  tier: 'read',
  input: { n: z.number().optional() },
  handler: async () => {
    throw new GscError('FORBIDDEN', 'x', 'do y');
  },
};

async function names(env: Record<string, string>, tools?: ToolDef[]) {
  const client = await connect(testCtx({ env }), tools);
  return (await client.listTools()).tools;
}

describe('server', () => {
  it('registers read tools only by default', async () => {
    const tools = await names({}, [...allTools, writer, dangerous]);
    const list = tools.map((t) => t.name);
    expect(list).toContain('get_capabilities');
    expect(list).not.toContain('dummy_write');
    expect(list).not.toContain('dummy_destroy');
    expect(tools.find((t) => t.name === 'get_capabilities')!.annotations?.readOnlyHint).toBe(true);
  });

  it('registers write tools with GSC_ALLOW_WRITE but not destructive ones', async () => {
    const list = (await names({ GSC_ALLOW_WRITE: '1' }, [writer, dangerous])).map((t) => t.name);
    expect(list).toEqual(['dummy_write']);
  });

  it('registers destructive tools with GSC_ALLOW_DESTRUCTIVE and flags them', async () => {
    const tools = await names({ GSC_ALLOW_DESTRUCTIVE: '1' }, [writer, dangerous]);
    expect(tools.map((t) => t.name).sort()).toEqual(['dummy_destroy', 'dummy_write']);
    expect(tools.find((t) => t.name === 'dummy_destroy')!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === 'dummy_write')!.annotations?.destructiveHint).toBe(false);
  });

  it('turns a thrown error into a cause plus next step', async () => {
    const client = await connect(testCtx(), [thrower]);
    const res = await call(client, 'dummy_throw');
    expect(res.isError).toBe(true);
    expect(res.text).toBe('x\nNext step: do y');
  });
});

describe('get_capabilities', () => {
  it('says which tiers are off and how to turn them on', async () => {
    const client = await connect(testCtx());
    const res = await call(client, 'get_capabilities');
    expect(res.isError).toBe(false);
    expect(res.text).toContain('GSC_ALLOW_WRITE');
    expect(res.text).toContain('GSC_ALLOW_DESTRUCTIVE');
    expect(res.text).toMatch(/read-only/i);
  });

  it('reports today\'s inspection usage per property', async () => {
    const ctx = testCtx();
    ctx.store.quotaAdd('inspect:sc-domain:a.com', '2026-12-23', 12);
    const res = await call(await connect(ctx), 'get_capabilities');
    expect(res.text).toContain('sc-domain:a.com');
    expect(res.text).toContain('12 / 2000');
  });

  it('warns when the token is narrower than the server setting', async () => {
    const ctx = testCtx({ env: { GSC_ALLOW_WRITE: '1' }, auth: { canWrite: false } });
    const res = await call(await connect(ctx), 'get_capabilities');
    expect(res.text).toContain('gsc-mcp auth');
  });
});

describe('auth_status', () => {
  it('explains how to sign in when there are no credentials', async () => {
    const ctx = testCtx({ auth: { mode: 'none', grantedScopes: [] } });
    const res = await call(await connect(ctx), 'auth_status');
    expect(res.text).toContain('gsc-mcp auth');
  });
});

describe('auth_login', () => {
  it('hands the consent URL back straight away instead of waiting for approval', async () => {
    const ctx = testCtx({ auth: { mode: 'none', grantedScopes: [] } });
    const res = await call(await connect(ctx), 'auth_login');
    expect(res.isError).toBe(false);
    expect(res.text).toContain('https://accounts.google.com/o/oauth2/v2/auth?fake=1');
    expect(res.text).toContain('auth_status');
  });
});
