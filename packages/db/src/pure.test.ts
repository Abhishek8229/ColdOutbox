import { describe, expect, it } from 'vitest';
import { classifyWorker, type HeartbeatSnapshot } from './heartbeats.ts';
import { assertIdentifier, buildUrl, connectionParts, withDatabase } from './identifiers.ts';
import { compareHistory, readMigrationJournal, runtimeGrantStatements, type MigrationFile } from './migrate.ts';

const snapshot = (overrides: Partial<HeartbeatSnapshot> = {}): HeartbeatSnapshot => ({
  instanceId: '00000000-0000-4000-8000-000000000000',
  version: 'test',
  startedAt: new Date(0),
  lastSeenAt: new Date(0),
  stoppedAt: null,
  ageSeconds: 3,
  ...overrides,
});

describe('classifyWorker', () => {
  it('reports never-seen, online, stale and stopped', () => {
    expect(classifyWorker(null, 30)).toBe('never-seen');
    expect(classifyWorker(snapshot({ ageSeconds: 30 }), 30)).toBe('online');
    expect(classifyWorker(snapshot({ ageSeconds: 31 }), 30)).toBe('stale');
    expect(classifyWorker(snapshot({ ageSeconds: 9999, stoppedAt: new Date(0) }), 30)).toBe('stopped');
  });
});

describe('compareHistory', () => {
  const files: MigrationFile[] = [
    { tag: '0000_a', hash: 'h0', createdAt: 100 },
    { tag: '0001_b', hash: 'h1', createdAt: 200 },
  ];

  it('accepts a matching prefix of the files', () => {
    expect(compareHistory(files, [])).toEqual([]);
    expect(compareHistory(files, [{ hash: 'h0', createdAt: 100 }])).toEqual([]);
    expect(
      compareHistory(files, [
        { hash: 'h0', createdAt: 100 },
        { hash: 'h1', createdAt: 200 },
      ]),
    ).toEqual([]);
  });

  it('rejects an edited applied migration', () => {
    expect(compareHistory(files, [{ hash: 'changed', createdAt: 100 }])[0]).toMatch(/0000_a does not match/);
  });

  it('rejects a database that is newer than the code', () => {
    const applied = [...files, { tag: 'x', hash: 'h2', createdAt: 300 }].map(({ hash, createdAt }) => ({
      hash,
      createdAt,
    }));
    expect(compareHistory(files, applied)[0]).toMatch(/newer than the code/);
  });

  it('reads the committed journal with one SHA-256 hash per migration', () => {
    const journal = readMigrationJournal();
    expect(journal.length).toBeGreaterThan(0);
    for (const entry of journal) expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('identifiers and URLs', () => {
  it('accepts simple identifiers and rejects anything that could inject SQL', () => {
    expect(assertIdentifier('Role', 'coldoutbox_app')).toBe('coldoutbox_app');
    for (const bad of ['Upper', '1starts_with_digit', 'has-dash', 'quote"', 'semi;colon', '', 'a'.repeat(64)]) {
      expect(() => assertIdentifier('Role', bad)).toThrow();
    }
  });

  it('builds and parses connection URLs with encoded credentials', () => {
    const url = buildUrl('postgres://x:y@127.0.0.1:54329/postgres', 'role_a', 'p@ss/w:rd', 'db_one');
    expect(connectionParts(url)).toEqual({
      user: 'role_a',
      password: 'p@ss/w:rd',
      host: '127.0.0.1',
      port: '54329',
      database: 'db_one',
    });
    expect(connectionParts(withDatabase(url, 'db_two')).database).toBe('db_two');
  });
});

describe('runtimeGrantStatements', () => {
  it('grants data access only and follows the pg-boss runtime-role rules', () => {
    const statements = runtimeGrantStatements('coldoutbox_app').join('\n');
    expect(statements).toContain('grant select, insert, update, delete on all tables in schema "coldoutbox"');
    expect(statements).toContain('revoke insert, update, delete on "pgboss".bam');
    expect(statements).toContain('revoke insert, update, delete on "pgboss".version');
    expect(statements).toContain('grant update (cron_on, flow_on, reindex_on, monitor_backoff_on) on "pgboss".version');
    expect(statements).not.toMatch(/grant (all|create)/i);
  });

  it('refuses unsafe role names', () => {
    expect(() => runtimeGrantStatements('app; drop table x')).toThrow();
  });
});
