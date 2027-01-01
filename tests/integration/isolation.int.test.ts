/**
 * Data isolation between workspaces (1.59). Two synthetic accounts must never
 * reach each other's rows: not through the API, not through direct requests
 * with guessed IDs, and not through the database role the app runs as.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { errorBody, memberList, sessionStatus, workspaceDetail } from '@coldoutbox/contracts';
import { TestBrowser, apiHarness, type ApiHarness, type SignedIn } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { createDatabase, createPool, listMembers, withDbContext } from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let alice: TestBrowser;
let bob: TestBrowser;
let a: SignedIn;
let b: SignedIn;

const code = (res: { json: () => unknown }) => errorBody.parse(res.json()).error.code;

/** Operational S00 tables. They hold no customer data and carry no workspace identity. */
const OPERATIONAL_TABLES = ['diagnostic_runs', 'sending_server_mode', 'service_heartbeats'];

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url);
  alice = new TestBrowser(h.app);
  bob = new TestBrowser(h.app);
  a = await alice.signIn(h.keys, syntheticIdentity('alice'));
  b = await bob.signIn(h.keys, syntheticIdentity('bob'));
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('through the API', () => {
  it('lets each user open only their own workspace', async () => {
    const own = await alice.request('GET', `/api/v1/workspaces/${a.activeWorkspaceId ?? ''}`);
    expect(workspaceDetail.parse(own.json())).toMatchObject({ role: 'owner', memberCount: 1 });
    const session = sessionStatus.parse((await alice.request('GET', '/api/v1/session')).json()).session;
    expect(session?.workspaces.map((w) => w.id)).toEqual([a.activeWorkspaceId]);
  });

  it.each([
    ['workspace', (id: string) => `/api/v1/workspaces/${id}`],
    ['members', (id: string) => `/api/v1/workspaces/${id}/members`],
  ])('answers 404 for another workspace, exactly as for one that does not exist (%s)', async (_label, path) => {
    const other = await bob.request('GET', path(a.activeWorkspaceId ?? ''));
    const missing = await bob.request('GET', path(randomUUID()));
    expect(other.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(code(other)).toBe('workspace_not_found');
    expect(errorBody.parse(other.json()).error.message).toBe(errorBody.parse(missing.json()).error.message);
  });

  it('refuses to make another workspace the active one', async () => {
    const res = await bob.request('PUT', '/api/v1/session/active-workspace', {
      payload: { workspaceId: a.activeWorkspaceId },
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects malformed workspace IDs before any lookup', async () => {
    expect((await bob.request('GET', '/api/v1/workspaces/not-a-uuid')).statusCode).toBe(422);
  });

  it('lists only the members of the requested workspace', async () => {
    const members = memberList.parse(
      (await alice.request('GET', `/api/v1/workspaces/${a.activeWorkspaceId ?? ''}/members`)).json(),
    );
    expect(members.members.map((m) => m.userId)).toEqual([a.userId]);
    expect(members.members[0]?.isYou).toBe(true);
  });
});

describe('in the database, as the runtime role', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    // One connection, so every transaction below reuses the same pooled session.
    pool = createPool({ connectionString: database.url, max: 1, applicationName: 'isolation', logger: silentLogger });
  });
  afterAll(() => pool.end());

  const counts = async (client: pg.Pool | pg.PoolClient) => {
    const result = await client.query<{ t: string; n: number }>(
      `select 'users' as t, count(*)::int as n from coldoutbox.users
       union all select 'sessions', count(*)::int from coldoutbox.sessions
       union all select 'login_attempts', count(*)::int from coldoutbox.login_attempts
       union all select 'workspaces', count(*)::int from coldoutbox.workspaces
       union all select 'memberships', count(*)::int from coldoutbox.memberships`,
    );
    return Object.fromEntries(result.rows.map((r) => [r.t, r.n]));
  };

  it('sees nothing at all without context (default denial)', async () => {
    expect(await counts(pool)).toEqual({ users: 0, sessions: 0, login_attempts: 0, workspaces: 0, memberships: 0 });
  });

  it('keeps context inside its transaction when one pooled connection alternates between workspaces', async () => {
    const db = createDatabase(pool);
    const seen: string[][] = [];
    for (const [userId, workspaceId] of [
      [a.userId, a.activeWorkspaceId],
      [b.userId, b.activeWorkspaceId],
      [a.userId, a.activeWorkspaceId],
    ] as const) {
      const members = await withDbContext(db, { userId, workspaceId }, (tx) => listMembers(tx, workspaceId ?? ''));
      seen.push(members.map((m) => m.userId));
      // The same connection, outside any transaction, has no context left.
      expect(await counts(pool)).toMatchObject({ workspaces: 0, memberships: 0, users: 0 });
    }
    expect(seen).toEqual([[a.userId], [b.userId], [a.userId]]);

    // A rolled-back transaction leaves no context behind either.
    await expect(
      withDbContext(db, { userId: a.userId, workspaceId: a.activeWorkspaceId }, () =>
        Promise.reject(new Error('rollback on purpose')),
      ),
    ).rejects.toThrow('rollback on purpose');
    expect(await counts(pool)).toMatchObject({ workspaces: 0, memberships: 0 });
  });

  it("cannot read another workspace's members by naming it in the query", async () => {
    const db = createDatabase(pool);
    const leaked = await withDbContext(db, { userId: a.userId, workspaceId: a.activeWorkspaceId }, (tx) =>
      listMembers(tx, b.activeWorkspaceId ?? ''),
    );
    expect(leaked).toEqual([]);
  });

  it('cannot write into another workspace or add itself to one', async () => {
    const db = createDatabase(pool);
    const error = await withDbContext(db, { userId: a.userId, workspaceId: a.activeWorkspaceId }, (tx) =>
      tx.execute(
        `insert into coldoutbox.memberships (workspace_id, user_id, role) values ('${b.activeWorkspaceId ?? ''}', '${a.userId}', 'owner')`,
      ),
    ).then(
      () => null,
      (err: unknown) => err as { cause?: { message?: string } },
    );
    expect(error?.cause?.message).toMatch(/row-level security/);
    const updated = await withDbContext(db, { userId: a.userId, workspaceId: a.activeWorkspaceId }, async (tx) => {
      const result = await tx.execute(
        `update coldoutbox.workspaces set name = 'taken' where id = '${b.activeWorkspaceId ?? ''}' returning id`,
      );
      return result.rows.length;
    });
    expect(updated).toBe(0);
  });

  it('cannot see other users or sessions with only a user context', async () => {
    const db = createDatabase(pool);
    const visible = await withDbContext(db, { userId: a.userId }, async (tx) => {
      const users = await tx.execute('select id from coldoutbox.users');
      const sessions = await tx.execute('select user_id from coldoutbox.sessions');
      return { users: users.rows, sessions: sessions.rows };
    });
    expect(visible.users).toEqual([{ id: a.userId }]);
    expect(new Set(visible.sessions.map((s) => s.user_id))).toEqual(new Set([a.userId]));
  });

  it('cannot turn row security off, bypass it or become the owner role', async () => {
    const client = await pool.connect();
    try {
      await expect(client.query('alter table coldoutbox.memberships disable row level security')).rejects.toThrow();
      await expect(client.query(`set role ${cluster.owner.name}`)).rejects.toThrow();
      const role = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        'select rolbypassrls, rolsuper from pg_roles where rolname = current_user',
      );
      expect(role.rows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
    } finally {
      client.release();
    }
  });

  it('has row security enabled and forced on every table except operational S00 tables', async () => {
    const tables = await pool.query<{ relname: string; enabled: boolean; forced: boolean; owner_is_runtime: boolean }>(
      `select c.relname, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
              pg_get_userbyid(c.relowner) = current_user as owner_is_runtime
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relkind = 'r' order by c.relname`,
    );
    expect(tables.rows.length).toBeGreaterThan(OPERATIONAL_TABLES.length);
    for (const table of tables.rows) {
      expect(table.owner_is_runtime, table.relname).toBe(false);
      if (OPERATIONAL_TABLES.includes(table.relname)) continue;
      expect({ table: table.relname, enabled: table.enabled, forced: table.forced }).toEqual({
        table: table.relname,
        enabled: true,
        forced: true,
      });
    }
  });
});
