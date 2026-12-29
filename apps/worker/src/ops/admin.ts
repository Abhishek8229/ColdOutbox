import { randomUUID } from 'node:crypto';
import { sealingContext } from '@coldoutbox/core';
import {
  createDatabase,
  createPool,
  getInstallationHold,
  operationsStatus,
  quarantineWorkspace,
  recoveryCheck,
  releaseInstallationHold,
  releaseQuarantine,
  setInstallationHold,
  withDbContext,
  type OperationsStatus,
  type RecoveryCheck,
} from '@coldoutbox/db';
import { createKeyring, type Logger } from '@coldoutbox/runtime';
import { readerUrl } from './backup.ts';
import { OpsError, requireSetting, type OpsSettings } from './settings.ts';

/**
 * Installation administration (S09). There is no administrator inside the
 * web app: these commands need the database owner or backup credentials on
 * the host, so no visitor, workspace owner or first sign-in can ever become
 * the installation's administrator, and installation actions stay separate
 * from workspace roles.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function withOwner<T>(
  s: OpsSettings,
  log: Logger,
  purpose: string,
  fn: (db: ReturnType<typeof createDatabase>) => Promise<T>,
) {
  const url = requireSetting(s.DATABASE_MIGRATION_URL, 'DATABASE_MIGRATION_URL (the owner role)', purpose);
  const pool = createPool({ connectionString: url, max: 1, applicationName: 'coldoutbox-ops', logger: log });
  try {
    return await fn(createDatabase(pool));
  } finally {
    await pool.end();
  }
}

async function withReader<T>(
  s: OpsSettings,
  log: Logger,
  purpose: string,
  fn: (pool: ReturnType<typeof createPool>) => Promise<T>,
) {
  const pool = createPool({
    connectionString: readerUrl(s, purpose),
    max: 1,
    applicationName: 'coldoutbox-ops',
    logger: log,
  });
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

export function status(s: OpsSettings, log: Logger): Promise<OperationsStatus> {
  return withReader(s, log, 'read installation-wide status', (pool) => operationsStatus(pool));
}

const seconds = (n: number | null) =>
  n === null
    ? 'none'
    : n < 120
      ? `${String(n)} s`
      : n < 7200
        ? `${String(Math.round(n / 60))} min`
        : `${(n / 3600).toFixed(1)} h`;
const mib = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MiB`;

export function formatStatus(st: OperationsStatus): string {
  const lines = [
    `ColdOutbox status at ${st.checkedAt}`,
    `Hold: ${st.hold ?? 'none'}`,
    `Database: PostgreSQL ${st.database.serverVersion}, ${mib(st.database.sizeBytes)}, ${String(st.database.connections)} of ${String(st.database.maxConnections)} connections`,
    `Worker: last heartbeat ${st.worker.lastSeenSecondsAgo === null ? 'never' : `${seconds(st.worker.lastSeenSecondsAgo)} ago`}, ${String(st.worker.liveInstances)} live, version ${st.worker.version ?? 'unknown'}`,
    'Queues (waiting / running / failed in 24 h / oldest waiting):',
    ...st.queues.map(
      (q) =>
        `  ${q.name}: ${String(q.queued)} / ${String(q.active)} / ${String(q.failed24h)} / ${seconds(q.oldestQueuedSeconds)}`,
    ),
    `Dispatch: ${String(st.dispatch.dueNow)} due now (oldest ${seconds(st.dispatch.oldestDueSeconds)}); ` +
      Object.entries(st.dispatch.intents)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(', '),
    `Mailboxes: ${
      Object.entries(st.mailboxes.byStatus)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(', ') || 'none'
    }; sync stale ${String(st.mailboxes.syncStale)}, failing ${String(st.mailboxes.syncFailing)} (worst ${String(st.mailboxes.maxConsecutiveFailures)} in a row)`,
    `Safety: ${String(st.safety.workspacesStopped)} workspaces stopped, ${String(st.safety.quarantines)} quarantined, ${String(st.safety.campaignsSafetyPaused)} campaigns paused by a safety rule, ${String(st.safety.urgentNotificationsOpen)} urgent notifications open`,
    `Recipients (24 h): ${String(st.recipients.optOuts24h)} opt-outs, ${String(st.recipients.deliveryFailures24h)} delivery failures; ${String(st.recipients.activeSuppressions)} do-not-contact entries`,
    `Money: ${String(st.money.ordersUnsettled)} unsettled orders, ${String(st.money.disputesOpen)} open disputes, ${String(st.money.aiTasksInProgress)} AI requests in progress, ${String(st.money.aiTasksUnknown)} unknown, ${String(st.money.unitsReserved)} units reserved, ${String(st.money.budgetReservationsOpen)} budget reservations open`,
    `Size: ${String(st.size.workspaces)} workspaces, ${String(st.size.users)} people, ${String(st.size.leads)} leads; largest tables ${st.size.largestTables
      .map((t) => `${t.name} ${mib(t.bytes)}`)
      .join(', ')}`,
  ];
  return lines.join('\n');
}

export async function setMaintenance(s: OpsSettings, log: Logger, on: boolean, note: string): Promise<boolean> {
  return withOwner(s, log, 'change the maintenance hold', (db) =>
    withDbContext(db, {}, (tx) =>
      on ? setInstallationHold(tx, 'maintenance', note) : releaseInstallationHold(tx, 'maintenance'),
    ),
  );
}

export async function quarantine(
  s: OpsSettings,
  log: Logger,
  input: { workspaceId: string; reason: string; reference: string | null; actor: string },
) {
  if (!UUID.test(input.workspaceId))
    throw new OpsError('Give the workspace ID (a UUID, from the workspace address or ops status).');
  if (input.reason.trim().length < 3) throw new OpsError('Give a reason (--reason "...").');
  return withOwner(s, log, 'quarantine a workspace', (db) =>
    withDbContext(db, { workspaceId: input.workspaceId }, (tx) =>
      quarantineWorkspace(tx, {
        workspaceId: input.workspaceId,
        reason: input.reason.trim().slice(0, 300),
        reference: input.reference?.slice(0, 120) ?? null,
        actor: input.actor.slice(0, 120),
        correlationId: `ops-${randomUUID().slice(0, 8)}`,
      }),
    ),
  );
}

export async function releaseWorkspace(
  s: OpsSettings,
  log: Logger,
  input: { workspaceId: string; note: string; actor: string },
) {
  if (!UUID.test(input.workspaceId)) throw new OpsError('Give the workspace ID (a UUID).');
  if (input.note.trim().length < 3) throw new OpsError('Say what the review found (--note "...").');
  return withOwner(s, log, 'release a quarantine', (db) =>
    withDbContext(db, { workspaceId: input.workspaceId }, (tx) =>
      releaseQuarantine(tx, {
        workspaceId: input.workspaceId,
        actor: input.actor.slice(0, 120),
        note: input.note.trim().slice(0, 300),
        correlationId: `ops-${randomUUID().slice(0, 8)}`,
      }),
    ),
  );
}

export async function listQuarantines(s: OpsSettings, log: Logger) {
  return withReader(s, log, 'list quarantines', async (pool) => {
    const rows = await pool.query<{
      workspace_id: string;
      reason: string;
      reference: string | null;
      placed_by: string;
      placed_at: string;
    }>(
      `select workspace_id, reason, reference, placed_by, placed_at::text as placed_at
         from coldoutbox.workspace_quarantines where released_at is null order by placed_at`,
    );
    return rows.rows;
  });
}

export interface KeyCheck {
  sealed: number;
  opened: number;
  keyIds: string[];
  configured: boolean;
}

/**
 * Key recovery check: can the configured MAILBOX_TOKEN_KEYS open the sealed
 * mailbox, AI, Postmaster Tools, blocklist and website analytics credentials of this (restored) database? Opens each value in
 * memory and discards it; nothing is printed but counts and key IDs.
 */
