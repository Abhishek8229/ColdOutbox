import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { z } from 'zod';
import { commonEnvShape, isPostgresUrl, parseEnv, positiveInt } from '@coldoutbox/runtime';

/**
 * Settings of the `ops` commands. Every connection is optional here; each
 * command says which one it needs:
 * - DATABASE_URL            runtime role (doctor, recovery checks)
 * - DATABASE_MIGRATION_URL  owner role (quarantine, maintenance, recovery release, restore migrations)
 * - DATABASE_BACKUP_URL     read-only backup role with BYPASSRLS (backup, status, decisions export)
 * - DATABASE_ADMIN_URL      administrator (restore into a new database; status fallback)
 */
const optionalUrl = () =>
  z
    .string()
    .trim()
    .optional()
    .refine(
      (v) => v === undefined || isPostgresUrl(v),
      'must be a postgres:// URL that names a user, host and database',
    );

export const opsEnvShape = {
  ...commonEnvShape,
  DATABASE_URL: optionalUrl(),
  DATABASE_MIGRATION_URL: optionalUrl(),
  DATABASE_BACKUP_URL: optionalUrl(),
  DATABASE_ADMIN_URL: optionalUrl(),
  BACKUP_DIR: z.string().trim().min(1).optional(),
  BACKUP_AGE_RECIPIENTS: z.string().trim().optional(),
  BACKUP_AGE_RECIPIENTS_FILE: z.string().trim().min(1).optional(),
  BACKUP_RETENTION_DAYS: positiveInt(14, 3650),
  BACKUP_KEEP_MIN: positiveInt(7, 1000),
  BACKUP_MAX_AGE_HOURS: positiveInt(26, 24 * 365),
  PG_DUMP: z.string().trim().min(1).default('pg_dump'),
  PG_RESTORE: z.string().trim().min(1).default('pg_restore'),
  AGE: z.string().trim().min(1).default('age'),
  MAILBOX_TOKEN_KEYS: z.string().trim().optional(),
  MAILBOX_TOKEN_KEY_ID: z.string().trim().optional(),
};

export type OpsSettings = ReturnType<typeof loadOpsSettings>;

export function loadOpsSettings(env: Record<string, string | undefined>) {
  return parseEnv(opsEnvShape, env);
}

export class OpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpsError';
  }
}

export function requireSetting<T>(value: T | undefined, name: string, purpose: string): T {
  if (value === undefined || value === '') throw new OpsError(`${name} is needed to ${purpose}.`);
  return value;
}

/** The same server and credentials with another database name. */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  return u.toString();
}

export function databaseOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

export function userOf(url: string): string {
  return decodeURIComponent(new URL(url).username);
}

/**
 * libpq settings for a child process (pg_dump, pg_restore), so the password
 * travels in the child's environment and never on its command line, where
 * other users of the host could read it.
 */
export function pgEnvironment(url: string): Record<string, string> {
  const u = new URL(url);
  const env: Record<string, string> = {
    PGHOST: u.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    PGAPPNAME: 'coldoutbox-ops',
  };
  const sslmode = u.searchParams.get('sslmode');
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

/** The environment a tool runs with: PATH and locale from this process, database settings added, nothing else. */
export function toolEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'SystemRoot', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TEMP', 'TMP'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...extra };
}

export interface ToolResult {
  code: number | null;
  stderr: string;
}

/** Wait for a child to exit, keeping the end of its error output (tools never print secrets, but it stays short). */
export function finished(child: ChildProcess, label: string): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', (err) => {
      reject(new OpsError(`${label} could not start (${err.message}). Is it installed and on PATH?`));
    });
    child.on('close', (code) => {
      resolve({ code, stderr: stderr.trim() });
    });
  });
}

/** First line of `<tool> --version`, or null when the tool is missing. */
export async function toolVersion(command: string): Promise<string | null> {
  try {
    const child = spawn(command, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], env: toolEnvironment() });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    const result = await finished(child, command);
    return result.code === 0 ? (out.trim().split('\n')[0] ?? '').trim() || 'unknown' : null;
  } catch {
    return null;
  }
}

export async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertDatabaseName(name: string): string {
  if (!IDENT.test(name))
    throw new OpsError('Database names may use lowercase letters, digits and underscores, starting with a letter.');
  return name;
}
