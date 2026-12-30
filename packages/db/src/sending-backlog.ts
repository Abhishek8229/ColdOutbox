import { sql } from 'drizzle-orm';
import type { Transaction } from './client.ts';

/**
 * A wait that belongs to the sending mailbox (its domain's authentication, its spacing, a shared limit) holds
 * every due message of the campaign from that mailbox, not only the one just looked at. They take the same new
 * time and reason in one statement, so a long backlog is not claimed and decided one message at a time ahead of
 * mail that can go. Nothing is sent or approved here: each message meets every check again when it comes due.
 *
 * Only messages that are due, unclaimed and unlocked move, only later, and in their earlier order (the new
 * times differ by a microsecond). The caller holds the workspace's reservation lock.
 */
export async function deferDueMailboxMessages(
  tx: Transaction,
  input: {
    workspaceId: string;
    campaignId: string;
    mailboxId: string;
    simulated: boolean;
    now: Date;
    until: Date;
    reason: string;
    /**
     * With a sending pattern: messages planned before this, or waiting to be re-planned, are left for the
     * re-plan of the mailbox's schedule. Null without a pattern.
     */
    replanBefore: Date | null;
    /** The most one call moves, well inside the statement timeout; the next decision takes the rest. */
    limit?: number;
  },
): Promise<number> {
  const { workspaceId } = input;
  const planned = input.replanBefore
    ? sql`and i.due_at >= ${input.replanBefore.toISOString()}::timestamptz and i.reason is distinct from 'replan_pending'`
    : sql``;
  const held = await tx.execute<{ id: string }>(sql`
    select i.id
      from coldoutbox.send_schedule s
      join coldoutbox.send_intents i on i.workspace_id = s.workspace_id and i.id = s.intent_id
     where s.workspace_id = ${workspaceId} and s.due_at <= now()
       and i.kind = 'campaign' and i.campaign_id = ${input.campaignId} and i.mailbox_id = ${input.mailboxId}
       and i.status = 'scheduled' and i.simulated = ${input.simulated}
       and i.due_at <= ${input.now.toISOString()}::timestamptz ${planned}
     order by s.due_at, i.id
     limit ${input.limit ?? 2000}
       for update of s, i skip locked`);
  if (held.rows.length === 0) return 0;
  // The ids travel as one value, and the schedule is written by upsert, so neither write depends on a join plan.
  await tx.execute(sql`
    with placed as (
      select v.id::uuid as id, ${input.until.toISOString()}::timestamptz + v.n * interval '1 microsecond' as at
        from jsonb_array_elements_text(${JSON.stringify(held.rows.map((r) => r.id))}::jsonb) with ordinality as v(id, n)
    ), moved as (
      update coldoutbox.send_intents i set reason = ${input.reason}, due_at = placed.at, updated_at = now()
        from placed
       where i.workspace_id = ${workspaceId} and i.id = placed.id
      returning i.id, i.due_at
    )
    insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
    select moved.id, ${workspaceId}, moved.due_at from moved
    on conflict (intent_id) do update set due_at = excluded.due_at`);
  return held.rows.length;
}
