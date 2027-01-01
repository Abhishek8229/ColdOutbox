/**
 * `ops`: installation administration for self-hosting operators (S09).
 *
 *   pnpm ops <command> [options]                       from a checkout (reads .env)
 *   docker compose run --rm ops <command> [options]    with the self-hosting images, no Node on the host
 *
 * Commands print counts, internal IDs and setting names only, never a secret,
 * an address or message text. See docs/self-hosting.md and
 * docs/backup-and-recovery.md.
 */
import { ConfigError, createLogger, productionSafetyProblems } from '@coldoutbox/runtime';
import { HoldConflictError } from '@coldoutbox/db';
import {
  checkRecovery,
  formatRecovery,
  formatStatus,
  listQuarantines,
  quarantine,
  releaseRecovery,
  releaseWorkspace,
  setMaintenance,
  status,
} from '../ops/admin.ts';
import { createBackup, exportDecisionsFile, pruneBackups, restoreBackup, verifyBackup } from '../ops/backup.ts';
import { formatFindings, runDoctor } from '../ops/doctor.ts';
import { OpsError, loadOpsSettings } from '../ops/settings.ts';

const HELP = `ColdOutbox operator commands

  doctor                         Check settings, database, roles, row security, worker, backups and tools.
  status [--json]                Installation-wide indicators: queues, dispatch, sync, safety, money, size.
  backup                         Write one encrypted backup and its manifest to BACKUP_DIR.
  backup:verify <file> [--identity <age identity file>]
                                 Check a backup's checksum; with the identity, decrypt and read the archive.
  backup:prune [--apply]         Show (or, with --apply, delete) backups past the retention settings.
  decisions:export               Write the current opt-outs and removed access, encrypted, to BACKUP_DIR.
  restore <file> --identity <age identity file> --database <new database name> [--decisions <file> ...] [--no-migrate]
                                 Restore into a new, empty database and hold everything for reconciliation.
                                 --no-migrate keeps the backup's schema, to roll back to the release that made it.
  recovery:check                 What a restored installation still needs reconciled.
  recovery:release --confirm     End the recovery hold (workspaces stay stopped until people resume them).
  maintenance:on [--note "..."]  Pause outbound handoffs, AI requests and purchases for an upgrade.
  maintenance:off                End the maintenance hold.
  quarantine <workspace ID> --reason "..." [--reference "..."]
                                 Pause one workspace after an abuse report or a resource problem.
  quarantine:release <workspace ID> --note "..."
  quarantine:list
`;

function option(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? null) : null;
}

function options(args: string[], name: string): string[] {
  return args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1] ?? ''] : []));
}

