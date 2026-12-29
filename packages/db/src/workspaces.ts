import { and, asc, count, eq, sql } from 'drizzle-orm';
import type { Transaction } from './client.ts';
import type { WorkspaceRole } from './accounts.ts';
import { memberships, users, workspaces } from './schema.ts';

/**
 * Workspace reads and writes. Callers run these inside withDbContext() with
 * both the user and the workspace set, after checking membership and role.
 */

export interface MemberRow {
  userId: string;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  joinedAt: Date;
}

/** The caller's membership in the context workspace, or null. */
export async function findMembership(
  tx: Transaction,
  workspaceId: string,
  userId: string,
): Promise<{ role: WorkspaceRole } | null> {
  const [row] = await tx
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)));
  return row ?? null;
}

/**
 * Lock the workspace row. Every membership change takes this lock first, so
 * changes to one workspace's team happen one at a time and the last-owner rule
 * is checked against settled facts.
 */
export async function lockWorkspace(tx: Transaction, workspaceId: string): Promise<boolean> {
  const result = await tx.execute(sql`select id from coldoutbox.workspaces where id = ${workspaceId} for update`);
  return result.rows.length === 1;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  createdAt: Date;
  memberCount: number;
  ownerCount: number;
}

export async function getWorkspaceSummary(tx: Transaction, workspaceId: string): Promise<WorkspaceSummary | null> {
  const [workspace] = await tx
    .select({ id: workspaces.id, name: workspaces.name, createdAt: workspaces.createdAt })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!workspace) return null;
  const [counts] = await tx
    .select({
      members: count(),
      owners: sql<number>`count(*) filter (where ${memberships.role} = 'owner')::int`,
    })
    .from(memberships)
    .where(eq(memberships.workspaceId, workspaceId));
  return { ...workspace, memberCount: counts?.members ?? 0, ownerCount: counts?.owners ?? 0 };
}

export async function listMembers(tx: Transaction, workspaceId: string): Promise<MemberRow[]> {
  return tx
    .select({
      userId: memberships.userId,
      displayName: users.displayName,
      email: users.email,
      role: memberships.role,
      joinedAt: memberships.createdAt,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.workspaceId, workspaceId))
    .orderBy(
      sql`case ${memberships.role} when 'owner' then 0 when 'operator' then 1 when 'reviewer' then 2 else 3 end`,
      asc(users.displayName),
      asc(memberships.userId),
    );
}

/**
 * Rename the context workspace. Pending invitations carry a snapshot of the
 * name for the invited person, so their snapshots follow the new name.
 * Used and withdrawn invitations keep the name they were sent with.
 */
export async function renameWorkspace(tx: Transaction, workspaceId: string, name: string): Promise<void> {
  await tx.update(workspaces).set({ name }).where(eq(workspaces.id, workspaceId));
  await tx.execute(sql`
    update coldoutbox.invitations set workspace_name = ${name}
     where workspace_id = ${workspaceId}
       and accepted_at is null and declined_at is null and revoked_at is null`);
}
