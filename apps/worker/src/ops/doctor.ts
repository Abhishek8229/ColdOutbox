import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, statfs, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlausibleGoogleClientId } from '@coldoutbox/providers';
import { createPool, getMigrationStatus, SCHEMA_COMPAT_FLOOR } from '@coldoutbox/db';
import { postmasterGaps, type Logger } from '@coldoutbox/runtime';
import { newestBackupAgeHours } from './backup.ts';
import { containsAgeIdentity, majorVersion, parseRecipients } from './manifest.ts';
import { finished, toolVersion, userOf, type OpsSettings } from './settings.ts';

/**
 * `ops doctor` (pnpm ops:doctor, or `docker compose run --rm ops doctor`):
 * a preflight of one installation's settings, database, roles, row security,
 * worker, backups and tools. Reports problems by setting name and never
 * prints a secret. Exit code 1 when anything must be fixed.
 */

export type Level = 'pass' | 'warn' | 'fail' | 'info';
export interface Finding {
  level: Level;
  area: string;
  message: string;
}

const PLACEHOLDER = /replace[-_]?with|change[-_]?me|placeholder|^example$|^secret$|^password$|xxxxx/i;
const SECRET_SETTINGS = [
  'MAILBOX_TOKEN_KEYS',
  'GOOGLE_MAILBOX_CLIENT_SECRET',
  'MICROSOFT_MAILBOX_CLIENT_SECRET',
  'POSTMASTER_GOOGLE_CLIENT_SECRET',
  'TRIAL_NETWORK_KEY',
  'WIRO_OPERATOR_KEY',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
];
/** Operational tables without customer data; every other table must have forced row security. */
const OPERATIONAL_TABLES = new Set(['service_heartbeats', 'diagnostic_runs', 'sending_server_mode']);

const here = fileURLToPath(new URL('.', import.meta.url));
const fromSource = import.meta.url.endsWith('.ts');

/** Run the API's or worker's own configuration check with this environment. */
async function checkProcessConfig(service: 'api' | 'worker', env: NodeJS.ProcessEnv): Promise<Finding> {
  const main = fromSource
    ? resolve(here, service === 'api' ? '../../../api/src/main.ts' : '../main.ts')
    : resolve(here, service === 'api' ? '../../../api/dist/main.js' : '../main.js');
  if (!existsSync(main))
    return { level: 'warn', area: 'configuration', message: `${service}: not installed here, not checked` };
  const args = [...(fromSource ? ['--conditions=@coldoutbox/source'] : []), main, '--check-config'];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  const result = await finished(child, `${service} configuration check`);
  if (result.code === 0) return { level: 'pass', area: 'configuration', message: `${service}: settings are valid` };
  const detail = (result.stderr || out).replace(/^Invalid configuration:\s*/i, '').trim();
  return { level: 'fail', area: 'configuration', message: `${service}: ${detail}` };
}

