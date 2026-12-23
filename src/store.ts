import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type AuditOutcome = 'dry_run' | 'blocked' | 'attempt' | 'success' | 'error';

export interface AuditEntry {
  tool: string;
  site?: string;
  target?: string;
  outcome: AuditOutcome;
  detail?: string;
}

export interface AuditRow {
  ts: string;
  tool: string;
  site: string | null;
  target: string | null;
  outcome: string;
  detail: string | null;
}

/**
 * Ordered schema migrations. Later phases append to this list; never edit an
 * entry that has shipped.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE quota (
    bucket TEXT NOT NULL,
    day TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bucket, day)
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    tool TEXT NOT NULL,
    site TEXT,
    target TEXT,
    outcome TEXT NOT NULL,
    detail TEXT
  );
  `,
  `
  CREATE TABLE watch_sites (site TEXT PRIMARY KEY, started_at TEXT NOT NULL, sitemaps TEXT NOT NULL);
  CREATE TABLE watch_urls (
    site TEXT NOT NULL,
    url TEXT NOT NULL,
    added_at TEXT NOT NULL,
    inspected_at TEXT,
    state TEXT,
    coverage TEXT,
    cause TEXT,
    verdict TEXT,
    google_canonical TEXT,
    user_canonical TEXT,
    canonical_mismatch INTEGER NOT NULL DEFAULT 0,
    last_crawl TEXT,
    last_error TEXT,
    prev_state TEXT,
    changed_at TEXT,
    changed_run INTEGER,
    PRIMARY KEY (site, url)
  );
  CREATE INDEX watch_urls_due ON watch_urls (site, inspected_at);
  CREATE TABLE watch_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    inspected INTEGER NOT NULL DEFAULT 0,
    errors INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE watch_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site TEXT NOT NULL,
    url TEXT NOT NULL,
    ts TEXT NOT NULL,
    run_id INTEGER,
    state TEXT NOT NULL,
    coverage TEXT
  );
  CREATE INDEX watch_history_url ON watch_history (site, url, ts);
  `,
  `
  CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, site TEXT NOT NULL, ts TEXT NOT NULL, text TEXT NOT NULL);
  CREATE INDEX notes_site ON notes (site, id);
  `,
];

type Param = string | number | null;

export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // Several clients can run this server at once against the same file.
    this.db.exec('PRAGMA busy_timeout = 5000');
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (schema_version INTEGER NOT NULL)');
    const row = this.db.prepare('SELECT schema_version FROM meta').get() as { schema_version: number } | undefined;
    let version = row?.schema_version ?? 0;
    if (!row) this.db.prepare('INSERT INTO meta (schema_version) VALUES (0)').run();
    while (version < MIGRATIONS.length) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[version]!);
        version += 1;
        this.db.prepare('UPDATE meta SET schema_version = ?').run(version);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  schemaVersion(): number {
    const row = this.db.prepare('SELECT schema_version FROM meta').get() as { schema_version: number };
    return row.schema_version;
  }

  kvGet(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  kvSet(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  quotaUsed(bucket: string, day: string): number {
    const row = this.db.prepare('SELECT used FROM quota WHERE bucket = ? AND day = ?').get(bucket, day) as
      | { used: number }
      | undefined;
    return row?.used ?? 0;
  }

  quotaAdd(bucket: string, day: string, n: number): number {
    this.db
      .prepare(
        'INSERT INTO quota (bucket, day, used) VALUES (?, ?, ?) ON CONFLICT(bucket, day) DO UPDATE SET used = used + excluded.used',
      )
      .run(bucket, day, n);
    return this.quotaUsed(bucket, day);
  }

  /** Quota rows for one day, for reporting. */
  quotaForDay(day: string): Array<{ bucket: string; used: number }> {
    return this.db.prepare('SELECT bucket, used FROM quota WHERE day = ? ORDER BY bucket').all(day) as Array<{
      bucket: string;
      used: number;
    }>;
  }

  audit(entry: AuditEntry): void {
    this.db
      .prepare('INSERT INTO audit (ts, tool, site, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        new Date().toISOString(),
        entry.tool,
        entry.site ?? null,
        entry.target ?? null,
        entry.outcome,
        entry.detail ?? null,
      );
  }

  auditTail(limit: number): AuditRow[] {
    return this.db
      .prepare('SELECT ts, tool, site, target, outcome, detail FROM audit ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as AuditRow[];
  }

  /** Runs a statement that returns nothing. Returns the id of the inserted row, if any. */
  run(sql: string, ...params: Param[]): number {
    return Number(this.db.prepare(sql).run(...params).lastInsertRowid);
  }

  get<T>(sql: string, ...params: Param[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: Param[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  /** Runs `fn` in one transaction: all of it is saved, or none. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