async function keyCheck(s: OpsSettings, pool: ReturnType<typeof createPool>): Promise<KeyCheck> {
  const rows = await pool.query<{ kind: string; workspace_id: string; ref: string; key_id: string; sealed: Buffer }>(
    `select 'mailbox' as kind, workspace_id, mailbox_id::text as ref, key_id, sealed from coldoutbox.mailbox_credentials
     union all
     select 'ai' as kind, workspace_id, provider as ref, key_id, sealed from coldoutbox.ai_credentials`,
  );
  // S04 and the revamp: blocklist and website analytics credentials.
  for (const [table, present] of [
    [
      'workspace_integrations',
      `select 'integration' as kind, workspace_id, provider as ref, key_id, sealed from coldoutbox.workspace_integrations`,
    ],
    [
      'analytics_connections',
      `select 'integration' as kind, workspace_id, provider as ref, key_id, sealed from coldoutbox.analytics_connections where sealed is not null`,
    ],
  ] as const) {
    const exists = await pool.query<{ present: boolean }>(
      `select to_regclass('coldoutbox.${table}') is not null as present`,
    );
    if (!exists.rows[0]?.present) continue;
    const extra = await pool.query<{ kind: string; workspace_id: string; ref: string; key_id: string; sealed: Buffer }>(
      present,
    );
    rows.rows.push(...extra.rows);
  }
  // S10: a schema restored from before S10 has no Postmaster table.
  const postmaster = await pool.query<{ present: boolean }>(
    `select to_regclass('coldoutbox.postmaster_connections') is not null as present`,
  );
  if (postmaster.rows[0]?.present) {
    const extra = await pool.query<{ kind: string; workspace_id: string; ref: string; key_id: string; sealed: Buffer }>(
      `select 'postmaster' as kind, workspace_id, 'google' as ref, key_id, sealed from coldoutbox.postmaster_connections
        where sealed is not null`,
    );
    rows.rows.push(...extra.rows);
  }
  const keyIds = [...new Set(rows.rows.map((r) => r.key_id))].sort();
  if (!s.MAILBOX_TOKEN_KEYS || !s.MAILBOX_TOKEN_KEY_ID)
    return { sealed: rows.rows.length, opened: 0, keyIds, configured: false };
  const keyring = createKeyring(s.MAILBOX_TOKEN_KEYS, s.MAILBOX_TOKEN_KEY_ID);
  let opened = 0;
  for (const r of rows.rows) {
    try {
      keyring.openText(
        r.sealed,
        r.kind === 'mailbox'
          ? sealingContext.credential(r.workspace_id, r.ref)
          : r.kind === 'postmaster'
            ? sealingContext.postmaster(r.workspace_id)
            : r.kind === 'integration'
              ? sealingContext.integration(r.workspace_id, r.ref)
              : sealingContext.aiCredential(r.workspace_id, r.ref),
      );
      opened += 1;
    } catch {
      // Counted as not opened; the value is never shown.
    }
  }
  return { sealed: rows.rows.length, opened, keyIds, configured: true };
}