function productionChecks(env: NodeJS.ProcessEnv): Finding[] {
  const out: Finding[] = [];
  const origin = env.PUBLIC_ORIGIN ?? '';
  try {
    const host = new URL(origin).hostname;
    if (/(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/.test(host))
      out.push({
        level: 'warn',
        area: 'public address',
        message: `PUBLIC_ORIGIN uses a reserved name (${host}); use your real domain.`,
      });
    else out.push({ level: 'pass', area: 'public address', message: `PUBLIC_ORIGIN is ${origin}` });
  } catch {
    // The configuration check reports a missing or malformed origin.
  }
  if (!env.GOOGLE_CLIENT_ID)
    out.push({
      level: 'fail',
      area: 'sign-in',
      message: 'GOOGLE_CLIENT_ID is not set, so nobody can sign in. Create a Google OAuth web client for this domain.',
    });
  else if (!isPlausibleGoogleClientId(env.GOOGLE_CLIENT_ID))
    out.push({
      level: 'fail',
      area: 'sign-in',
      message: 'GOOGLE_CLIENT_ID does not look like a Google web client ID.',
    });
  else
    out.push({
      level: 'pass',
      area: 'sign-in',
      message: `Google sign-in is set. Its Authorized JavaScript origin must be exactly ${origin || 'PUBLIC_ORIGIN'}.`,
    });
  if (!env.TRUST_PROXY)
    out.push({
      level: 'warn',
      area: 'proxy',
      message:
        'TRUST_PROXY is not set: behind a reverse proxy every visitor shares one rate limit. Set it to the proxy address.',
    });
  for (const key of SECRET_SETTINGS) {
    const value = env[key];
    if (value && PLACEHOLDER.test(value))
      out.push({ level: 'fail', area: 'secrets', message: `${key} holds a placeholder. Generate a real value.` });
  }
  if (env.AUTH_TEST_IDP_KEYS)
    out.push({
      level: 'fail',
      area: 'sign-in',
      message: 'AUTH_TEST_IDP_KEYS (test sign-in) must not be set in production.',
    });
  return out;
}

function sendingFinding(outbound: string): Finding {
  if (outbound === 'live')
    return {
      level: 'pass',
      area: 'sending',
      message:
        'Sending: live. Real email goes through connected mailboxes, each under a daily limit a person chose. A workspace with mail waiting from before stays stopped until someone there resumes it.',
    };
  return {
    level: 'info',
    area: 'sending',
    message: `Sending: ${outbound}. ${outbound === 'off' ? 'Nothing is launched or sent. To send, set MAILBOX_PROVIDERS=live and OUTBOUND_SENDING=live for the API and the worker, then restart them; nothing already waiting goes out until someone resumes it.' : 'Only the local simulator receives mail; no real email is sent.'}`,
  };
}

function researchFinding(research: string): Finding {
  if (research === 'live')
    return {
      level: 'pass',
      area: 'research',
      message:
        'Company research: live. The worker reads one public https page a person names, with AI off too; it needs outbound HTTPS and DNS.',
    };
  return {
    level: 'info',
    area: 'research',
    message:
      research === 'off'
        ? 'Company research: off. To turn it on, set COMPANY_RESEARCH=live for the API and the worker, then restart them. It needs no AI and no key.'
        : `Company research: ${research}. Only fixed pages of reserved example domains are read.`,
  };
}

export function capabilityFindings(env: NodeJS.ProcessEnv): Finding[] {
  const mode = (key: string, fallback = 'off') => env[key] || fallback;
  const out: Finding[] = [
    {
      level: 'info',
      area: 'mail',
      message: `Mailbox connections: ${mode('MAILBOX_PROVIDERS')}.`,
    },
    sendingFinding(mode('OUTBOUND_SENDING')),
    researchFinding(mode('COMPANY_RESEARCH')),
    {
      level: 'info',
      area: 'optional',
      message: `AI drafts ${mode('AI_DRAFTS')}, hosted AI ${mode('HOSTED_AI')}, trial ${mode('TRIAL_GRANTS')}, payments ${mode('PAYMENTS')}, blocklists ${mode('BLOCKLIST_MONITOR')}, website analytics ${mode('WEBSITE_ANALYTICS')}. Manual work needs none of them.`,
    },
  ];
  if (mode('OUTBOUND_SENDING') === 'live')
    out.push({
      level: 'warn',
      area: 'mail',
      message:
        'Live sending is on. Keep it on only after the provider, permission and recipient checks in ARCHITECTURE.md are cleared.',
    });
  if (mode('MAILBOX_PROVIDERS') === 'live' && env.PUBLIC_ORIGIN)
    out.push({
      level: 'info',
      area: 'mail',
      message: `Register these redirect URIs exactly: ${env.PUBLIC_ORIGIN}/api/v1/mailbox-oauth/google/callback and ${env.PUBLIC_ORIGIN}/api/v1/mailbox-oauth/microsoft/callback`,
    });
  // S10: Google Postmaster Tools, read-only and optional; missing settings leave it idle, never stop the server.
  // The API and worker start normally and nothing connects until they are set.
  const postmaster = mode('POSTMASTER_TOOLS');
  if (postmaster === 'live' || postmaster === 'simulated') {
    const gaps = postmasterGaps({
      POSTMASTER_TOOLS: postmaster,
      POSTMASTER_GOOGLE_CLIENT_ID: env.POSTMASTER_GOOGLE_CLIENT_ID,
      POSTMASTER_GOOGLE_CLIENT_SECRET: env.POSTMASTER_GOOGLE_CLIENT_SECRET,
      MAILBOX_TOKEN_KEYS: env.MAILBOX_TOKEN_KEYS,
      MAILBOX_TOKEN_KEY_ID: env.MAILBOX_TOKEN_KEY_ID,
    });
    out.push(
      ...gaps.map((message) => ({
        level: 'warn' as const,
        area: 'postmaster',
        message: `Postmaster Tools is ${postmaster} but idle: ${message}. Set it for the API and the worker, then restart them.`,
      })),
    );
    if (gaps.length === 0)
      out.push({
        level: 'pass',
        area: 'postmaster',
        message: `Postmaster Tools: ${postmaster} (read-only statistics). Register this redirect URI exactly: ${env.PUBLIC_ORIGIN ?? '<PUBLIC_ORIGIN>'}/api/v1/postmaster-oauth/callback`,
      });
    if (
      postmaster === 'live' &&
      env.POSTMASTER_GOOGLE_CLIENT_ID &&
      env.POSTMASTER_GOOGLE_CLIENT_ID === env.GOOGLE_MAILBOX_CLIENT_ID
    )
      out.push({
        level: 'warn',
        area: 'postmaster',
        message:
          'POSTMASTER_GOOGLE_CLIENT_ID is the mailbox client. Use a client of its own: with a shared client ColdOutbox cannot revoke a Postmaster authorization without also ending mailbox permissions.',
      });
  } else {
    out.push({
      level: 'info',
      area: 'postmaster',
      message:
        'Postmaster Tools: off. To turn it on, set POSTMASTER_TOOLS=live with POSTMASTER_GOOGLE_CLIENT_ID, POSTMASTER_GOOGLE_CLIENT_SECRET (a Google client of its own) and the token keys.',
    });
  }
  const identityIn = Object.entries(env)
    .filter(([, v]) => typeof v === 'string' && containsAgeIdentity(v))
    .map(([k]) => k);
  if (identityIn.length > 0)
    out.push({
      level: 'fail',
      area: 'backup',
      message: `${identityIn.join(', ')} holds an age identity (the backup decryption key). Keep it off this host; only the public recipient belongs here.`,
    });
  return out;
}

async function databaseFindings(
  s: OpsSettings,
  log: Logger,
): Promise<{ findings: Finding[]; serverMajor: number | null }> {
  const out: Finding[] = [];
  if (!s.DATABASE_URL)
    return { findings: [{ level: 'fail', area: 'database', message: 'DATABASE_URL is not set.' }], serverMajor: null };
  const pool = createPool({
    connectionString: s.DATABASE_URL,
    max: 1,
    applicationName: 'coldoutbox-doctor',
    logger: log,
  });
  let serverMajor: number | null = null;
  try {
    const v = await pool.query<{ version: string }>(`select current_setting('server_version') as version`);
    serverMajor = majorVersion(v.rows[0]?.version ?? '');
    out.push({
      level: serverMajor !== null && serverMajor >= 18 ? 'pass' : 'warn',
      area: 'database',
      message: `Reachable, PostgreSQL ${v.rows[0]?.version ?? 'unknown'}${serverMajor !== null && serverMajor < 18 ? ' (ColdOutbox is tested on 18)' : ''}`,
    });
    const m = await getMigrationStatus(pool);
    if (!m.consistent) out.push({ level: 'fail', area: 'migrations', message: m.problems.join(' ') });
    else if (m.pending > 0)
      out.push({
        level: 'fail',
        area: 'migrations',
        message: `${String(m.pending)} migration(s) pending. Run the migrate service (or pnpm db:migrate).`,
      });
    else
      out.push({
        level: 'pass',
        area: 'migrations',
        message: `${String(m.applied)} applied${m.ahead > 0 ? `, ${String(m.ahead)} newer than this release (compatible)` : ''}; this release needs at least ${String(SCHEMA_COMPAT_FLOOR)}`,
      });
    const role = await pool.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
      owned: number;
    }>(
      `select r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
              (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname in ('coldoutbox', 'pgboss') and c.relowner = r.oid) as owned
         from pg_roles r where r.rolname = current_user`,
    );
    const r = role.rows[0];
    if (!r || r.rolsuper || r.rolbypassrls || r.rolcreaterole || r.rolcreatedb || r.owned > 0)
      out.push({
        level: 'fail',
        area: 'roles',
        message:
          'The runtime role (DATABASE_URL) must not be a superuser, bypass row security, create roles or databases, or own tables.',
      });
    else out.push({ level: 'pass', area: 'roles', message: 'The runtime role has data access only' });
    if (s.DATABASE_MIGRATION_URL && userOf(s.DATABASE_MIGRATION_URL) === userOf(s.DATABASE_URL))
      out.push({
        level: 'fail',
        area: 'roles',
        message: 'DATABASE_MIGRATION_URL and DATABASE_URL must use different roles.',
      });
    const unforced = await pool.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coldoutbox' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity) order by 1`,
    );
    const missing = unforced.rows.map((x) => x.relname).filter((name) => !OPERATIONAL_TABLES.has(name));
    out.push(
      missing.length > 0
        ? { level: 'fail', area: 'row security', message: `Not forced on: ${missing.join(', ')}` }
        : { level: 'pass', area: 'row security', message: 'Enabled and forced on every workspace table' },
    );
    const hb = await pool.query<{ age: string | null }>(
      `select extract(epoch from now() - max(last_seen_at))::text as age from coldoutbox.service_heartbeats
        where service = 'worker' and stopped_at is null`,
    );
    const age = hb.rows[0]?.age === null || hb.rows[0]?.age === undefined ? null : Number(hb.rows[0].age);
    out.push(
      age === null
        ? { level: 'warn', area: 'worker', message: 'No running worker has reported yet. Start the worker service.' }
        : age > 60
          ? {
              level: 'warn',
              area: 'worker',
              message: `The last worker heartbeat is ${String(Math.round(age))} s old. Check the worker.`,
            }
          : { level: 'pass', area: 'worker', message: `Heartbeat ${String(Math.round(age))} s ago` },
    );
    const hold = await pool
      .query<{ hold_kind: string | null }>(`select hold_kind from coldoutbox.installation_state where id = 1`)
      .catch(() => null);
    const kind = hold?.rows[0]?.hold_kind ?? null;
    if (kind)
      out.push({
        level: 'warn',
        area: 'hold',
        message: `A ${kind} hold pauses sending, AI requests and purchases. End it with ops ${kind === 'recovery' ? 'recovery:release' : 'maintenance:off'} when ready.`,
      });
  } catch (err) {
    out.push({
      level: 'fail',
      area: 'database',
      message: `Cannot use DATABASE_URL (${err instanceof Error ? err.message.replace(/postgres(ql)?:\/\/\S+/g, '<url>') : 'unknown error'}).`,
    });
  } finally {
    await pool.end();
  }
  return { findings: out, serverMajor };
}

