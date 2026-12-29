/**
 * Isolated PostgreSQL databases for automated tests.
 *
 * Each test run creates its own owner and runtime roles with random passwords
 * and one migrated template database. Each test file then gets a fresh copy of
 * the template, so files never share queues or rows. Everything a run creates
 * carries its run ID and is dropped afterwards. Leftovers from crashed runs
 * older than three hours are swept on the next run.
 *
 * Requires an administrator URL in TEST_DATABASE_ADMIN_URL (CI) or
 * DATABASE_ADMIN_URL (local .env written by pnpm setup:local).
 */
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  buildUrl,
  createLogger,
  ensureDatabase,
  ensureRoles,
  quoteIdent,
  runMigrations,
  type Logger,
} from './workspace.ts';

export interface ClusterInfo {
  adminUrl: string;
  runId: string;
  owner: { name: string; password: string };
  runtime: { name: string; password: string };
  template: string;
}

export interface TestDatabase {
  name: string;
  /** Runtime role URL, as used by the API and worker. */
  url: string;
  /** Owner role URL, as used by migrations. */
  migrationUrl: string;
  drop(): Promise<void>;
}

const PREFIX = 'co_t_';
const STALE_MS = 3 * 60 * 60 * 1000;
export const silentLogger: Logger = createLogger({ service: 'test', level: 'silent', version: 'test' });

export function adminUrlFromEnv(): string {
  const url = process.env.TEST_DATABASE_ADMIN_URL ?? process.env.DATABASE_ADMIN_URL;
  if (!url) {
    throw new Error(
      'Database tests need TEST_DATABASE_ADMIN_URL or DATABASE_ADMIN_URL. Run `pnpm setup:local` first, or set the variable for CI.',
    );
  }
  return url;
}

const secret = () => randomBytes(18).toString('base64url');

async function withAdmin<T>(adminUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl, application_name: 'coldoutbox-test-harness' });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

function runTimestamp(name: string): number | null {
  const match = /^co_t_([0-9a-z]+)_/.exec(name);
  if (!match?.[1]) return null;
  const value = parseInt(match[1].slice(0, -4), 36);
  return Number.isFinite(value) ? value : null;
}

async function dropRunObjects(client: pg.Client, matches: (name: string) => boolean): Promise<void> {
  const dbs = await client.query<{ datname: string }>(`select datname from pg_database where datname like $1`, [
    `${PREFIX}%`,
  ]);
  for (const { datname } of dbs.rows.filter((row) => matches(row.datname))) {
    await client.query(`drop database if exists ${quoteIdent(datname)} with (force)`);
  }
  const roles = await client.query<{ rolname: string }>(`select rolname from pg_roles where rolname like $1`, [
    `${PREFIX}%`,
  ]);
  for (const { rolname } of roles.rows.filter((row) => matches(row.rolname))) {
    await client.query(`drop role if exists ${quoteIdent(rolname)}`);
  }
}

export async function prepareTestCluster(adminUrl: string): Promise<ClusterInfo> {
  const now = Date.now();
  await withAdmin(adminUrl, (client) =>
    dropRunObjects(client, (name) => {
      const started = runTimestamp(name);
      return started !== null && now - started > STALE_MS;
    }),
  );

  const runId = `${now.toString(36)}${randomBytes(2).toString('hex')}`;
  const info: ClusterInfo = {
    adminUrl,
    runId,
    owner: { name: `${PREFIX}${runId}_owner`, password: secret() },
    runtime: { name: `${PREFIX}${runId}_app`, password: secret() },
    template: `${PREFIX}${runId}_template`,
  };
  await ensureRoles(adminUrl, info.owner, info.runtime);
  await ensureDatabase({ adminUrl, database: info.template, owner: info.owner, runtime: info.runtime });
  await runMigrations({
    migrationUrl: buildUrl(adminUrl, info.owner.name, info.owner.password, info.template),
    runtimeRole: info.runtime.name,
    logger: silentLogger,
  });
  return info;
}

/** A fresh database for one test file. `migrated: false` gives an empty database. */
export async function createTestDatabase(
  info: ClusterInfo,
  options: { migrated?: boolean } = {},
): Promise<TestDatabase> {
  const name = `${PREFIX}${info.runId}_${randomBytes(4).toString('hex')}`;
  await ensureDatabase({
    adminUrl: info.adminUrl,
    database: name,
    owner: info.owner,
    runtime: info.runtime,
    ...(options.migrated === false ? {} : { template: info.template }),
  });
  return {
    name,
    url: buildUrl(info.adminUrl, info.runtime.name, info.runtime.password, name),
    migrationUrl: buildUrl(info.adminUrl, info.owner.name, info.owner.password, name),
    drop: () =>
      withAdmin(info.adminUrl, async (client) => {
        await client.query(`drop database if exists ${quoteIdent(name)} with (force)`);
      }),
  };
}

export async function disposeTestCluster(info: ClusterInfo): Promise<void> {
  await withAdmin(info.adminUrl, (client) =>
    dropRunObjects(client, (name) => name.startsWith(`${PREFIX}${info.runId}_`)),
  );
}
