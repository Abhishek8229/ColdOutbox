import { sql, type SQL } from 'drizzle-orm';

/**
 * The one rule for recording a permanent refusal (1.14): the recipient's own
 * request, or a refusal recorded in an imported file. Used by replies, the
 * one-click opt-out, imports and the replay of decisions after a restore.
 */

/** Runs one statement: a transaction, or a plain connection behind an adapter (after a restore). */
export interface RefusalExecutor {
  execute(query: SQL): Promise<{ rowCount?: number | null }>;
}

export interface PermanentRefusals {
  workspaceId: string;
  emailHashes: readonly string[];
  reason: 'recipient_request' | 'imported_refusal';
  note: string | null;
  eventId?: string | null;
  importId?: string | null;
  createdBy?: string | null;
}

/**
 * A weaker active entry (by hand, from a bounce) is withdrawn in favour of the
 * permanent one in the same transaction, so withdrawing that entry later cannot
 * lift the refusal. An existing permanent entry is kept as it is. Returns the
 * number of entries added.
 */
export async function recordPermanentRefusals(db: RefusalExecutor, input: PermanentRefusals): Promise<number> {
  const hashes = sql`${sql.param(input.emailHashes)}::text[]`;
  const replaced =
    input.reason === 'recipient_request'
      ? "Replaced by the recipient's own request to stop contact."
      : 'Replaced by a refusal recorded in an imported file.';
  let added = 0;
  // A weaker entry committed by someone else between the two statements makes the insert skip that address.
  // The second pass sees it and replaces it.
  for (let pass = 0; pass < 2 && added < input.emailHashes.length; pass++) {
    await db.execute(sql`
      update coldoutbox.suppressions
         set withdrawn_at = now(), withdrawn_by = ${input.createdBy ?? null}, withdrawn_note = ${replaced}
       where workspace_id = ${input.workspaceId} and email_hash = any(${hashes}) and withdrawn_at is null
         and reason in ('manual', 'delivery_failure')`);
    const res = await db.execute(sql`
      insert into coldoutbox.suppressions (workspace_id, email_hash, reason, note, event_id, import_id, created_by)
      select ${input.workspaceId}, h, ${input.reason}, ${input.note}, ${input.eventId ?? null},
             ${input.importId ?? null}, ${input.createdBy ?? null}
        from unnest(${hashes}) as h
      on conflict (workspace_id, email_hash) where withdrawn_at is null do nothing`);
    added += res.rowCount ?? 0;
  }
  return added;
}
