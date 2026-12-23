import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store.js';

const dirs: string[] = [];
function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsc-store-'));
  dirs.push(dir);
  return path.join(dir, 'nested', 'data.sqlite');
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('Store', () => {
  it('round-trips and overwrites kv values', () => {
    const s = new Store(':memory:');
    expect(s.kvGet('a')).toBeUndefined();
    s.kvSet('a', '1');
    s.kvSet('a', '2');
    expect(s.kvGet('a')).toBe('2');
    s.close();
  });

  it('accumulates quota per bucket and day', () => {
    const s = new Store(':memory:');
    const bucket = 'inspect:sc-domain:a.com';
    expect(s.quotaAdd(bucket, '2026-12-23', 3)).toBe(3);
    expect(s.quotaAdd(bucket, '2026-12-23', 3)).toBe(6);
    expect(s.quotaUsed(bucket, '2026-12-23')).toBe(6);
    expect(s.quotaUsed(bucket, '2026-12-24')).toBe(0);
    expect(s.quotaUsed('inspect:other', '2026-12-23')).toBe(0);
    s.close();
  });

  it('records audit entries with a timestamp, newest first', () => {
    const s = new Store(':memory:');
    s.audit({ tool: 'submit_sitemap', site: 'sc-domain:a.com', target: 'https://a.com/s.xml', outcome: 'dry_run' });
    s.audit({ tool: 'delete_site', outcome: 'blocked', detail: 'write disabled' });
    const tail = s.auditTail(1);
    expect(tail).toHaveLength(1);
    expect(tail[0]!.tool).toBe('delete_site');
    expect(tail[0]!.site).toBeNull();
    expect(tail[0]!.detail).toBe('write disabled');
    expect(new Date(tail[0]!.ts).toISOString()).toBe(tail[0]!.ts);
    expect(s.auditTail(10)).toHaveLength(2);
    s.close();
  });

  it('creates the directory and keeps data across reopen', () => {
    const file = tempFile();
    const a = new Store(file);
    a.kvSet('k', 'v');
    a.quotaAdd('b', '2026-12-23', 5);
    const version = a.schemaVersion();
    expect(version).toBeGreaterThan(0);
    a.close();
    const b = new Store(file);
    expect(b.kvGet('k')).toBe('v');
    expect(b.quotaUsed('b', '2026-12-23')).toBe(5);
    expect(b.schemaVersion()).toBe(version);
    b.close();
  });
});
