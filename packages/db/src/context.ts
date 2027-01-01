import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { Database, Transaction } from './client.ts';

/**
 * Row security context. Every query on an S01 table runs inside
 * withDbContext(), which opens a transaction and sets the context with
 * set_config(name, value, true). The settings are transaction-local, so they
 * disappear at commit or rollback and a pooled connection never carries one
 * request's identity or workspace into the next. Without context, row security
 * denies everything.
 */
export interface DbContext {
  userId?: string | null;
  workspaceId?: string | null;
  sessionTokenHash?: string | null;
  loginBindingHash?: string | null;
  loginIssuer?: string | null;
  loginSubject?: string | null;
  invitationTokenHash?: string | null;
  /** SHA-256 of the OAuth state a mailbox provider sent back (S03). */
  mailboxStateHash?: string | null;
  /** 'on' only in the worker's sync scheduler, which reads due times across workspaces (S03). */
  scheduler?: string | null;
  /** SHA-256 of a one-click opt-out token a recipient presented (S06). */
  optOutTokenHash?: string | null;
  /** S08: the one order a verified payment notice names, so its workspace can be found without a session. */
  paymentOrderId?: string | null;
  /** S10: SHA-256 of the OAuth state Google sent back after Postmaster Tools consent. */
  postmasterStateHash?: string | null;
  /** 'on' on a server that is not a test double (set by withDbContext, see useGenuineRecordsOnly). */
  genuineOnly?: string | null;
}

const SETTINGS: Record<keyof DbContext, string> = {
  userId: 'coldoutbox.user_id',
  workspaceId: 'coldoutbox.workspace_id',
  sessionTokenHash: 'coldoutbox.session_token_hash',
  loginBindingHash: 'coldoutbox.login_binding_hash',
  loginIssuer: 'coldoutbox.login_issuer',
  loginSubject: 'coldoutbox.login_subject',
  invitationTokenHash: 'coldoutbox.invitation_token_hash',
  mailboxStateHash: 'coldoutbox.mailbox_state_hash',
  scheduler: 'coldoutbox.scheduler',
  optOutTokenHash: 'coldoutbox.opt_out_token_hash',
  paymentOrderId: 'coldoutbox.payment_order_id',
  postmasterStateHash: 'coldoutbox.postmaster_state_hash',
  genuineOnly: 'coldoutbox.genuine_only',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;

function validate(key: keyof DbContext, value: string): void {
  const ok =
    key === 'scheduler' || key === 'genuineOnly'
      ? value === 'on'
      : key === 'userId' || key === 'workspaceId' || key === 'paymentOrderId'
        ? UUID.test(value)
        : key.endsWith('Hash')
          ? HASH.test(value)
          : value.length > 0 && value.length <= 300;
  if (!ok) throw new Error(`Invalid database context value for ${key}.`);
}

/** Set (or change) context keys inside an open transaction. Keys not given are left as they are. */
export async function setDbContext(tx: Transaction, ctx: DbContext): Promise<void> {
  const parts = (Object.keys(ctx) as (keyof DbContext)[]).map((key) => {
    const value = ctx[key] ?? '';
    if (value !== '') validate(key, value);
    return sql`set_config(${SETTINGS[key]}, ${value}, true)`;
  });
  if (parts.length === 0) return;
  await tx.execute(sql`select ${sql.join(parts, sql`, `)}`);
}

/**
 * Records made by test doubles (the mailbox, Postmaster Tools, blocklist, research and analytics simulators,
 * and fixed DNS answers) are marked as simulated. A server that is not a test double reports none of them as
 * real and never reads a provider with them: it marks its database handle once, and every transaction of that
 * handle filters them where genuine() is used. Only reporting and provider reads use it. Suppression, claims,
 * daily limits and duplicate prevention count every record.
 */
const GENUINE_ONLY = new WeakSet<Database>();

export function useGenuineRecordsOnly(db: Database, on: boolean): void {
  if (on) GENUINE_ONLY.add(db);
  else GENUINE_ONLY.delete(db);
}

const hiding = sql`coalesce(current_setting('coldoutbox.genuine_only', true), '') = 'on'`;

/** True unless this server hides simulated records and `simulated` is true. */
export const genuine = (simulated: SQLWrapper): SQL => sql`(not coalesce(${simulated}, false) or not ${hiding})`;

/** The same for a record that only names its mailbox. A removed mailbox keeps its records. */
export const genuineMailbox = (mailboxId: SQLWrapper): SQL =>
  sql`not exists (select 1 from coldoutbox.mailboxes sim where sim.id = ${mailboxId} and sim.simulated and ${hiding})`;

/** Run `fn` in a transaction that carries exactly this context. */
export function withDbContext<T>(
  db: Database,
  ctx: DbContext,
  fn: (tx: Transaction) => Promise<T>,
  options: { snapshot?: boolean } = {},
): Promise<T> {
  // snapshot: every statement sees the database as it was at the first one (repeatable read),
  // for work that reads in several steps, such as a streamed export.
  return db.transaction(
    async (tx) => {
      const full: DbContext = {};
      for (const key of Object.keys(SETTINGS) as (keyof DbContext)[]) full[key] = ctx[key] ?? null;
      full.genuineOnly = GENUINE_ONLY.has(db) ? 'on' : null;
      await setDbContext(tx, full);
      return fn(tx);
    },
    options.snapshot ? { isolationLevel: 'repeatable read' } : undefined,
  );
}
