import { sql } from 'drizzle-orm';
import type { Database } from './client.ts';
import { setDbContext, withDbContext } from './context.ts';
import { allWorkspaceIds } from './mailboxes.ts';
import type { SendingServerMode } from './schema.ts';
import { notify, stopWorkspaceSending } from './sending.ts';

/** Shown as the emergency stop's note after real sending is switched on. */
export const SENDING_ACTIVATED_NOTE =
  'Real sending was switched on for this server. Nothing that was waiting goes out until someone here resumes sending.';

/**
 * Record the OUTBOUND_SENDING mode a process started with. Turning real sending on must never send by itself:
 * when a worker starts live after any other recorded mode (or none), every workspace with mail that could still
 * go out (scheduled, waiting or held, not made by the simulator) gets the emergency stop first, in the same
 * transaction. Nothing is sent, launched or released until a person resumes it. Returns how many were stopped.
 */
export async function recordSendingServerMode(db: Database, mode: SendingServerMode): Promise<{ stopped: number }> {
  return withDbContext(db, { scheduler: 'on' }, async (tx) => {
    await tx.execute(sql`
      insert into coldoutbox.sending_server_mode (id, mode) values (1, 'off') on conflict (id) do nothing`);
    // Locked, so two workers starting together apply the stop once.
    // changed_at is refreshed by every worker heartbeat (confirmSendingServerMode). A heartbeat well after it
    // came from a release that does not record the mode, as after a rollback, so what it recorded is stale.
    const prior = await tx.execute<{ mode: SendingServerMode; stale: boolean }>(sql`
      select s.mode, exists (select 1 from coldoutbox.service_heartbeats h
                              where h.last_seen_at > s.changed_at + interval '3 minutes') as stale
        from coldoutbox.sending_server_mode s where s.id = 1 for update`);
    const recorded = prior.rows[0];
    let stopped = 0;
    if (mode === 'live' && (recorded?.mode !== 'live' || recorded.stale)) {
      for (const workspaceId of await allWorkspaceIds(tx)) {
        await setDbContext(tx, { workspaceId });
        const pending = await tx.execute<{ found: boolean }>(sql`
          select exists (select 1 from coldoutbox.send_intents
            where workspace_id = ${workspaceId} and status in ('scheduled', 'waiting', 'held') and not simulated) as found`);
        if (!pending.rows[0]?.found) continue;
        const result = await stopWorkspaceSending(tx, { workspaceId, userId: null, note: SENDING_ACTIVATED_NOTE });
        if (!result.changed) continue;
        stopped += 1;
        await notify(tx, workspaceId, {
          kind: 'sending_stopped',
          severity: 'urgent',
          title: 'Real sending is on: check what is waiting',
          body: 'Sending is stopped for this workspace so that nothing from before goes out by itself. Check scheduled messages, then resume sending.',
          link: null,
          dedupeKey: `sending-activated:${new Date().toISOString()}`,
        });
      }
    }
    await tx.execute(sql`
      update coldoutbox.sending_server_mode set mode = ${mode}, changed_at = now() where id = 1`);
    return { stopped };
  });
}

/** Called with each worker heartbeat: the recorded mode still describes what is running. */
export async function confirmSendingServerMode(db: Database): Promise<void> {
  await db.execute(sql`update coldoutbox.sending_server_mode set changed_at = now() where id = 1`);
}