async function backupFindings(s: OpsSettings, serverMajor: number | null, production: boolean): Promise<Finding[]> {
  const out: Finding[] = [];
  if (!s.BACKUP_DIR) {
    out.push({
      level: 'warn',
      area: 'backup',
      message:
        'BACKUP_DIR is not set, so ops backup cannot run. Configure it, or record your own encrypted off-host backup and restore test.',
    });
    return out;
  }
  const dir = resolve(s.BACKUP_DIR);
  try {
    await mkdir(dir, { recursive: true });
    const probe = join(dir, `.doctor-${String(process.pid)}`);
    await writeFile(probe, 'ok');
    await rm(probe, { force: true });
    const fs = await statfs(dir);
    const free = fs.bavail * fs.bsize;
    out.push({
      level: free < 2 * 1024 ** 3 ? 'warn' : 'pass',
      area: 'backup',
      message: `BACKUP_DIR is writable, ${(free / 1024 ** 3).toFixed(1)} GiB free. Copy backups off this host as well.`,
    });
  } catch {
    out.push({ level: 'fail', area: 'backup', message: 'BACKUP_DIR cannot be written.' });
  }
  const recipients = parseRecipients(s.BACKUP_AGE_RECIPIENTS);
  if (recipients.problems.length > 0)
    out.push(...recipients.problems.map((m) => ({ level: 'fail' as const, area: 'backup', message: m })));
  else if (recipients.recipients.length === 0 && !s.BACKUP_AGE_RECIPIENTS_FILE)
    out.push({
      level: 'fail',
      area: 'backup',
      message: 'Set BACKUP_AGE_RECIPIENTS to an age public key (age1...); backups are never written unencrypted.',
    });
  else out.push({ level: 'pass', area: 'backup', message: 'Backups are encrypted to the configured age recipient(s)' });
  if (!s.DATABASE_BACKUP_URL && !s.DATABASE_ADMIN_URL)
    out.push({
      level: 'fail',
      area: 'backup',
      message: 'Set DATABASE_BACKUP_URL (the read-only backup role) so backups can read every workspace.',
    });
  const [dump, restore, age] = await Promise.all([
    toolVersion(s.PG_DUMP),
    toolVersion(s.PG_RESTORE),
    toolVersion(s.AGE),
  ]);
  const missing = [...(dump ? [] : ['pg_dump']), ...(restore ? [] : ['pg_restore']), ...(age ? [] : ['age'])];
  if (missing.length > 0)
    out.push({
      level: production ? 'fail' : 'warn',
      area: 'tools',
      message: `${missing.join(', ')} not found. Use the container (docker compose run --rm ops ...), which ships them.`,
    });
  else {
    const dumpMajor = majorVersion(dump ?? '');
    out.push(
      serverMajor !== null && dumpMajor !== null && dumpMajor < serverMajor
        ? {
            level: 'fail',
            area: 'tools',
            message: `pg_dump ${String(dumpMajor)} is older than the server (${String(serverMajor)}).`,
          }
        : { level: 'pass', area: 'tools', message: `${dump ?? ''}; age ${age ?? ''}` },
    );
  }
  const newest = await newestBackupAgeHours(dir);
  out.push(
    newest === null
      ? { level: 'warn', area: 'backup', message: 'No backup yet. Run ops backup, then test a restore.' }
      : newest > s.BACKUP_MAX_AGE_HOURS
        ? {
            level: 'warn',
            area: 'backup',
            message: `The newest backup is ${newest.toFixed(1)} h old (limit ${String(s.BACKUP_MAX_AGE_HOURS)} h).`,
          }
        : { level: 'pass', area: 'backup', message: `Newest backup ${newest.toFixed(1)} h old` },
  );
  return out;
}

