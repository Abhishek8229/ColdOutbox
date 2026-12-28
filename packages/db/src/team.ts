import type { ActivityAction } from '@coldoutbox/core';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import type { Transaction } from './client.ts';
import type { WorkspaceRole } from './accounts.ts';
import { activityEvents, invitations, memberships, users, type INVITATION_ROLES } from './schema.ts';

/**
 * Team changes: invitations, roles, removal, ownership and the activity entry
 * that each one writes in the same transaction. Callers hold the workspace
 * lock (lockWorkspace) and have checked permission and the business rule.
 */

export type InvitationRole = (typeof INVITATION_ROLES)[number];
export type InvitationRow = typeof invitations.$inferSelect;
export type ActivityRow = typeof activityEvents.$inferSelect;

export interface ActivityEntry {
  workspaceId: string;
  actorUserId: string | null;
  actorName: string;
  action: ActivityAction;
  reason: string;
  subjectType:
    | 'workspace'
    | 'invitation'
    | 'member'
    | 'import'
    | 'lead'
    | 'leads'
    | 'tag'
    | 'source'
    | 'list'
    | 'stage'
    | 'view'
    | 'mailbox'
    | 'conversation'
    | 'hold'
    | 'company'
    | 'domain'
    | 'integration'
    | 'campaign';
  subjectId: string;
  subjectLabel: string;
  details?: Record<string, string>;
  correlationId: string;
}