const actor = () => `ops on ${process.env.HOSTNAME ?? 'this host'}`.slice(0, 120);

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help') {
    console.log(HELP);
    return 0;
  }
  const settings = loadOpsSettings(process.env);
  // Like the API and worker, operator commands refuse test-only settings in production. Doctor reports them.
  const unsafe = command === 'doctor' ? [] : productionSafetyProblems(settings.APP_ENV, process.env);
  if (unsafe.length > 0) throw new ConfigError(unsafe);
  const log = createLogger({
    service: 'ops',
    level: process.env.OPS_LOG_LEVEL === 'debug' ? 'debug' : 'warn',
    version: settings.COLDOUTBOX_VERSION,
  });

  switch (command) {
    case 'doctor': {
      const findings = await runDoctor(settings, process.env, log);
      const { text, failed } = formatFindings(findings);
      console.log(`ColdOutbox doctor (${settings.APP_ENV}, ${settings.COLDOUTBOX_VERSION})\n${text}`);
      return failed > 0 ? 1 : 0;
    }
    case 'status': {
      const st = await status(settings, log);
      console.log(args.includes('--json') ? JSON.stringify(st, null, 2) : formatStatus(st));
      return 0;
    }
    case 'backup': {
      const result = await createBackup(settings, log);
      const m = result.manifest;
      console.log(
        `Backup ${m.id} written: ${m.file.name} (${(m.file.bytes / 1_048_576).toFixed(1)} MiB, ${String(m.migrations.applied)} migrations, ${String(m.durationMs)} ms).\nSHA-256 ${m.file.sha256}\nCopy both files off this host. Test a restore regularly.`,
      );
      return 0;
    }
    case 'backup:verify': {
      const file = args[0];
      if (!file) throw new OpsError('Give the backup file: ops backup:verify <file> [--identity <file>].');
      const r = await verifyBackup(settings, file, option(args, '--identity'));
      console.log(
        r.decrypted
          ? `Backup ${r.manifest.id} verified: checksum matches, decrypted, archive lists ${String(r.archiveEntries)} objects.`
          : `Backup ${r.manifest.id}: checksum matches. Pass --identity to decrypt and read the archive too.`,
      );
      return 0;
    }
    case 'backup:prune': {
      const r = await pruneBackups(settings, args.includes('--apply'));
      console.log(
        `${r.applied ? 'Deleted' : 'Would delete'} ${String(r.remove.length)} backup(s), keeping ${String(r.keep.length)}.${r.remove.length > 0 ? `\n${r.remove.map((n) => `  ${n}`).join('\n')}` : ''}${r.applied ? '' : '\nRun with --apply to delete them.'}`,
      );
      return 0;
    }
    case 'decisions:export': {
      const r = await exportDecisionsFile(settings, log);
      console.log(
        `Decisions ${r.manifest.id} written: ${r.manifest.file.name} (${Object.entries(r.manifest.counts)
          .map(([k, v]) => `${k} ${String(v)}`)
          .join(', ')}).`,
      );
      return 0;
    }
    case 'restore': {
      const file = args[0];
      const identity = option(args, '--identity');
      const database = option(args, '--database');
      if (!file || !identity || !database)
        throw new OpsError('Usage: ops restore <file> --identity <age identity file> --database <new database name>');
      const report = await restoreBackup(settings, log, {
        dataPath: file,
        identity,
        database,
        decisions: options(args, '--decisions'),
        migrate: !args.includes('--no-migrate'),
      });
      console.log(JSON.stringify(report, null, 2));
      console.log(
        `\nRestored backup ${report.backupId} into ${report.database} in ${(report.timingsMs.total / 1000).toFixed(1)} s. A recovery hold is on: nothing is sent, no AI request or purchase runs, every workspace is stopped.\nNext: point this installation at ${report.database}, start it, run ops recovery:check and reconcile before ops recovery:release --confirm.`,
      );
      return 0;
    }
    case 'recovery:check': {
      console.log(formatRecovery(await checkRecovery(settings, log)));
      return 0;
    }
    case 'recovery:release': {
      if (!args.includes('--confirm'))
        throw new OpsError(
          'Run ops recovery:check first, reconcile what it lists, then ops recovery:release --confirm.',
        );
      const released = await releaseRecovery(settings, log);
      console.log(
        released
          ? 'Recovery hold ended. Workspaces stay stopped until an owner or operator resumes each one.'
          : 'No recovery hold was active.',
      );
      return 0;
    }
    case 'maintenance:on':
    case 'maintenance:off': {
      const on = command === 'maintenance:on';
      const changed = await setMaintenance(settings, log, on, option(args, '--note') ?? 'Upgrade in progress.');
      console.log(
        on
          ? changed
            ? 'Maintenance hold on: no new outbound handoff, AI request or purchase starts. Stop the worker to drain it.'
            : 'The maintenance hold was already on.'
          : changed
            ? 'Maintenance hold ended.'
            : 'No maintenance hold was active.',
      );
      return 0;
    }
    case 'quarantine': {
      const workspaceId = args[0] ?? '';
      const r = await quarantine(settings, log, {
        workspaceId,
        reason: option(args, '--reason') ?? '',
        reference: option(args, '--reference'),
        actor: actor(),
      });
      console.log(
        r.created
          ? `Workspace ${workspaceId} quarantined and stopped (${String(r.parked)} scheduled messages parked, ${String(r.inFlight)} already with a provider).`
          : `Workspace ${workspaceId} was already quarantined; its sending is stopped.`,
      );
      return 0;
    }
    case 'quarantine:release': {
      const workspaceId = args[0] ?? '';
      const released = await releaseWorkspace(settings, log, {
        workspaceId,
        note: option(args, '--note') ?? '',
        actor: actor(),
      });
      console.log(
        released
          ? `Quarantine of ${workspaceId} released. Sending stays stopped until someone in the workspace resumes it.`
          : `Workspace ${workspaceId} was not quarantined.`,
      );
      return 0;
    }
    case 'quarantine:list': {
      const rows = await listQuarantines(settings, log);
      console.log(
        rows.length === 0
          ? 'No workspace is quarantined.'
          : rows
              .map(
                (r) => `${r.workspace_id}  since ${r.placed_at}  by ${r.placed_by}  ${r.reference ?? ''}  ${r.reason}`,
              )
              .join('\n'),
      );
      return 0;
    }
    default:
      console.error(`Unknown command ${command}.\n\n${HELP}`);
      return 2;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  if (err instanceof ConfigError || err instanceof OpsError || err instanceof HoldConflictError)
    console.error(err.message);
  else
    console.error(
      `ops failed: ${err instanceof Error ? err.message.replace(/postgres(ql)?:\/\/\S+/g, '<url>') : 'unknown error'}`,
    );
  process.exitCode = 1;
}