export async function checkRecovery(s: OpsSettings, log: Logger): Promise<{ check: RecoveryCheck; keys: KeyCheck }> {
  return withReader(s, log, 'check a restored installation', async (pool) => ({
    check: await recoveryCheck(pool),
    keys: await keyCheck(s, pool),
  }));
}

export function formatRecovery(r: { check: RecoveryCheck; keys: KeyCheck }): string {
  const c = r.check;
  const todo: string[] = [];
  if (c.restoredUncertain > 0)
    todo.push(
      `${String(c.restoredUncertain)} messages may have gone out after the backup: check each mailbox's Sent folder and record the outcome in Sending (they are never resent).`,
    );
  if (c.acceptedAwaitingSentFolder > 0)
    todo.push(`${String(c.acceptedAwaitingSentFolder)} accepted messages still wait for the Sent folder.`);
  if (c.aiTasksUnknown > 0)
    todo.push(
      `${String(c.aiTasksUnknown)} AI requests are unknown: compare with the provider's usage before an owner closes them.`,
    );
  if (c.ordersUnsettled > 0 || c.disputesOpen > 0)
    todo.push(
      `${String(c.ordersUnsettled)} unsettled orders and ${String(c.disputesOpen)} open disputes: compare with the payment provider before turning payments on.`,
    );
  if (r.keys.sealed > 0 && r.keys.opened < r.keys.sealed)
    todo.push(
      `${String(r.keys.sealed - r.keys.opened)} of ${String(r.keys.sealed)} sealed credentials cannot be opened with the configured MAILBOX_TOKEN_KEYS (key IDs in the data: ${r.keys.keyIds.join(', ')}). Restore the keys or have owners reconnect.`,
    );
  return [
    `Hold: ${c.hold.kind ?? 'none'}${c.hold.backupId ? ` (backup ${c.hold.backupId}, snapshot ${c.hold.snapshotAt ?? 'unknown'})` : ''}`,
    `Workspaces: ${String(c.workspaces)}, stopped ${String(c.workspacesStopped)}`,
    `Messages: ${
      Object.entries(c.intents)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(', ') || 'none'
    }; uncertain after restore ${String(c.restoredUncertain)}, held after restore ${String(c.restoredHeld)}`,
    `AI: unknown requests ${String(c.aiTasksUnknown)}; units reserved ${String(c.unitsReserved)}, frozen ${String(c.unitsFrozen)}; budget reservations open ${String(c.budgetReservationsOpen)}`,
    `Payments: unsettled orders ${String(c.ordersUnsettled)}, open disputes ${String(c.disputesOpen)}`,
    `Protection: ${String(c.activeSuppressions)} do-not-contact entries; ${String(c.mailboxesConnected)} mailboxes connected`,
    `Old jobs waiting: ${String(c.pendingJobs)}`,
    `Keys: ${r.keys.configured ? `${String(r.keys.opened)} of ${String(r.keys.sealed)} sealed credentials open with the configured keys` : `MAILBOX_TOKEN_KEYS not set; ${String(r.keys.sealed)} sealed credentials not checked`}`,
    todo.length > 0 ? `To reconcile:\n${todo.map((t) => `  - ${t}`).join('\n')}` : 'Nothing left to reconcile.',
  ].join('\n');
}

export async function releaseRecovery(s: OpsSettings, log: Logger): Promise<boolean> {
  return withOwner(s, log, 'end the recovery hold', (db) =>
    withDbContext(db, {}, async (tx) => {
      const hold = await getInstallationHold(tx);
      if (hold.kind !== 'recovery') return false;
      return releaseInstallationHold(tx, 'recovery');
    }),
  );
}
