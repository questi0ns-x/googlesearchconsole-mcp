import { describe, expect, it } from 'vitest';
import { GUIDES } from '../src/guides/index.js';
import { allTools } from '../src/server.js';
import { call, connect, testCtx } from './helpers.js';

const NAMES = ['striking-distance', 'cannibalization', 'low-ctr', 'content-decay', 'indexing-audit', 'weekly-report', 'migration-check', 'technical-audit', 'ai-performance', 'monthly-losses'];

describe('guides', () => {
  it('ships the ten playbooks', () => {
    expect(GUIDES.map((g) => g.name).sort()).toEqual([...NAMES].sort());
    for (const g of GUIDES) {
      expect(g.title.length).toBeGreaterThan(5);
      expect(g.description.length).toBeGreaterThan(20);
      expect(g.body.length).toBeGreaterThan(400);
    }
  });

  it('only names tools that exist', () => {
    const known = new Set(allTools.map((t) => t.name));
    for (const g of GUIDES) {
      const mentioned = [...g.body.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]!);
      expect(mentioned.length, `${g.name} names no tool`).toBeGreaterThan(0);
      for (const name of mentioned) expect(known.has(name), `${g.name} mentions unknown tool ${name}`).toBe(true);
    }
  });

  it('tells the model not to invent data', () => {
    for (const g of GUIDES) expect(g.body).toMatch(/Rules/);
  });

  it('exposes each guide as an MCP prompt that takes the property', async () => {
    const client = await connect(testCtx());
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual([...NAMES].sort());
    const got = await client.getPrompt({ name: 'striking-distance', arguments: { site: 'sc-domain:example.com' } });
    const text = (got.messages[0]!.content as { text: string }).text;
    expect(got.messages[0]!.role).toBe('user');
    expect(text).toContain('sc-domain:example.com');
    expect(text).toContain('search_insights');
  });

  it('asks for the property when the prompt gets none', async () => {
    const client = await connect(testCtx());
    const got = await client.getPrompt({ name: 'weekly-report', arguments: {} });
    expect((got.messages[0]!.content as { text: string }).text).toMatch(/list_sites/);
  });

  it('exposes each guide as a readable resource', async () => {
    const client = await connect(testCtx());
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri).sort()).toEqual(NAMES.map((n) => `gsc-guide://${n}`).sort());
    const read = await client.readResource({ uri: 'gsc-guide://indexing-audit' });
    expect(read.contents[0]!.mimeType).toBe('text/markdown');
    expect((read.contents[0] as { text: string }).text).toContain('index_report');
  });

  it('serves the guides through tools for clients without prompts or resources', async () => {
    const client = await connect(testCtx());
    const list = await call(client, 'list_skills', {});
    for (const n of NAMES) expect(list.text).toContain(n);
    const one = await call(client, 'read_skill', { name: 'monthly-losses' });
    expect(one.isError).toBe(false);
    expect(one.text).toContain('diagnose_traffic_drop');
    const bad = await call(client, 'read_skill', { name: 'nope' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('striking-distance');
  });
});
