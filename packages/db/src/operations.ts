import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { activityReason, type InstallationHold, type OperationState } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import type { Queryable } from './migrate.ts';
import { recordPermanentRefusals, type RefusalExecutor } from './refusals.ts';
import { notify, stopWorkspaceSending } from './sending.ts';
import { recordActivity } from './team.ts';

/**
 * S09 operations: installation holds, workspace quarantine, the recovery hold
 * applied after a restore, carried-forward privacy decisions and the
 * installation-wide status an operator reads.
 *
 * Two kinds of caller:
 * - The API and worker read holds and quarantine inside their normal row
 *   security transactions (runtime role, workspace context).
 * - `ops` commands change them. Quarantine and maintenance use the owner
 *   role with the workspace context set, like every other write. The recovery
 *   hold, decisions and status read or change every workspace at once, so they
 *   take a plain connection of the administrator (after a restore) or the
 *   read-only backup role (status), which are not bound by row security.
 *   They report counts and internal IDs only: no addresses, names or text.
 */

// ---------------------------------------------------------------------------
// Reads inside the application (runtime role)
// ---------------------------------------------------------------------------

export interface InstallationHoldState {
  kind: InstallationHold | null;
  note: string | null;
  since: string | null;
  restoredBackupId: string | null;
  restoredSnapshotAt: string | null;
}

export async function getInstallationHold(tx: Transaction): Promise<InstallationHoldState> {
  const rows = await tx.execute<{
    hold_kind: InstallationHold | null;
    hold_note: string | null;
    hold_since: string | null;
    restored_backup_id: string | null;
    restored_snapshot_at: string | null;
  }>(sql`
    select hold_kind, hold_note, hold_since::text as hold_since, restored_backup_id,
           restored_snapshot_at::text as restored_snapshot_at
      from coldoutbox.installation_state where id = 1`);
  const r = rows.rows[0];
  return {
    kind: r?.hold_kind ?? null,
    note: r?.hold_note ?? null,
    since: r?.hold_since ?? null,
    restoredBackupId: r?.restored_backup_id ?? null,
    restoredSnapshotAt: r?.restored_snapshot_at ?? null,
  };
}

/** The hold and this workspace's quarantine, in one read. The transaction carries the workspace context. */
export async function getOperationState(tx: Transaction, workspaceId: string): Promise<OperationState> {
  const rows = await tx.execute<{ hold: InstallationHold | null; quarantined: boolean }>(sql`
    select (select hold_kind from coldoutbox.installation_state where id = 1) as hold,
           exists (select 1 from coldoutbox.workspace_quarantines
                    where workspace_id = ${workspaceId} and released_at is null) as quarantined`);
  const r = rows.rows[0];
  return { hold: r?.hold ?? null, quarantined: r?.quarantined ?? false };
}

/** Leads a workspace holds (archived included), for the workspace quota. */
export async function countWorkspaceLeads(tx: Transaction, workspaceId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.leads where workspace_id = ${workspaceId}`);
  return rows.rows[0]?.n ?? 0;
}

/** Imports of a workspace that are queued or running, for the per-workspace import limit. */
export async function countActiveImports(tx: Transaction, workspaceId: string): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from coldoutbox.imports
     where workspace_id = ${workspaceId} and status in ('queued', 'running')`);
  return rows.rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Operator commands with the owner role
// ---------------------------------------------------------------------------

export class HoldConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HoldConflictError';
  }
}

/** Place a hold. A recovery hold is never replaced by a maintenance hold. */
export async function setInstallationHold(tx: Transaction, kind: InstallationHold, note: string): Promise<boolean> {
  const current = await getInstallationHold(tx);
  if (current.kind === kind) return false;
  if (current.kind === 'recovery')
    throw new HoldConflictError('A recovery hold is active. Finish the recovery first (ops recovery:release).');
  await tx.execute(sql`
    update coldoutbox.installation_state
       set hold_kind = ${kind}, hold_note = ${note.slice(0, 300)}, hold_since = now(), updated_at = now()
     where id = 1`);
  return true;
}

