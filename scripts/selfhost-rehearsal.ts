/**
 * S09 self-hosting rehearsal: install, operate, back up, restore, upgrade and
 * roll back ColdOutbox with the production images and Docker Compose only,
 * using synthetic data, as another operator would. Every resource it creates
 * (Compose projects, networks, volumes, a temporary folder) has a unique name
 * and is removed at the end; nothing else on the host is touched, and no
 * provider, mailbox, AI service or payment is contacted.
 *
 *   docker build -t coldoutbox:rehearsal .
 *   node scripts/selfhost-rehearsal.ts --image coldoutbox:rehearsal [--previous-image coldoutbox:previous] [--keep]
 *
 * --previous-image adds the upgrade from that release and the rollback to it.
 * Prints one `SELFHOST-REHEARSAL` JSON line with the measurements.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { newSeedIds, s09SeedSql } from '../tests/support/s09-seed.ts';

const root = resolve(import.meta.dirname, '..');
const composeFile = join(root, 'ops', 'selfhost', 'compose.yaml');
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? null) : null;
};
const image = arg('--image') ?? 'coldoutbox:rehearsal';
const previousImage = arg('--previous-image');
const keep = args.includes('--keep');
const run = randomBytes(3).toString('hex');
const work = mkdtempSync(join(tmpdir(), 'coldoutbox-rehearsal-'));
const keys = join(work, 'keys');
const report: Record<string, unknown> = { image, previousImage, run };
const projects: string[] = [];
const volumes: string[] = [];

function sh(command: string, argv: string[], options: { input?: string; allowFail?: boolean } = {}) {
  const r = spawnSync(command, argv, {
    encoding: 'utf8',
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, COMPOSE_PROGRESS: 'quiet', COMPOSE_ANSI: 'never' },
  });
  if (r.status !== 0 && !options.allowFail) {
    throw new Error(
      `${command} ${argv.slice(0, 8).join(' ')} failed (${String(r.status)}):\n${r.stdout.slice(-3000)}\n${r.stderr.slice(-3000)}`,
    );
  }
  return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const secret = () => randomBytes(24).toString('hex');

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      s.close(() => {
        if (address && typeof address === 'object') done(address.port);
        else fail(new Error('no port'));
      });
    });
  });
}

interface Install {
  project: string;
  envFile: string;
  port: number;
  values: Record<string, string>;
}

function writeEnv(install: Install) {
  writeFileSync(
    install.envFile,
    `${Object.entries(install.values)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')}\n`,
  );
}

async function newInstall(name: string, appEnvFile: string, overrides: Record<string, string> = {}): Promise<Install> {
  const project = `coldoutbox-reh-${run}-${name}`;
  projects.push(project);
  const port = await freePort();
  const install: Install = {
    project,
    envFile: join(work, `${name}.env`),
    port,
    values: {
      COLDOUTBOX_PROJECT: project,
      COLDOUTBOX_IMAGE: image,
      COLDOUTBOX_VERSION: 'rehearsal',
      COLDOUTBOX_HTTP_PORT: String(port),
      COLDOUTBOX_APP_ENV_FILE: appEnvFile,
      COLDOUTBOX_BACKUP_VOLUME: `coldoutbox-reh-${run}-backups`,
      POSTGRES_ADMIN_PASSWORD: secret(),
      COLDOUTBOX_DB_NAME: 'coldoutbox',
      COLDOUTBOX_DB_OWNER_USER: 'coldoutbox_owner',
      COLDOUTBOX_DB_OWNER_PASSWORD: secret(),
      COLDOUTBOX_DB_RUNTIME_USER: 'coldoutbox_app',
      COLDOUTBOX_DB_RUNTIME_PASSWORD: secret(),
      COLDOUTBOX_DB_BACKUP_USER: 'coldoutbox_backup',
      COLDOUTBOX_DB_BACKUP_PASSWORD: secret(),
      ...overrides,
    },
  };
  writeEnv(install);
  return install;
}

const compose = (i: Install, argv: string[], options: { input?: string; allowFail?: boolean } = {}) =>
  sh('docker', ['compose', '-p', i.project, '-f', composeFile, '--env-file', i.envFile, ...argv], options);

const ops = (i: Install, argv: string[], allowFail = false) =>
  compose(i, ['run', '--rm', '-T', '-v', `${keys}:/run/keys:ro`, 'ops', ...argv], { allowFail });

const psql = (i: Install, database: string, sql: string) =>
  compose(
    i,
    ['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-At', '-F', '|'],
    {
      input: sql,
    },
  ).out.trim();

async function timed<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
  const t = performance.now();
  const result = await fn();
  report[`${label}Seconds`] = Number(((performance.now() - t) / 1000).toFixed(1));
  return result;
}

function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Rehearsal check failed: ${message}`);
  console.log(`ok - ${message}`);
}

async function ready(
  i: Install,
  timeoutMs = 120_000,
): Promise<{ status: number; body: { status?: string; checks?: Record<string, string> } }> {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, body: {} as { status?: string; checks?: Record<string, string> } };
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${String(i.port)}/api/v1/health/ready`);
      last = { status: res.status, body: (await res.json()) as { status?: string } };
      if (res.status === 200) return last;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return last;
}

function stats(i: Install) {
  const out = sh('docker', ['stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}']).out;
  return out
    .split('\n')
    .filter((l) => l.startsWith(i.project))
    .map((l) => {
      const [name, cpu, mem] = l.split('|');
      return {
        service: (name ?? '').replace(`${i.project}-`, '').replace(/-\d+$/, ''),
        cpu,
        memory: mem?.split('/')[0]?.trim(),
      };
    });
}

const lastWord = (text: string, pattern: RegExp) => pattern.exec(text)?.[1] ?? '';

async function main() {
  mkdirSync(keys, { recursive: true });
  // The container runs as user 1000, which must read this disposable rehearsal identity.
  chmodSync(keys, 0o755);
  // The backup key pair, made with the image's own age-keygen. The identity stays in this folder, never in a volume.
  const keygen = sh('docker', ['run', '--rm', '--entrypoint', 'age-keygen', image]).out;
  const identity = keygen.split('\n').find((l) => l.startsWith('AGE-SECRET-KEY-')) ?? '';
  const recipient = lastWord(keygen, /public key: (age1[0-9a-z]+)/);
  check(identity && recipient, 'generated an age key pair for the rehearsal');
  writeFileSync(join(keys, 'identity.txt'), `${identity}\n`);
  chmodSync(join(keys, 'identity.txt'), 0o644);
  const appEnv = join(work, 'app.env');
  writeFileSync(
    appEnv,
    [
      'APP_ENV=production',
      'LOG_LEVEL=warn',
      'PUBLIC_ORIGIN=https://coldoutbox.example.com',
      'TRUST_PROXY=172.16.0.0/12',
      'GOOGLE_CLIENT_ID=123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com',
      'MAILBOX_PROVIDERS=off',
      'OUTBOUND_SENDING=off',
      'DOMAIN_CHECKS=off',
      `BACKUP_AGE_RECIPIENTS=${recipient}`,
      '',
    ].join('\n'),
  );
  volumes.push(`coldoutbox-reh-${run}-backups`);

  // ---- A clean installation ------------------------------------------------
  const a = await newInstall('a', appEnv);
  await timed('install', () => compose(a, ['up', '-d', '--wait', '--no-build']));
  const health = await ready(a);
  check(health.status === 200 && health.body.status === 'ready', 'a clean installation is ready');
  const page = await fetch(`http://127.0.0.1:${String(a.port)}/`, { headers: { accept: 'text/html' } });
  check(
    page.status === 200 && (page.headers.get('content-security-policy') ?? '').includes("default-src 'self'"),
    'the web app is served with its security headers',
  );
  const auth = (await (await fetch(`http://127.0.0.1:${String(a.port)}/api/v1/auth/config`)).json()) as Record<
    string,
    unknown
  >;
  report.signIn = auth.signIn ?? auth.state ?? auth;
  const doctor = ops(a, ['doctor'], true);
  report.doctorClean = doctor.out.split('\n').filter((l) => /^(FAIL|WARN)/.test(l));
  if (doctor.status !== 0) console.log(doctor.out, doctor.err);
  check(doctor.status === 0, 'ops doctor finds no problem on a clean installation');

  // Synthetic data: 12,000 contacts and 50 more in a second workspace, nine mailboxes, every open message state.
  const ids = newSeedIds();
  await timed('seed', () => psql(a, 'coldoutbox', s09SeedSql(ids, { leadsA: 12_000, leadsB: 50 })));
  psql(
    a,
    'coldoutbox',
    `insert into pgboss.job (name, data, start_after) select 'diagnostic-run', '{}'::jsonb, now() + interval '1 day' from generate_series(1, 3);`,
  );
  const status = JSON.parse(ops(a, ['status', '--json']).out) as {
    size: { leads: number };
    database: { sizeBytes: number };
  };
  check(status.size.leads === 12_050, 'ops status counts 12,050 leads across two workspaces');
  report.databaseMiB = Number((status.database.sizeBytes / 1_048_576).toFixed(1));
  report.statsAfterSeed = stats(a);

  // ---- Backup -------------------------------------------------------------
  const backup = await timed('backup', () => ops(a, ['backup']).out);
  const file = lastWord(backup, /written: (coldoutbox-\S+\.dump\.age)/);
  check(file, 'ops backup wrote an encrypted backup');
  report.backupMiB = Number(lastWord(backup, /\(([\d.]+) MiB/));
  const verified = await timed(
    'verify',
    () => ops(a, ['backup:verify', `/backups/${file}`, '--identity', '/run/keys/identity.txt']).out,
  );
  check(
    /verified: checksum matches, decrypted/.test(verified),
    'the backup decrypts with the offline identity and pg_restore reads it',
  );
  const checksumOnly = ops(a, ['backup:verify', `/backups/${file}`], true);
  check(checksumOnly.status === 0, 'the checksum alone verifies without the identity');

  // After the backup the live installation moves on: an opt-out, a disconnected mailbox, a removed member.
  psql(
    a,
    'coldoutbox',
    `insert into coldoutbox.suppressions (workspace_id, email_hash, reason) values ('${ids.workspaceA}', repeat('d', 64), 'recipient_request');
     update coldoutbox.mailboxes set status = 'disconnected', status_reason = 'disconnected_by_user' where id = '${ids.mailboxes[0] ?? ''}';
     delete from coldoutbox.memberships where workspace_id = '${ids.workspaceA}' and user_id = '${ids.ownerB}';`,
  );
  const decisions = lastWord(ops(a, ['decisions:export']).out, /written: (coldoutbox-decisions-\S+\.json\.age)/);
  check(decisions, 'ops decisions:export wrote the newer opt-outs and removed access');

  // ---- Holds and quarantine ------------------------------------------------
  ops(a, ['maintenance:on', '--note', 'Rehearsal upgrade']);
  check(
    psql(a, 'coldoutbox', 'select hold_kind from coldoutbox.installation_state;') === 'maintenance',
    'the maintenance hold is recorded',
  );
  ops(a, ['maintenance:off']);
  ops(a, ['quarantine', ids.workspaceB, '--reason', 'Rehearsal abuse report', '--reference', 'case-1']);
  check(
    psql(
      a,
      'coldoutbox',
      `select (select count(*) from coldoutbox.workspace_quarantines where released_at is null) || '/' ||
              (select count(*) from coldoutbox.workspace_sending where workspace_id = '${ids.workspaceB}' and stopped_at is not null);`,
    ) === '1/1',
    'a quarantine stops that workspace only',
  );
  ops(a, ['quarantine:release', ids.workspaceB, '--note', 'Reviewed']);

  // ---- Restore into an isolated installation --------------------------------
  const b = await newInstall('b', appEnv);
  compose(b, ['up', '-d', '--wait', '--no-build', 'postgres']);
  const restored = await timed(
    'restore',
    () =>
      ops(b, [
        'restore',
        `/backups/${file}`,
        '--identity',
        '/run/keys/identity.txt',
        '--database',
        'coldoutbox',
        '--decisions',
        `/backups/${decisions}`,
      ]).out,
  );
  const restoreReport = JSON.parse(restored.slice(0, restored.indexOf('\n\nRestored'))) as {
    timingsMs: Record<string, number>;
    jobsRemoved: number;
  };
  report.restoreTimingsMs = restoreReport.timingsMs;
  check(restoreReport.jobsRemoved === 3, 'the restore removed the three old jobs');
  await timed('restoredStart', () => compose(b, ['up', '-d', '--wait', '--no-build']));
  check((await ready(b)).status === 200, 'the restored installation is ready');
  const q = (sql: string) => psql(b, 'coldoutbox', sql);
  check(q('select hold_kind from coldoutbox.installation_state;') === 'recovery', 'the recovery hold is on');
  check(q('select count(*) from coldoutbox.leads;') === '12050', 'all 12,050 leads are back');
  const intents = q(
    `select status || ':' || coalesce(reason, '-') || ':' || count(*) from coldoutbox.send_intents group by status, reason order by 1;`,
  );
  report.restoredIntents = intents.split('\n');
  check(
    !/^scheduled|^submitting|^waiting/m.test(intents),
    'no message is scheduled, submitting or waiting after the restore',
  );
  check(q('select count(*) from coldoutbox.send_schedule;') === '0', 'the dispatch schedule is empty');
  check(
    q("select count(*) from pgboss.job where state in ('created', 'retry', 'active') and name = 'diagnostic-run';") ===
      '0',
    'old jobs never resume',
  );
  check(
    q("select count(*) from coldoutbox.suppressions where email_hash = repeat('d', 64);") === '1',
    'the opt-out made after the backup is kept',
  );
  check(
    q(`select status from coldoutbox.mailboxes where id = '${ids.mailboxes[0] ?? ''}';`) === 'disconnected',
    'the mailbox disconnected after the backup stays disconnected',
  );
  check(
    q(
      `select count(*) from coldoutbox.memberships where workspace_id = '${ids.workspaceA}' and user_id = '${ids.ownerB}';`,
    ) === '0',
    'the member removed after the backup has no access',
  );
  check(
    q('select count(*) from coldoutbox.workspace_sending where stopped_at is null;') === '0',
    'every workspace is stopped',
  );
  check(
    q("select status || ':' || count(*) from coldoutbox.payment_orders group by status order by status;") ===
      'paid:1\npending:1',
    'payments are restored as they were, not changed',
  );
  const attemptsBefore = q('select count(*) from coldoutbox.send_attempts;');
  await new Promise((r) => setTimeout(r, 15_000));
  check(
    q('select count(*) from coldoutbox.send_attempts;') === attemptsBefore &&
      q("select count(*) from coldoutbox.send_intents where status in ('scheduled','submitting');") === '0',
    'with the worker running, nothing moves for 15 s',
  );
  const recovery = ops(b, ['recovery:check']).out;
  report.recoveryCheck = recovery.split('\n');
  check(/To reconcile/.test(recovery), 'ops recovery:check lists what to reconcile');
  ops(b, ['recovery:release', '--confirm']);
  check(
    q("select coalesce(hold_kind, 'none') from coldoutbox.installation_state;") === 'none',
    'the recovery hold ends only on confirmation',
  );
  report.statsRestored = stats(b);

  // ---- Upgrade from the previous release and roll back to it ----------------
  if (previousImage) {
    const c = await newInstall('c', appEnv, { COLDOUTBOX_IMAGE: previousImage });
    await timed('previousInstall', () => compose(c, ['up', '-d', '--wait', '--no-build', 'api']));
    compose(c, ['up', '-d', '--no-build', 'worker']);
    check((await ready(c)).status === 200, 'the previous release is installed and ready');
    const cIds = newSeedIds();
    psql(c, 'coldoutbox', s09SeedSql(cIds, { leadsA: 500, leadsB: 50 }));
    const upgradeTools: Install = {
      ...c,
      envFile: join(work, 'c-tools.env'),
      values: { ...c.values, COLDOUTBOX_IMAGE: image },
    };
    writeEnv(upgradeTools);
    // Pre-upgrade: drain the worker, then a backup with the new release's tools.
    await timed('drain', () => compose(c, ['stop', 'worker']));
    const pre = lastWord(ops(upgradeTools, ['backup']).out, /written: (coldoutbox-\S+\.dump\.age)/);
    check(pre, 'a pre-upgrade backup of the previous release was written');
    c.values.COLDOUTBOX_IMAGE = image;
    writeEnv(c);
    await timed('upgrade', () => compose(c, ['up', '-d', '--wait', '--no-build']));
    check((await ready(c)).status === 200, 'the upgraded installation is ready');
    const shipped = readdirSync(join(root, 'packages', 'db', 'migrations')).filter((f) => f.endsWith('.sql')).length;
    check(
      psql(c, 'coldoutbox', 'select count(*) from drizzle.__drizzle_migrations;') === String(shipped),
      `the upgrade applied all ${String(shipped)} migrations`,
    );
    check(ops(c, ['doctor'], true).status === 0, 'ops doctor passes after the upgrade');
    // Rollback: the previous release checks the schema strictly and reports not ready on it ...
    c.values.COLDOUTBOX_IMAGE = previousImage;
    writeEnv(c);
    compose(c, ['up', '-d', '--no-build', '--no-deps', 'api']);
    const strict = await ready(c, 20_000);
    report.previousOnNewSchema = strict;
    check(strict.status === 503, 'the previous release refuses the newer schema instead of running on it');
    // ... so it rolls back onto the pre-upgrade backup, restored without migrations into a new database.
    await timed('rollbackRestore', () =>
      ops(upgradeTools, [
        'restore',
        `/backups/${pre}`,
        '--identity',
        '/run/keys/identity.txt',
        '--database',
        'coldoutbox_rollback',
        '--no-migrate',
      ]),
    );
    c.values.COLDOUTBOX_DB_NAME = 'coldoutbox_rollback';
    writeEnv(c);
    await timed('rollback', () =>
      compose(c, ['up', '-d', '--no-build', '--force-recreate', 'migrate', 'api', 'worker']),
    );
    check((await ready(c)).status === 200, 'the previous release runs on the restored pre-upgrade data');
    check(
      psql(c, 'coldoutbox_rollback', 'select count(*) from coldoutbox.leads;') === '550',
      'the rolled-back data has every lead of the backup',
    );
    check(
      psql(c, 'coldoutbox_rollback', 'select count(*) from coldoutbox.workspace_sending where stopped_at is null;') ===
        '0',
      'the rolled-back workspaces are stopped',
    );
    // And forward again.
    c.values.COLDOUTBOX_IMAGE = image;
    writeEnv(c);
    await timed('rollForward', () => compose(c, ['up', '-d', '--wait', '--no-build', '--force-recreate']));
    check((await ready(c)).status === 200, 'rolling forward again works');
  }
  console.log(`SELFHOST-REHEARSAL ${JSON.stringify(report)}`);
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  console.error(err instanceof Error ? err.message : err);
} finally {
  if (keep) console.log(`Kept for inspection: ${projects.join(', ')} and ${work}`);
  else {
    for (const project of projects.reverse())
      sh(
        'docker',
        [
          'compose',
          '-p',
          project,
          '-f',
          composeFile,
          '--env-file',
          join(work, `${project.split('-').pop() ?? ''}.env`),
          'down',
          '--volumes',
          '--remove-orphans',
        ],
        { allowFail: true },
      );
    for (const volume of volumes) sh('docker', ['volume', 'rm', '-f', volume], { allowFail: true });
    rmSync(work, { recursive: true, force: true });
  }
}
process.exitCode = failed ? 1 : 0;
