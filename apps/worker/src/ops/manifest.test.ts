import { describe, expect, it } from 'vitest';
import {
  backupNames,
  containsAgeIdentity,
  countDifferences,
  decisionsFile,
  isAgeRecipient,
  majorVersion,
  parseRecipients,
  selectExpired,
} from './manifest.ts';
import { pgEnvironment, toolEnvironment, withDatabase } from './settings.ts';

const RECIPIENT = 'age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p';

describe('backup encryption settings', () => {
  it('accepts age public keys and refuses anything else, never echoing a value', () => {
    expect(isAgeRecipient(RECIPIENT)).toBe(true);
    expect(isAgeRecipient('age1short')).toBe(false);
    expect(isAgeRecipient(`age1pq1${'q'.repeat(1960)}`)).toBe(true);
    expect(containsAgeIdentity('AGE-SECRET-KEY-PQ-1MH6N6GHGA')).toBe(true);
    expect(parseRecipients(`${RECIPIENT}, ${RECIPIENT}`)).toEqual({ recipients: [RECIPIENT, RECIPIENT], problems: [] });
    const bad = parseRecipients('not-a-key');
    expect(bad.problems).toHaveLength(1);
    expect(bad.problems[0]).not.toContain('not-a-key');
    expect(parseRecipients(undefined)).toEqual({ recipients: [], problems: [] });
  });

  it('refuses a private age identity configured as a recipient', () => {
    // A synthetic, invalid value built at run time (never a real key).
    const identity = `AGE-SECRET-KEY-1${'Q'.repeat(58)}`;
    expect(containsAgeIdentity(identity)).toBe(true);
    const result = parseRecipients(identity);
    expect(result.recipients).toEqual([]);
    expect(result.problems[0]).toMatch(/private key/);
    expect(result.problems[0]).not.toContain('AGE-SECRET-KEY');
  });
});

describe('backup files', () => {
  it('names a backup and its manifest after the snapshot time and ID', () => {
    const names = backupNames('backup', new Date('2026-12-19T08:09:10.123Z'), 'a1b2c3d4e5f6');
    expect(names).toEqual({
      stem: 'coldoutbox-20261219T080910Z-a1b2c3d4e5f6',
      data: 'coldoutbox-20261219T080910Z-a1b2c3d4e5f6.dump.age',
      manifest: 'coldoutbox-20261219T080910Z-a1b2c3d4e5f6.manifest.json',
    });
    expect(backupNames('decisions', new Date('2026-12-19T08:09:10Z'), 'a1b2c3d4e5f6').data).toBe(
      'coldoutbox-decisions-20261219T080910Z-a1b2c3d4e5f6.json.age',
    );
  });

  it('keeps the newest backups and those inside the retention period', () => {
    const now = new Date('2026-12-31T00:00:00Z');
    const day = (d: number) => ({ id: String(d), createdAt: new Date(now.getTime() - d * 86_400_000).toISOString() });
    const all = [day(1), day(20), day(3), day(40), day(15), day(2)];
    const { keep, remove } = selectExpired(all, { keepMin: 2, retentionDays: 14, now });
    expect(keep.map((b) => b.id)).toEqual(['1', '2', '3']);
    expect(remove.map((b) => b.id)).toEqual(['15', '20', '40']);
    // A minimum count is kept even when every backup is old.
    expect(selectExpired([day(100), day(200)], { keepMin: 1, retentionDays: 14, now }).keep.map((b) => b.id)).toEqual([
      '100',
    ]);
  });

  it('lists every table whose restored count differs', () => {
    expect(countDifferences({ leads: 10, users: 2 }, { leads: 10, users: 2, extra: 1 })).toEqual([]);
    expect(countDifferences({ leads: 10, users: 2 }, { leads: 9 })).toEqual([
      'leads: expected 10, found 9',
      'users: expected 2, found no table',
    ]);
  });

  it('reads major versions of servers and tools', () => {
    expect(majorVersion('18.7')).toBe(18);
    expect(majorVersion('pg_dump (PostgreSQL) 17.2')).toBe(17);
    expect(majorVersion('unknown')).toBeNull();
  });

  it('validates a decisions file before applying it', () => {
    const ok = {
      kind: 'coldoutbox-decisions',
      version: 1,
      exportedAt: '2026-12-19T00:00:00Z',
      workspaces: ['00000000-0000-4000-8000-000000000001'],
      suppressions: [
        {
          workspaceId: '00000000-0000-4000-8000-000000000001',
          emailHash: 'a'.repeat(64),
          reason: 'recipient_request',
          createdAt: '2026-12-19',
        },
      ],
      mailboxes: [],
      aiCredentials: [],
      removedSamples: [],
      memberships: [],
    };
    expect(decisionsFile.safeParse(ok).success).toBe(true);
    expect(decisionsFile.safeParse({ ...ok, suppressions: [{ ...ok.suppressions[0], emailHash: 'x' }] }).success).toBe(
      false,
    );
    expect(
      decisionsFile.safeParse({
        ...ok,
        memberships: [{ workspaceId: ok.workspaces[0], userId: ok.workspaces[0], role: 'admin' }],
      }).success,
    ).toBe(false);
  });
});

describe('database tools', () => {
  it('passes the password in the environment, never on the command line, and keeps no other variable', () => {
    process.env.SOME_SECRET_FOR_TEST = 'do-not-pass';
    const env = toolEnvironment(pgEnvironment('postgres://backup:p%40ss@db.internal:6543/coldoutbox?sslmode=require'));
    expect(env).toMatchObject({
      PGHOST: 'db.internal',
      PGPORT: '6543',
      PGUSER: 'backup',
      PGPASSWORD: 'p@ss',
      PGDATABASE: 'coldoutbox',
      PGSSLMODE: 'require',
    });
    expect(env.SOME_SECRET_FOR_TEST).toBeUndefined();
    delete process.env.SOME_SECRET_FOR_TEST;
    expect(withDatabase('postgres://u:p@h:5432/one', 'two')).toBe('postgres://u:p@h:5432/two');
  });
});