/** Write one activity entry and return its ID (bulk changes link it to each lead they changed). */
/** Shorten text to the column's limit (characters, never splitting one), marking what was cut. */
const fit = (value: string, max: number) => {
  // Code points, as PostgreSQL's char_length counts.
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join('')}…`;
};

export async function recordActivity(tx: Transaction, entry: ActivityEntry): Promise<string> {
  const [row] = await tx
    .insert(activityEvents)
    .values({
      ...entry,
      reason: fit(entry.reason, 300),
      subjectLabel: fit(entry.subjectLabel, 200),
      actorName: fit(entry.actorName, 100),
      details: entry.details ?? {},
    })
    .returning({ id: activityEvents.id });
  if (!row) throw new Error('activity entry was not written');
  return row.id;
}

// ---------------------------------------------------------------------------
// Invitations (owner side, inside the workspace context)
// ---------------------------------------------------------------------------

export async function listInvitations(tx: Transaction, workspaceId: string, limit = 100): Promise<InvitationRow[]> {
  return tx
    .select()
    .from(invitations)
    .where(eq(invitations.workspaceId, workspaceId))
    .orderBy(desc(invitations.createdAt))
    .limit(limit);
}

export async function countPendingInvitations(tx: Transaction, workspaceId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(invitations)
    .where(
      and(
        eq(invitations.workspaceId, workspaceId),
        isNull(invitations.acceptedAt),
        isNull(invitations.declinedAt),
        isNull(invitations.revokedAt),
        sql`${invitations.expiresAt} > now()`,
      ),
    );
  return row?.n ?? 0;
}

/** Withdraw every still-usable invitation for this address in this workspace. Returns their IDs. */
export async function revokePendingFor(
  tx: Transaction,
  input: { workspaceId: string; email: string; revokedBy: string },
): Promise<string[]> {
  const rows = await tx
    .update(invitations)
    .set({ revokedAt: sql`now()`, revokedBy: input.revokedBy })
    .where(
      and(
        eq(invitations.workspaceId, input.workspaceId),
        eq(invitations.email, input.email),
        isNull(invitations.acceptedAt),
        isNull(invitations.declinedAt),
        isNull(invitations.revokedAt),
      ),
    )
    .returning({ id: invitations.id });
  return rows.map((r) => r.id);
}

export async function insertInvitation(
  tx: Transaction,
  input: {
    workspaceId: string;
    email: string;
    role: InvitationRole;
    tokenHash: string;
    workspaceName: string;
    inviterName: string;
    createdBy: string;
    ttlHours: number;
  },
): Promise<InvitationRow> {
  const { ttlHours, ...values } = input;
  const [row] = await tx
    .insert(invitations)
    .values({ ...values, expiresAt: sql`now() + make_interval(hours => ${ttlHours})` })
    .returning();
  if (!row) throw new Error('The invitation was not stored.');
  return row;
}

/** Withdraw one invitation if it is still unused. Null when it does not exist in this workspace. */
export async function revokeInvitation(
  tx: Transaction,
  input: { workspaceId: string; invitationId: string; revokedBy: string },
): Promise<{ row: InvitationRow; changed: boolean } | null> {
  const [existing] = await tx
    .select()
    .from(invitations)
    .where(and(eq(invitations.workspaceId, input.workspaceId), eq(invitations.id, input.invitationId)))
    .for('update');
  if (!existing) return null;
  if (existing.acceptedAt || existing.declinedAt || existing.revokedAt) return { row: existing, changed: false };
  const [row] = await tx
    .update(invitations)
    .set({ revokedAt: sql`now()`, revokedBy: input.revokedBy })
    .where(eq(invitations.id, existing.id))
    .returning();
  return { row: row ?? existing, changed: true };
}

// ---------------------------------------------------------------------------
// Invitations (invited person's side, by the link's secret)
// ---------------------------------------------------------------------------

/** The invitation this secret opens, without a lock. Used to learn its workspace before locking in order. */
export async function findInvitationByToken(tx: Transaction, tokenHash: string): Promise<InvitationRow | null> {
  const [row] = await tx.select().from(invitations).where(eq(invitations.tokenHash, tokenHash));
  return row ?? null;
}

/**
 * The invitation this secret opens, locked for the rest of the transaction.
 * Lock order everywhere is workspace first, then invitation, so accepting
 * cannot deadlock with withdrawing or re-inviting.
 */
export async function lockInvitationByToken(tx: Transaction, tokenHash: string): Promise<InvitationRow | null> {
  const [row] = await tx.select().from(invitations).where(eq(invitations.tokenHash, tokenHash)).for('update');
  return row ?? null;
}

export async function markInvitationAccepted(tx: Transaction, invitationId: string, userId: string): Promise<void> {
  await tx
    .update(invitations)
    .set({ acceptedAt: sql`now()`, acceptedBy: userId })
    .where(eq(invitations.id, invitationId));
}

export async function markInvitationDeclined(tx: Transaction, invitationId: string): Promise<void> {
  await tx
    .update(invitations)
    .set({ declinedAt: sql`now()` })
    .where(eq(invitations.id, invitationId));
}

export async function insertMembership(
  tx: Transaction,
  input: { workspaceId: string; userId: string; role: WorkspaceRole },
): Promise<void> {
  await tx.insert(memberships).values(input);
  await tx
    .update(users)
    .set({ provisionedAt: sql`coalesce(${users.provisionedAt}, now())` })
    .where(eq(users.id, input.userId));
}

/** The signed-in user's own account facts (user context). */
export async function getAccount(
  tx: Transaction,
  userId: string,
): Promise<{ email: string; displayName: string; provisioned: boolean } | null> {
  const [row] = await tx
    .select({ email: users.email, displayName: users.displayName, provisionedAt: users.provisionedAt })
    .from(users)
    .where(eq(users.id, userId));
  return row ? { email: row.email, displayName: row.displayName, provisioned: row.provisionedAt !== null } : null;
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

export interface MemberFactsRow {
  userId: string;
  role: WorkspaceRole;
  displayName: string;
  email: string;
}

export async function getMember(tx: Transaction, workspaceId: string, userId: string): Promise<MemberFactsRow | null> {
  const [row] = await tx
    .select({
      userId: memberships.userId,
      role: memberships.role,
      displayName: users.displayName,
      email: users.email,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)));
  return row ?? null;
}

export async function countOwners(tx: Transaction, workspaceId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, 'owner')));
  return row?.n ?? 0;
}

/** Is any member of this workspace signed in with this address? Used to refuse pointless invitations. */
export async function memberWithEmail(tx: Transaction, workspaceId: string, email: string): Promise<boolean> {
  const [row] = await tx
    .select({ userId: memberships.userId })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.workspaceId, workspaceId), sql`lower(${users.email}) = ${email}`))
    .limit(1);
  return Boolean(row);
}

export async function setMemberRole(
  tx: Transaction,
  input: { workspaceId: string; userId: string; role: WorkspaceRole },
): Promise<void> {
  await tx
    .update(memberships)
    .set({ role: input.role, updatedAt: sql`now()` })
    .where(and(eq(memberships.workspaceId, input.workspaceId), eq(memberships.userId, input.userId)));
}

export async function deleteMember(tx: Transaction, input: { workspaceId: string; userId: string }): Promise<void> {
  await tx
    .delete(memberships)
    .where(and(eq(memberships.workspaceId, input.workspaceId), eq(memberships.userId, input.userId)));
}

// ---------------------------------------------------------------------------
// Activity history
// ---------------------------------------------------------------------------

export async function listActivity(
  tx: Transaction,
  input: { workspaceId: string; before?: number; limit: number },
): Promise<ActivityRow[]> {
  return tx
    .select()
    .from(activityEvents)
    .where(
      and(
        eq(activityEvents.workspaceId, input.workspaceId),
        input.before === undefined ? undefined : lt(activityEvents.seq, input.before),
      ),
    )
    .orderBy(desc(activityEvents.seq))
    .limit(input.limit);
}