export async function runDoctor(s: OpsSettings, env: NodeJS.ProcessEnv, log: Logger): Promise<Finding[]> {
  const production = s.APP_ENV === 'production';
  const findings: Finding[] = [];
  findings.push(await checkProcessConfig('api', env), await checkProcessConfig('worker', env));
  if (production) findings.push(...productionChecks(env));
  findings.push(...capabilityFindings(env));
  const db = await databaseFindings(s, log);
  findings.push(...db.findings);
  findings.push(...(await backupFindings(s, db.serverMajor, production)));
  findings.push({
    level: 'info',
    area: 'administration',
    message:
      'There is no web administrator. Installation actions (quarantine, holds, restore) need these ops commands and the database credentials on this host.',
  });
  return findings;
}

export function formatFindings(findings: Finding[]): { text: string; failed: number; warned: number } {
  const label: Record<Level, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', info: 'INFO' };
  const failed = findings.filter((f) => f.level === 'fail').length;
  const warned = findings.filter((f) => f.level === 'warn').length;
  const text = [
    ...findings.map((f) => `${label[f.level].padEnd(5)} ${f.area.padEnd(15)} ${f.message}`),
    '',
    failed > 0
      ? `${String(failed)} problem(s) to fix, ${String(warned)} warning(s).`
      : `No problems. ${String(warned)} warning(s).`,
  ].join('\n');
  return { text, failed, warned };
}
