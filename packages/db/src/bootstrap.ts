import pg from 'pg';
import { assertIdentifier, quoteIdent, quoteLiteral } from './identifiers.ts';

/**
 * One-time cluster preparation, run with an administrator connection:
 * - an owner role that owns the database and runs migrations
 * - a runtime role used by the API and worker, with data access only
 *
 * Every statement is idempotent. Existing role passwords are updated to the
 * supplied values so that local configuration and the database agree.
 */

export interface RoleSpec {
  name: string;
  password: string;
}

export interface BootstrapOptions {
  adminUrl: string;
  database: string;
  owner: RoleSpec;
  runtime: RoleSpec;
  /** Create the database from this template (used by tests for speed). */
  template?: string;
}

async function ensureRole(client: pg.Client, role: RoleSpec, attributes: string): Promise<void> {
  const name = assertIdentifier('Role name', role.name);
  if (role.password.length === 0) throw new Error(`Role ${name} needs a password`);
  const exists = await client.query('select 1 from pg_roles where rolname = $1', [name]);
  const verb = exists.rowCount === 0 ? 'create' : 'alter';
  await client.query(`${verb} role ${quoteIdent(name)} with ${attributes} password ${quoteLiteral(role.password)}`);
}

export async function ensureRoles(adminUrl: string, owner: RoleSpec, runtime: RoleSpec): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl, application_name: 'coldoutbox-bootstrap' });
  await client.connect();
  try {
    // Role statements carry passwords. Keep them out of the server log, even if a
    // statement fails or is slow. Settings apply to this admin session only.
    await client.query(`set log_statement = 'none'`);
    await client.query(`set log_min_duration_statement = -1`);
    await client.query(`set log_min_error_statement = panic`);
    await ensureRole(client, owner, 'login nosuperuser nocreatedb nocreaterole noreplication nobypassrls');
    await ensureRole(client, runtime, 'login nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit');
  } finally {
    await client.end();
  }
}

/** Create the database if missing and restrict who may connect to it. */
export async function ensureDatabase(options: BootstrapOptions): Promise<{ created: boolean }> {
  const database = assertIdentifier('Database name', options.database);
  const owner = assertIdentifier('Owner role', options.owner.name);
  const runtime = assertIdentifier('Runtime role', options.runtime.name);
  const client = new pg.Client({ connectionString: options.adminUrl, application_name: 'coldoutbox-bootstrap' });
  await client.connect();
  let created = false;
  try {
    const exists = await client.query('select 1 from pg_database where datname = $1', [database]);
    if (exists.rowCount === 0) {
      const template = options.template
        ? ` template ${quoteIdent(assertIdentifier('Template', options.template))}`
        : '';
      await client.query(
        `create database ${quoteIdent(database)} owner ${quoteIdent(owner)}${template} encoding 'UTF8'`,
      );
      created = true;
    }
    await client.query(`revoke all on database ${quoteIdent(database)} from public`);
    await client.query(`grant connect on database ${quoteIdent(database)} to ${quoteIdent(runtime)}`);
    await client.query(`revoke temporary on database ${quoteIdent(database)} from ${quoteIdent(runtime)}`);
  } finally {
    await client.end();
  }
  return { created };
}

export async function bootstrapDatabase(options: BootstrapOptions): Promise<{ created: boolean }> {
  await ensureRoles(options.adminUrl, options.owner, options.runtime);
  return ensureDatabase(options);
}