/** Release a hold of this kind. Returns false when that hold was not active. */
export async function releaseInstallationHold(tx: Transaction, kind: InstallationHold): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.installation_state
       set hold_kind = null, hold_note = null, hold_since = null, updated_at = now()
     where id = 1 and hold_kind = ${kind}`);
  return (res.rowCount ?? 0) > 0;
}

export interface QuarantineInput {
  workspaceId: string;
  reason: string;
  reference: string | null;
  actor: string;
  correlationId: string;
}

/**
 * Quarantine a workspace: one active quarantine, the emergency stop committed
 * in the same transaction (every armed message parked), an activity entry and
 * an urgent notification. The transaction carries the workspace context.
 */
export async function quarantineWorkspace(
  tx: Transaction,
  input: QuarantineInput,
): Promise<{ created: boolean; inFlight: number; parked: number }> {
  const inserted = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.workspace_quarantines (workspace_id, reason, reference, placed_by)
    values (${input.workspaceId}, ${input.reason}, ${input.reference}, ${input.actor})
    on conflict (workspace_id) where released_at is null do nothing
    returning id`);
  const id = inserted.rows[0]?.id;
  const stop = await stopWorkspaceSending(tx, {
    workspaceId: input.workspaceId,
    userId: null,
    note: 'Paused for a review by the server operator.',
  });
  if (!id) return { created: false, inFlight: stop.inFlight, parked: stop.parked };
  await recordActivity(tx, {
    workspaceId: input.workspaceId,
    actorUserId: null,
    actorName: 'Server operator',
    action: 'workspace.quarantined',
    reason: activityReason.workspaceQuarantined(),
    subjectType: 'workspace',
    subjectId: input.workspaceId,
    subjectLabel: 'Server review',
    correlationId: input.correlationId,
  });
  await notify(tx, input.workspaceId, {
    kind: 'sending_stopped',
    severity: 'urgent',
    title: 'Workspace paused for a server review',
    body: 'The people who run this server paused sending, imports, exports, connections, invitations, AI requests and purchases here. Reading, editing and opt-outs keep working.',
    dedupeKey: `quarantine:${id}`,
  });
  return { created: true, inFlight: stop.inFlight, parked: stop.parked };
}

