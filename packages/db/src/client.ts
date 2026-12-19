import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Logger } from '@coldoutbox/runtime';
import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface PoolOptions {
  connectionString: string;
  max: number;
  applicationName: string;
  logger: Logger;
  /** Upper bound for any single statement. Defaults to 15 seconds. */
  statementTimeoutMs?: number;
}

/** A bounded connection pool. Idle-client errors are logged instead of crashing the process. */
export function createPool(options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max,
    application_name: options.applicationName,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: options.statementTimeoutMs ?? 15_000,
  });
  pool.on('error', (err) => {
    options.logger.error({ err }, 'idle database client error');
  });
  return pool;
}

export function createDatabase(pool: pg.Pool): Database {
  return drizzle({ client: pool, schema });
}

export interface DatabaseCheck {
  reachable: boolean;
  latencyMs: number | null;
  serverVersion: string | null;
}

/** Round-trip check with its own short timeout. Never throws. */
export async function checkDatabase(pool: pg.Pool, timeoutMs = 2_000): Promise<DatabaseCheck> {
  const started = performance.now();
  let client: pg.PoolClient | undefined;
  try {
    client = await pool.connect();
    // Session setting on a pooled connection: reset before the client goes back to the pool.
    await client.query(`set statement_timeout = ${String(Math.trunc(timeoutMs))}`);
    const result = await client.query<{ version: string }>(`select current_setting('server_version') as version`);
    await client.query('reset statement_timeout');
    return {
      reachable: true,
      latencyMs: Math.round(performance.now() - started),
      serverVersion: result.rows[0]?.version ?? null,
    };
  } catch {
    // Discard the connection: its session state is unknown after a failure.
    client?.release(true);
    client = undefined;
    return { reachable: false, latencyMs: null, serverVersion: null };
  } finally {
    client?.release();
  }
}
