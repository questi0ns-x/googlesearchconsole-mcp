import { describe, expect, it } from 'vitest';
import { call, connect, route, testCtx } from '../helpers.js';

const SITES = route('GET', '/webmasters/v3/sites', {
  siteEntry: [
    { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
    { siteUrl: 'https://shop.example.org/', permissionLevel: 'siteFullUser' },
  ],
});

async function setup() {
  const ctx = testCtx({ routes: [SITES] });
  const client = await connect(ctx);
  return { ctx, tool: (name: string, args: Record<string, unknown> = {}) => call(client, name, args) };
}

describe('notes', () => {
  it('saves a note for a property and lists it back with its date', async () => {
    const { tool } = await setup();
    const saved = await tool('add_note', { site: 'example.com', text: 'Migrated from WordPress on 2026-11-02; old URLs under /blog/.' });
    expect(saved.isError).toBe(false);
    expect(saved.text).toMatch(/note #1/i);
    const list = await tool('list_notes', { site: 'example.com' });
    expect(list.text).toContain('sc-domain:example.com');
    expect(list.text).toMatch(/#1 · 2026-12-23 · Migrated from WordPress/);
  });

  it('keeps notes of different properties apart and lists all when no property is given', async () => {
    const { tool } = await setup();
    await tool('add_note', { site: 'example.com', text: 'Brand terms: acme, acme shop.' });
    await tool('add_note', { site: 'https://shop.example.org/', text: 'Seasonal: peaks in November.' });
    const one = await tool('list_notes', { site: 'shop.example.org' });
    expect(one.text).toContain('Seasonal');
    expect(one.text).not.toContain('Brand terms');
    const all = await tool('list_notes');
    expect(all.text).toContain('Brand terms');
    expect(all.text).toContain('Seasonal');
  });

  it('says so when there are no notes', async () => {
    const { tool } = await setup();
    expect((await tool('list_notes', { site: 'example.com' })).text).toMatch(/no notes/i);
  });

  it('deletes a note by its number and reports an unknown one', async () => {
    const { tool } = await setup();
    await tool('add_note', { site: 'example.com', text: 'temp' });
    expect((await tool('delete_note', { id: 1 })).text).toMatch(/deleted/i);
    expect((await tool('list_notes')).text).toMatch(/no notes/i);
    const missing = await tool('delete_note', { id: 99 });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('#99');
  });

  it('refuses to store something that looks like a credential', async () => {
    const { tool, ctx } = await setup();
    // Made-up values, assembled here so that secret scanners do not mistake these fixtures for real credentials.
    const fake = (prefix: string, body: string) => `${prefix}${body}`;
    const samples = [
      `token: ${fake('github_', 'pat_11ABCDEFG0123456789abcdefghij')}`,
      `key ${fake('ya', '29.a0AfH6SMBx-abcdefghijklmnop')}`,
      `${fake('-----BEGIN PRIV', 'ATE KEY-----')}\nMIIE`,
      `api ${fake('AI', 'zaSyA1234567890abcdefghijklmnopqrstuv')}`,
    ];
    for (const text of samples) {
      const res = await tool('add_note', { site: 'example.com', text });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/credential|secret/i);
    }
    expect(ctx.store.all('SELECT id FROM notes')).toHaveLength(0);
  });

  it('marks the tools that change notes as not read-only', async () => {
    const ctx = testCtx({ routes: [SITES] });
    const { tools } = await (await connect(ctx)).listTools();
    const hint = (name: string) => tools.find((t) => t.name === name)!.annotations!.readOnlyHint;
    expect([hint('add_note'), hint('delete_note'), hint('list_notes')]).toEqual([false, false, true]);
  });
});