/** Release a workspace's quarantine. Sending stays stopped until a person in the workspace resumes it. */
export async function releaseQuarantine(
  tx: Transaction,
  input: { workspaceId: string; actor: string; note: string; correlationId: string },
): Promise<boolean> {
  const res = await tx.execute<{ id: string }>(sql`
    update coldoutbox.workspace_quarantines
       set released_at = now(), released_by = ${input.actor}, release_note = ${input.note}
     where workspace_id = ${input.workspaceId} and released_at is null
     returning id`);
  const id = res.rows[0]?.id;
  if (!id) return false;
  await recordActivity(tx, {
    workspaceId: input.workspaceId,
    actorUserId: null,
    actorName: 'Server operator',
    action: 'workspace.quarantine_released',
    reason: activityReason.workspaceQuarantineReleased(),
    subjectType: 'workspace',
    subjectId: input.workspaceId,
    subjectLabel: 'Server review',
    correlationId: input.correlationId,
  });
  await notify(tx, input.workspaceId, {
    kind: 'sending_stopped',
    severity: 'info',
    title: 'Server review finished',
    body: 'Imports, exports, connections, invitations and AI requests work again. Sending stays stopped until an owner or operator resumes it.',
    dedupeKey: `quarantine-released:${id}`,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Installation-wide work with the administrator or backup connection
// ---------------------------------------------------------------------------

const count = async (db: Queryable, text: string, values: unknown[] = []): Promise<number> => {
  const res = await db.query<{ n: string | number | null }>(text, values);
  return Number(res.rows[0]?.n ?? 0);
};

export interface RecoveryHoldReport {
  workspacesStopped: number;
  scheduleRowsRemoved: number;
  intentsUncertain: number;
  intentsHeld: number;
  attemptsClosed: number;
  aiTasksHeld: number;
  researchClosed: number;
  importsFailed: number;
  sessionsRevoked: number;
  invitationsRevoked: number;
  syncLeasesCleared: number;
}

/**
 * The recovery hold (ARCHITECTURE.md, "Restore drill"). A restored backup can
 * predate a send, an opt-out, a payment or a removed access, so nothing may
 * resume on its own:
 * - an installation hold pauses outbound handoffs, AI requests and purchases;
 * - every workspace is stopped and its schedule emptied, so a resume is a
 *   person's decision;
 * - messages that were due or being handed over become uncertain (never
 *   resent: a person checks the Sent folder and records the outcome), and
 *   follow-ups that were waiting or already held are held for good: any of
 *   them may have gone out after the backup;
 * - accepted messages keep their watchdog, which asks for the Sent copy;
 * - AI requests that were queued or running become unknown with their unit
 *   held (never resubmitted), queued research and imports are closed;
 * - every session and pending invitation is revoked, so access is proven
 *   again against the current state;
 * - mailbox sync leases are cleared so sync starts from the restored position.
 * The old job queue is emptied separately (ops restore), and runnable work is
 * rebuilt from this state. Run in one transaction by the administrator.
 */
export async function applyRecoveryHold(
  db: Queryable,
  input: { backupId: string; snapshotAt: string | null },
): Promise<RecoveryHoldReport> {
  const note = `Restored from backup ${input.backupId}. Reconcile before resuming.`.slice(0, 300);
  // A rollback to a release before S09 restores a schema without installation_state; everything else still applies.
  const hasState = await db.query<{ present: boolean }>(
    `select to_regclass('coldoutbox.installation_state') is not null as present`,
  );
  if (hasState.rows[0]?.present)
    await db.query(
      `insert into coldoutbox.installation_state (id, hold_kind, hold_note, hold_since, restored_backup_id, restored_snapshot_at)
     values (1, 'recovery', $1, now(), $2, $3::timestamptz)
     on conflict (id) do update set hold_kind = 'recovery', hold_note = excluded.hold_note, hold_since = now(),
       restored_backup_id = excluded.restored_backup_id, restored_snapshot_at = excluded.restored_snapshot_at,
       updated_at = now()`,
      [note, input.backupId.slice(0, 80), input.snapshotAt],
    );
  await db.query(
    `insert into coldoutbox.workspace_sending (workspace_id) select id from coldoutbox.workspaces on conflict do nothing`,
  );
  const stopped = await db.query(
    `update coldoutbox.workspace_sending
        set stopped_at = coalesce(stopped_at, now()), stop_note = 'Restored from a backup. Check uncertain messages before resuming.',
            stop_version = stop_version + 1, updated_at = now()`,
  );
  const schedule = await db.query(`delete from coldoutbox.send_schedule`);
  await db.query(
    `insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
     select id, workspace_id, now() from coldoutbox.send_intents where status = 'accepted' and kind <> 'placement_test'`,
  );
  const attempts = await db.query(
    `update coldoutbox.send_attempts set outcome = 'unknown', error_kind = 'restored_from_backup', finished_at = now()
      where outcome is null`,
  );
  const uncertain = await db.query(
    `update coldoutbox.send_intents set status = 'unknown', reason = 'restored_from_backup', updated_at = now()
      where status in ('scheduled', 'submitting')`,
  );
  const held = await db.query(
    `update coldoutbox.send_intents set status = 'held', reason = 'restored_from_backup', updated_at = now()
      where status = 'waiting' or (status = 'held' and kind = 'campaign')`,
  );
  // Hosted AI requests keep their unit and the operator's budget held, exactly like an interrupted request.
  await db.query(
    `select coldoutbox.ai_budget_finish(id, workspace_id, 'held', null)
       from coldoutbox.ai_tasks where status in ('queued', 'running', 'submitted') and units > 0`,
  );
  const tasks = await db.query(
    `update coldoutbox.ai_tasks set status = 'unknown', error_code = 'interrupted', finished_at = now()
      where status in ('queued', 'running', 'submitted')`,
  );
  const research = await db.query(
    `update coldoutbox.company_research set status = 'failed', error_code = 'disabled' where status = 'queued'`,
  );
  const imports = await db.query(
    `update coldoutbox.imports set status = 'failed',
            failure_message = 'The server was restored from a backup while this import waited. Retry it.', updated_at = now()
      where status in ('queued', 'running')`,
  );
  const sessions = await db.query(
    `update coldoutbox.sessions set revoked_at = now(), revoked_reason = 'expired' where revoked_at is null`,
  );
  const invitations = await db.query(
    `update coldoutbox.invitations set revoked_at = now(), revoked_by = null
      where revoked_at is null and accepted_at is null and declined_at is null`,
  );
  const leases = await db.query(
    `update coldoutbox.mailbox_sync_state set lease_id = null, lease_expires_at = null where lease_id is not null`,
  );
  // A half-read sync cycle would finish without seeing what was sent since the backup, then count as refreshed.
  // Drop its page positions and folder list; history IDs and delta links stay, so the next run reads from them.
  await db.query(
    `update coldoutbox.mailbox_sync_state set cursor = cursor - 'pageToken' - 'pending' - 'foldersRefreshedAt'`,
  );
  await db.query(`update coldoutbox.mailbox_folders set next_link = null where next_link is not null`);
  const workspaces = await db.query<{ id: string }>(`select id from coldoutbox.workspaces`);
  for (const w of workspaces.rows) {
    await db.query(
      `insert into coldoutbox.notifications (workspace_id, kind, severity, title, body, dedupe_key)
       values ($1, 'sending_stopped', 'urgent', 'Restored from a backup',
               'This server was restored from a backup. Sending stopped; check uncertain messages and AI requests before resuming.',
               $2)
       on conflict (workspace_id, dedupe_key) do nothing`,
      [w.id, `restored:${input.backupId}`.slice(0, 200)],
    );
    await db.query(
      `insert into coldoutbox.activity_events (workspace_id, actor_user_id, actor_name, action, reason, subject_type, subject_id,
         subject_label, details, correlation_id)
       values ($1, null, 'Server operator', 'installation.restored', $2, 'workspace', $1, 'Backup restore', '{}'::jsonb, $3)`,
      [w.id, activityReason.installationRestored(), `restore-${input.backupId}`.slice(0, 64)],
    );
  }
  return {
    workspacesStopped: stopped.rowCount ?? 0,
    scheduleRowsRemoved: schedule.rowCount ?? 0,
    intentsUncertain: uncertain.rowCount ?? 0,
    intentsHeld: held.rowCount ?? 0,
    attemptsClosed: attempts.rowCount ?? 0,
    aiTasksHeld: tasks.rowCount ?? 0,
    researchClosed: research.rowCount ?? 0,
    importsFailed: imports.rowCount ?? 0,
    sessionsRevoked: sessions.rowCount ?? 0,
    invitationsRevoked: invitations.rowCount ?? 0,
    syncLeasesCleared: leases.rowCount ?? 0,
  };
}

/**
 * Privacy and access decisions that a restored backup must not undo: the
 * do-not-contact list, removed or disconnected mailboxes, removed AI keys,
 * removed writing samples, membership and (S10) disconnected Postmaster Tools
 * authorizations. Exported regularly from the live
 * database (`ops decisions:export`) and applied after a restore of an older
 * snapshot. Hashes and internal IDs only.
 */
export interface Decisions {
  kind: 'coldoutbox-decisions';
  version: 1;
  exportedAt: string;
  workspaces: string[];
  suppressions: { workspaceId: string; emailHash: string; reason: string; createdAt: string }[];
  mailboxes: { workspaceId: string; id: string; status: string }[];
  aiCredentials: string[];
  removedSamples: string[];
  memberships: { workspaceId: string; userId: string; role: string }[];
  /** S10: each workspace's Postmaster Tools authorization and whether it still works. Absent before S10. */
  postmasterConnections?: { workspaceId: string; connected: boolean }[];
}

export async function exportDecisions(db: Queryable): Promise<Decisions> {
  const exportedAt = await db.query<{ now: string }>(`select now()::text as now`);
  const workspaces = await db.query<{ id: string }>(`select id from coldoutbox.workspaces order by id`);
  const suppressions = await db.query<{ workspace_id: string; email_hash: string; reason: string; created_at: string }>(
    `select workspace_id, email_hash, reason, created_at::text as created_at
       from coldoutbox.suppressions where withdrawn_at is null order by workspace_id, email_hash`,
  );
  const mailboxes = await db.query<{ workspace_id: string; id: string; status: string }>(
    `select workspace_id, id, status from coldoutbox.mailboxes order by id`,
  );
  const ai = await db.query<{ workspace_id: string }>(
    `select distinct workspace_id from coldoutbox.ai_credentials order by 1`,
  );
  const samples = await db.query<{ id: string }>(
    `select id from coldoutbox.writing_samples where removed_at is not null order by id`,
  );
  const members = await db.query<{ workspace_id: string; user_id: string; role: string }>(
    `select workspace_id, user_id, role from coldoutbox.memberships order by workspace_id, user_id`,
  );
  const postmaster = (await hasTable(db, 'postmaster_connections'))
    ? await db.query<{ workspace_id: string; connected: boolean }>(
        `select workspace_id, status = 'connected' as connected from coldoutbox.postmaster_connections order by 1`,
      )
    : { rows: [] };
  return {
    kind: 'coldoutbox-decisions',
    version: 1,
    exportedAt: exportedAt.rows[0]?.now ?? new Date().toISOString(),
    workspaces: workspaces.rows.map((r) => r.id),
    suppressions: suppressions.rows.map((r) => ({
      workspaceId: r.workspace_id,
      emailHash: r.email_hash,
      reason: r.reason,
      createdAt: r.created_at,
    })),
    mailboxes: mailboxes.rows.map((r) => ({ workspaceId: r.workspace_id, id: r.id, status: r.status })),
    aiCredentials: ai.rows.map((r) => r.workspace_id),
    removedSamples: samples.rows.map((r) => r.id),
    memberships: members.rows.map((r) => ({ workspaceId: r.workspace_id, userId: r.user_id, role: r.role })),
    postmasterConnections: postmaster.rows.map((r) => ({ workspaceId: r.workspace_id, connected: r.connected })),
  };
}

export interface DecisionReport {
  suppressionsAdded: number;
  mailboxesDisconnected: number;
  aiCredentialsRemoved: number;
  samplesRemoved: number;
  membershipsRemoved: number;
  rolesLowered: number;
  /** S10: Postmaster Tools authorizations removed (disconnected after the backup) or stopped (access lost since). */
  postmasterDisconnected: number;
  /** Ownership differences a person must resolve (never changed automatically). */
  ownershipToReview: number;
}

const ROLE_RANK: Record<string, number> = { viewer: 0, reviewer: 1, operator: 2, owner: 3 };

/**
 * Apply newer decisions to a restored database, in the safe direction only:
 * add blocks, remove access. Never adds a mailbox, key, sample or member, and
 * never changes an owner automatically. Run in the restore transaction by the
 * administrator.
 */
export async function applyDecisions(db: Queryable, d: Decisions): Promise<DecisionReport> {
  const known = new Set(d.workspaces);
  const report: DecisionReport = {
    suppressionsAdded: 0,
    mailboxesDisconnected: 0,
    aiCredentialsRemoved: 0,
    samplesRemoved: 0,
    membershipsRemoved: 0,
    rolesLowered: 0,
    postmasterDisconnected: 0,
    ownershipToReview: 0,
  };
  const dialect = new PgDialect();
  const executor: RefusalExecutor = {
    execute: (query: SQL) => {
      const built = dialect.sqlToQuery(query);
      return db.query(built.sql, built.params);
    },
  };
  const restored = await db.query<{ id: string }>(`select id from coldoutbox.workspaces`);
  const present = new Set(restored.rows.map((r) => r.id));
  for (const s of d.suppressions) {
    if (!present.has(s.workspaceId)) continue;
    // A refusal that stays for good replaces a weaker entry the backup still holds.
    if (s.reason === 'recipient_request' || s.reason === 'imported_refusal') {
      report.suppressionsAdded += await recordPermanentRefusals(executor, {
        workspaceId: s.workspaceId,
        emailHashes: [s.emailHash],
        reason: s.reason,
        note: 'Carried forward after a restore from a backup.',
      });
      continue;
    }
    const res = await db.query(
      `insert into coldoutbox.suppressions (workspace_id, email_hash, reason, note)
       values ($1, $2, $3, 'Carried forward after a restore from a backup.')
       on conflict (workspace_id, email_hash) where withdrawn_at is null do nothing`,
      [s.workspaceId, s.emailHash, s.reason],
    );
    report.suppressionsAdded += res.rowCount ?? 0;
  }
  const connectedNow = new Set(d.mailboxes.filter((m) => m.status === 'connected').map((m) => m.id));
  const restoredMailboxes = await db.query<{ id: string; workspace_id: string; status: string }>(
    `select id, workspace_id, status from coldoutbox.mailboxes`,
  );
  for (const m of restoredMailboxes.rows) {
    if (!known.has(m.workspace_id) || connectedNow.has(m.id)) continue;
    await db.query(`delete from coldoutbox.mailbox_credentials where mailbox_id = $1`, [m.id]);
    if (m.status === 'connected') {
      await db.query(
        `update coldoutbox.mailboxes set status = 'disconnected', status_reason = 'disconnected_by_user', status_changed_at = now()
          where id = $1`,
        [m.id],
      );
      report.mailboxesDisconnected += 1;
    }
  }
  const keys = new Set(d.aiCredentials);
  const restoredKeys = await db.query<{ workspace_id: string }>(
    `select distinct workspace_id from coldoutbox.ai_credentials`,
  );
  for (const k of restoredKeys.rows) {
    if (!known.has(k.workspace_id) || keys.has(k.workspace_id)) continue;
    const res = await db.query(`delete from coldoutbox.ai_credentials where workspace_id = $1`, [k.workspace_id]);
    report.aiCredentialsRemoved += res.rowCount ?? 0;
  }
  if (d.removedSamples.length > 0) {
    const res = await db.query(
      `update coldoutbox.writing_samples s set removed_at = now(), body = '', title = '',
              removed_by = coalesce(s.created_by, (select m.user_id from coldoutbox.memberships m
                                                    where m.workspace_id = s.workspace_id and m.role = 'owner' limit 1))
        where s.id = any($1::uuid[]) and s.removed_at is null`,
      [d.removedSamples],
    );
    report.samplesRemoved += res.rowCount ?? 0;
  }
  const current = new Map(d.memberships.map((m) => [`${m.workspaceId}:${m.userId}`, m.role]));
  const restoredMembers = await db.query<{ workspace_id: string; user_id: string; role: string }>(
    `select workspace_id, user_id, role from coldoutbox.memberships`,
  );
  for (const m of restoredMembers.rows) {
    if (!known.has(m.workspace_id)) continue;
    const now = current.get(`${m.workspace_id}:${m.user_id}`);
    if (m.role === 'owner' || now === 'owner') {
      if (now !== m.role) report.ownershipToReview += 1;
      continue;
    }
    if (now === undefined) {
      const res = await db.query(`delete from coldoutbox.memberships where workspace_id = $1 and user_id = $2`, [
        m.workspace_id,
        m.user_id,
      ]);
      report.membershipsRemoved += res.rowCount ?? 0;
    } else if ((ROLE_RANK[now] ?? 0) < (ROLE_RANK[m.role] ?? 0)) {
      await db.query(
        `update coldoutbox.memberships set role = $3, updated_at = now() where workspace_id = $1 and user_id = $2`,
        [m.workspace_id, m.user_id, now],
      );
      report.rolesLowered += 1;
    }
  }
  // S10: a Postmaster Tools authorization disconnected (or lost) after the backup is not restored.
  // A decisions file from before S10 says nothing about it, so nothing is changed then.
  if (d.postmasterConnections && (await hasTable(db, 'postmaster_connections'))) {
    const now = new Map(d.postmasterConnections.map((c) => [c.workspaceId, c.connected]));
    const restored = await db.query<{ workspace_id: string; status: string }>(
      `select workspace_id, status from coldoutbox.postmaster_connections`,
    );
    for (const c of restored.rows) {
      if (!known.has(c.workspace_id)) continue;
      const connected = now.get(c.workspace_id);
      if (connected === undefined) {
        // Disconnected after the backup: the authorization and its statistics go again.
        const res = await db.query(`delete from coldoutbox.postmaster_connections where workspace_id = $1`, [
          c.workspace_id,
        ]);
        report.postmasterDisconnected += res.rowCount ?? 0;
      } else if (!connected && c.status === 'connected') {
        // Access was lost after the backup: the older authorization is not used again.
        await db.query(
          `update coldoutbox.postmaster_connections
              set status = 'needs_reconnect', status_reason = 'revoked', key_id = null, sealed = null,
                  status_changed_at = now()
            where workspace_id = $1`,
          [c.workspace_id],
        );
        report.postmasterDisconnected += 1;
      }
    }
  }
  return report;
}

async function hasTable(db: Queryable, table: string): Promise<boolean> {
  const res = await db.query<{ present: boolean }>(`select to_regclass($1) is not null as present`, [
    `coldoutbox.${table}`,
  ]);
  return res.rows[0]?.present === true;
}

/** Row counts of every table in the application schema, for backup manifests and restore checks. */
export async function tableCounts(db: Queryable): Promise<Record<string, number>> {
  const tables = await db.query<{ relname: string }>(
    `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'coldoutbox' and c.relkind in ('r', 'p') order by 1`,
  );
  const out: Record<string, number> = {};
  for (const t of tables.rows) {
    out[t.relname] = await count(db, `select count(*) as n from coldoutbox."${t.relname.replace(/"/g, '""')}"`);
  }
  return out;
}

export interface RecoveryCheck {
  hold: { kind: string | null; since: string | null; backupId: string | null; snapshotAt: string | null };
  workspaces: number;
  workspacesStopped: number;
  intents: Record<string, number>;
  restoredUncertain: number;
  restoredHeld: number;
  acceptedAwaitingSentFolder: number;
  aiTasksUnknown: number;
  unitsReserved: number;
  unitsFrozen: number;
  budgetReservationsOpen: number;
  ordersUnsettled: number;
  disputesOpen: number;
  activeSuppressions: number;
  mailboxesConnected: number;
  pendingJobs: number;
}

export async function recoveryCheck(db: Queryable): Promise<RecoveryCheck> {
  const hold = await db.query<{
    hold_kind: string | null;
    hold_since: string | null;
    restored_backup_id: string | null;
    restored_snapshot_at: string | null;
  }>(
    `select hold_kind, hold_since::text as hold_since, restored_backup_id, restored_snapshot_at::text as restored_snapshot_at
       from coldoutbox.installation_state where id = 1`,
  );
  const intents = await db.query<{ status: string; n: number }>(
    `select status, count(*)::int as n from coldoutbox.send_intents group by status order by status`,
  );
  const h = hold.rows[0];
  return {
    hold: {
      kind: h?.hold_kind ?? null,
      since: h?.hold_since ?? null,
      backupId: h?.restored_backup_id ?? null,
      snapshotAt: h?.restored_snapshot_at ?? null,
    },
    workspaces: await count(db, `select count(*) as n from coldoutbox.workspaces`),
    workspacesStopped: await count(
      db,
      `select count(*) as n from coldoutbox.workspace_sending where stopped_at is not null`,
    ),
    intents: Object.fromEntries(intents.rows.map((r) => [r.status, r.n])),
    restoredUncertain: await count(
      db,
      `select count(*) as n from coldoutbox.send_intents where status = 'unknown' and reason = 'restored_from_backup'`,
    ),
    restoredHeld: await count(
      db,
      `select count(*) as n from coldoutbox.send_intents where status = 'held' and reason = 'restored_from_backup'`,
    ),
    acceptedAwaitingSentFolder: await count(
      db,
      `select count(*) as n from coldoutbox.send_intents where status = 'accepted'`,
    ),
    aiTasksUnknown: await count(db, `select count(*) as n from coldoutbox.ai_tasks where status = 'unknown'`),
    unitsReserved: await count(db, `select coalesce(sum(reserved), 0) as n from coldoutbox.credit_balances`),
    unitsFrozen: await count(db, `select coalesce(sum(frozen), 0) as n from coldoutbox.credit_balances`),
    budgetReservationsOpen: await count(
      db,
      `select count(*) as n from coldoutbox.ai_budget_reservations where state in ('reserved', 'running', 'held')`,
    ),
    ordersUnsettled: await count(
      db,
      `select count(*) as n from coldoutbox.payment_orders where status in ('creating', 'pending', 'review')`,
    ),
    disputesOpen: await count(
      db,
      `select count(*) as n from coldoutbox.payment_disputes where status in ('reported', 'open')`,
    ),
    activeSuppressions: await count(db, `select count(*) as n from coldoutbox.suppressions where withdrawn_at is null`),
    mailboxesConnected: await count(db, `select count(*) as n from coldoutbox.mailboxes where status = 'connected'`),
    pendingJobs: await count(db, `select count(*) as n from pgboss.job where state in ('created', 'retry', 'active')`),
  };
}

export interface OperationsStatus {
  checkedAt: string;
  database: { serverVersion: string; sizeBytes: number; connections: number; maxConnections: number };
  hold: string | null;
  worker: { lastSeenSecondsAgo: number | null; liveInstances: number; version: string | null };
  queues: { name: string; queued: number; active: number; failed24h: number; oldestQueuedSeconds: number | null }[];
  dispatch: { dueNow: number; oldestDueSeconds: number | null; intents: Record<string, number> };
  mailboxes: {
    byStatus: Record<string, number>;
    syncStale: number;
    syncFailing: number;
    maxConsecutiveFailures: number;
  };
  safety: {
    workspacesStopped: number;
    quarantines: number;
    campaignsSafetyPaused: number;
    urgentNotificationsOpen: number;
  };
  recipients: { optOuts24h: number; deliveryFailures24h: number; activeSuppressions: number };
  money: {
    ordersUnsettled: number;
    disputesOpen: number;
    aiTasksInProgress: number;
    aiTasksUnknown: number;
    unitsReserved: number;
    budgetReservationsOpen: number;
  };
  size: { workspaces: number; users: number; leads: number; largestTables: { name: string; bytes: number }[] };
}

/**
 * Installation-wide indicators for the operator (ARCHITECTURE.md, "Security,
 * abuse response and data lifetime"). Counts and internal names only. Missing
 * data stays null, never zero. Uses the backup role or the administrator.
 */
export async function operationsStatus(db: Queryable, staleSyncMinutes = 30): Promise<OperationsStatus> {
  const meta = await db.query<{ now: string; version: string; size: string; conns: number; max: string }>(
    `select now()::text as now, current_setting('server_version') as version,
            pg_database_size(current_database())::text as size,
            (select count(*)::int from pg_stat_activity where datname = current_database()) as conns,
            current_setting('max_connections') as max`,
  );
  const m = meta.rows[0];
  const worker = await db.query<{ age: string | null; live: number; version: string | null }>(
    `select extract(epoch from now() - max(last_seen_at))::text as age,
            count(*) filter (where stopped_at is null and last_seen_at > now() - interval '60 seconds')::int as live,
            (array_agg(version order by last_seen_at desc))[1] as version
       from coldoutbox.service_heartbeats where service = 'worker'`,
  );
  const queues = await db.query<{
    name: string;
    queued: number;
    active: number;
    failed: number;
    oldest: string | null;
  }>(
    `select name,
            count(*) filter (where state in ('created', 'retry'))::int as queued,
            count(*) filter (where state = 'active')::int as active,
            count(*) filter (where state = 'failed' and completed_on > now() - interval '1 day')::int as failed,
            extract(epoch from now() - min(created_on) filter (where state in ('created', 'retry')))::text as oldest
       from pgboss.job group by name order by name`,
  );
  const intents = await db.query<{ status: string; n: number }>(
    `select status, count(*)::int as n from coldoutbox.send_intents
      where status in ('waiting', 'scheduled', 'held', 'submitting', 'accepted', 'unknown') group by status`,
  );
  const due = await db.query<{ n: number; oldest: string | null }>(
    `select count(*)::int as n, extract(epoch from now() - min(due_at))::text as oldest
       from coldoutbox.send_schedule where due_at <= now()`,
  );
  const boxes = await db.query<{ status: string; n: number }>(
    `select status, count(*)::int as n from coldoutbox.mailboxes group by status`,
  );
  const sync = await db.query<{ stale: number; failing: number; worst: number | null }>(
    `select count(*) filter (where s.last_success_at is null or s.last_success_at < now() - make_interval(mins => $1))::int as stale,
            count(*) filter (where s.consecutive_failures > 0)::int as failing,
            max(s.consecutive_failures) as worst
       from coldoutbox.mailbox_sync_state s join coldoutbox.mailboxes b on b.id = s.mailbox_id
      where b.status = 'connected'`,
    [staleSyncMinutes],
  );
  const largest = await db.query<{ name: string; bytes: string }>(
    `select c.relname as name, pg_total_relation_size(c.oid)::text as bytes
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('coldoutbox', 'pgboss') and c.relkind in ('r', 'p')
      order by pg_total_relation_size(c.oid) desc limit 5`,
  );
  const hold = await db.query<{ hold_kind: string | null }>(
    `select hold_kind from coldoutbox.installation_state where id = 1`,
  );
  const w = worker.rows[0];
  const s = sync.rows[0];
  return {
    checkedAt: m?.now ?? new Date().toISOString(),
    database: {
      serverVersion: m?.version ?? 'unknown',
      sizeBytes: Number(m?.size ?? 0),
      connections: m?.conns ?? 0,
      maxConnections: Number(m?.max ?? 0),
    },
    hold: hold.rows[0]?.hold_kind ?? null,
    worker: {
      lastSeenSecondsAgo: w?.age === null || w?.age === undefined ? null : Math.round(Number(w.age)),
      liveInstances: w?.live ?? 0,
      version: w?.version ?? null,
    },
    queues: queues.rows.map((q) => ({
      name: q.name,
      queued: q.queued,
      active: q.active,
      failed24h: q.failed,
      oldestQueuedSeconds: q.oldest === null ? null : Math.round(Number(q.oldest)),
    })),
    dispatch: {
      dueNow: due.rows[0]?.n ?? 0,
      oldestDueSeconds: due.rows[0]?.oldest ? Math.round(Number(due.rows[0].oldest)) : null,
      intents: Object.fromEntries(intents.rows.map((r) => [r.status, r.n])),
    },
    mailboxes: {
      byStatus: Object.fromEntries(boxes.rows.map((r) => [r.status, r.n])),
      syncStale: s?.stale ?? 0,
      syncFailing: s?.failing ?? 0,
      maxConsecutiveFailures: s?.worst ?? 0,
    },
    safety: {
      workspacesStopped: await count(
        db,
        `select count(*) as n from coldoutbox.workspace_sending where stopped_at is not null`,
      ),
      quarantines: await count(
        db,
        `select count(*) as n from coldoutbox.workspace_quarantines where released_at is null`,
      ),
      campaignsSafetyPaused: await count(
        db,
        `select count(*) as n from coldoutbox.campaigns where run_state = 'paused' and pause_reason = 'safety'`,
      ),
      urgentNotificationsOpen: await count(
        db,
        `select count(*) as n from coldoutbox.notifications where severity = 'urgent' and dismissed_at is null`,
      ),
    },
    recipients: {
      optOuts24h: await count(
        db,
        `select count(*) as n from coldoutbox.suppressions
          where reason = 'recipient_request' and created_at > now() - interval '1 day'`,
      ),
      deliveryFailures24h: await count(
        db,
        `select count(*) as n from coldoutbox.recipient_events
          where kind = 'delivery_failure' and created_at > now() - interval '1 day'`,
      ),
      activeSuppressions: await count(
        db,
        `select count(*) as n from coldoutbox.suppressions where withdrawn_at is null`,
      ),
    },
    money: {
      ordersUnsettled: await count(
        db,
        `select count(*) as n from coldoutbox.payment_orders where status in ('creating', 'pending', 'review')`,
      ),
      disputesOpen: await count(
        db,
        `select count(*) as n from coldoutbox.payment_disputes where status in ('reported', 'open')`,
      ),
      aiTasksInProgress: await count(
        db,
        `select count(*) as n from coldoutbox.ai_tasks where status in ('queued', 'running', 'submitted')`,
      ),
      aiTasksUnknown: await count(db, `select count(*) as n from coldoutbox.ai_tasks where status = 'unknown'`),
      unitsReserved: await count(db, `select coalesce(sum(reserved), 0) as n from coldoutbox.credit_balances`),
      budgetReservationsOpen: await count(
        db,
        `select count(*) as n from coldoutbox.ai_budget_reservations where state in ('reserved', 'running', 'held')`,
      ),
    },
    size: {
      workspaces: await count(db, `select count(*) as n from coldoutbox.workspaces`),
      users: await count(db, `select count(*) as n from coldoutbox.users`),
      leads: await count(db, `select count(*) as n from coldoutbox.leads`),
      largestTables: largest.rows.map((r) => ({ name: r.name, bytes: Number(r.bytes) })),
    },
  };
}
