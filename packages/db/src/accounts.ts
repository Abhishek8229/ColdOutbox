import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import type { Database, Transaction } from './client.ts';
import { setDbContext, withDbContext } from './context.ts';
import { loginAttempts, memberships, sessions, users, workspaces, type SessionRevokeReason } from './schema.ts';

/**
 * Sign-in attempts, accounts and sessions. Every function opens its own
 * transaction with the narrowest row security context it needs. Times come
 * from the database clock.
 */

export type WorkspaceRole = (typeof memberships.$inferSelect)['role'];

// ---------------------------------------------------------------------------
// Sign-in attempts
// ---------------------------------------------------------------------------

export async function createLoginAttempt(
  db: Database,
  input: { bindingHash: string; nonceHash: string; ttlSeconds: number },
): Promise<{ expiresAt: Date }> {
  return withDbContext(db, { loginBindingHash: input.bindingHash }, async (tx) => {
    // Opportunistic clean-up of attempts that expired over an hour ago (policy allows only those).
    await tx.execute(
      sql`delete from coldoutbox.login_attempts where id in (
            select id from coldoutbox.login_attempts where expires_at < now() - interval '1 hour' limit 100)`,
    );
    const [row] = await tx
      .insert(loginAttempts)
      .values({
        bindingHash: input.bindingHash,
        nonceHash: input.nonceHash,
        expiresAt: sql`now() + make_interval(secs => ${input.ttlSeconds})`,
      })
      .returning({ expiresAt: loginAttempts.expiresAt });
    if (!row) throw new Error('The sign-in attempt was not stored.');
    return row;
  });
}

export type ConsumeAttemptResult =
  { ok: true; bindingHash: string } | { ok: false; reason: 'missing' | 'expired' | 'used' | 'mismatch' };

/**
 * Spend the attempt that belongs to this browser AND carries this nonce,
 * exactly once, before it expires. Each candidate binding (one cookie per open
 * sign-in tab) is tried in its own narrow context. A second call, a call after
 * expiry or a nonce from another browser fails.
 */
export async function consumeLoginAttempt(
  db: Database,
  bindingHashes: readonly string[],
  nonceHash: string,
): Promise<ConsumeAttemptResult> {
  let reason: 'missing' | 'expired' | 'used' | 'mismatch' = 'missing';
  for (const bindingHash of bindingHashes) {
    const outcome = await withDbContext(db, { loginBindingHash: bindingHash }, async (tx) => {
      const [used] = await tx
        .update(loginAttempts)
        .set({ consumedAt: sql`now()` })
        .where(
          and(
            eq(loginAttempts.bindingHash, bindingHash),
            eq(loginAttempts.nonceHash, nonceHash),
            isNull(loginAttempts.consumedAt),
            gt(loginAttempts.expiresAt, sql`now()`),
          ),
        )
        .returning({ id: loginAttempts.id });
      if (used) return 'ok' as const;
      const [existing] = await tx
        .select({ consumedAt: loginAttempts.consumedAt, nonceHash: loginAttempts.nonceHash })
        .from(loginAttempts)
        .where(eq(loginAttempts.bindingHash, bindingHash));
      if (!existing) return 'missing' as const;
      if (existing.nonceHash !== nonceHash) return 'mismatch' as const;
      return existing.consumedAt ? ('used' as const) : ('expired' as const);
    });
    if (outcome === 'ok') return { ok: true, bindingHash };
    // A matching attempt that was used or expired explains more than a mismatch.
    if (outcome === 'used' || outcome === 'expired') reason = outcome;
    else if (outcome === 'mismatch' && reason === 'missing') reason = 'mismatch';
  }
  return { ok: false, reason };
}

// ---------------------------------------------------------------------------
// Accounts and workspaces created at sign-in
// ---------------------------------------------------------------------------

export interface SessionTiming {
  idleSeconds: number;
  absoluteSeconds: number;
}

export interface SignInInput {
  identity: { issuer: string; subject: string; email: string };
  displayName: string;
  workspaceName: string;
  /** Sign-in started from an invitation link: wait for an explicit accept or decline before creating a workspace. */
  deferWorkspace: boolean;
  newTokenHash: string;
  /** The browser's previous session cookie, if any. It is revoked so one browser holds one session. */
  previousTokenHash: string | null;
  timing: SessionTiming;
}

export interface SignInResult {
  userId: string;
  sessionId: string;
  isNewUser: boolean;
  createdWorkspaceId: string | null;
}

/**
 * Insert a workspace and its first owner. Caller holds the user row lock and
 * has set the user context. The activity hook lets later stages record the event
 * in the same transaction.
 */
export type WorkspaceCreatedHook = (
  tx: Transaction,
  workspace: { id: string; name: string; ownerId: string },
) => Promise<void>;

export async function insertWorkspaceWithOwner(
  tx: Transaction,
  input: { userId: string; name: string; onCreated?: WorkspaceCreatedHook },
): Promise<string> {
  const workspaceId = randomUUID();
  await setDbContext(tx, { workspaceId });
  await tx.insert(workspaces).values({ id: workspaceId, name: input.name, createdBy: input.userId });
  await tx.insert(memberships).values({ workspaceId, userId: input.userId, role: 'owner' });
  await tx
    .update(users)
    .set({ provisionedAt: sql`coalesce(${users.provisionedAt}, now())` })
    .where(eq(users.id, input.userId));
  await input.onCreated?.(tx, { id: workspaceId, name: input.name, ownerId: input.userId });
  await setDbContext(tx, { workspaceId: null });
  return workspaceId;
}

/**
 * S09: whether an account exists for this verified identity, without creating
 * one. Used to refuse only new accounts when a network creates too many.
 */
export async function userExists(db: Database, identity: { issuer: string; subject: string }): Promise<boolean> {
  return withDbContext(db, { loginIssuer: identity.issuer, loginSubject: identity.subject }, async (tx) => {
    const rows = await tx.execute<{ found: boolean }>(sql`
      select exists (select 1 from coldoutbox.users where issuer = ${identity.issuer} and subject = ${identity.subject}) as found`);
    return rows.rows[0]?.found ?? false;
  });
}

/**
 * Find or create the account for a verified identity, create its private
 * workspace on first sign-in, and open a new session. Concurrent sign-ins for
 * one identity serialise on the users row, so only one account and one
 * workspace can ever be created.
 */
export async function signIn(
  db: Database,
  input: SignInInput,
  onWorkspaceCreated?: WorkspaceCreatedHook,
): Promise<SignInResult> {
  const { identity } = input;
  return withDbContext(db, { loginIssuer: identity.issuer, loginSubject: identity.subject }, async (tx) => {
    const [account] = await tx
      .insert(users)
      .values({
        issuer: identity.issuer,
        subject: identity.subject,
        email: identity.email,
        displayName: input.displayName,
      })
      .onConflictDoUpdate({
        target: [users.issuer, users.subject],
        set: { email: identity.email, displayName: input.displayName, lastSignInAt: sql`now()` },
      })
      .returning({
        id: users.id,
        provisionedAt: users.provisionedAt,
        isNew: sql<boolean>`(xmax = 0)`,
      });
    if (!account) throw new Error('The account could not be stored.');
    await setDbContext(tx, { userId: account.id });

    let createdWorkspaceId: string | null = null;
    if (account.provisionedAt === null && !input.deferWorkspace) {
      createdWorkspaceId = await insertWorkspaceWithOwner(tx, {
        userId: account.id,
        name: input.workspaceName,
        ...(onWorkspaceCreated ? { onCreated: onWorkspaceCreated } : {}),
      });
    }

    if (input.previousTokenHash) {
      await setDbContext(tx, { sessionTokenHash: input.previousTokenHash });
      await tx
        .update(sessions)
        .set({ revokedAt: sql`now()`, revokedReason: 'replaced' })
        .where(and(eq(sessions.tokenHash, input.previousTokenHash), isNull(sessions.revokedAt)));
      await setDbContext(tx, { sessionTokenHash: null });
    }

    const [session] = await tx
      .insert(sessions)
      .values({
        userId: account.id,
        tokenHash: input.newTokenHash,
        activeWorkspaceId: createdWorkspaceId,
        idleExpiresAt: sql`now() + make_interval(secs => ${Math.min(input.timing.idleSeconds, input.timing.absoluteSeconds)})`,
        absoluteExpiresAt: sql`now() + make_interval(secs => ${input.timing.absoluteSeconds})`,
      })
      .returning({ id: sessions.id });
    if (!session) throw new Error('The session could not be stored.');
    return { userId: account.id, sessionId: session.id, isNewUser: account.isNew, createdWorkspaceId };
  });
}

/**
 * Create a private workspace for a user who has none: a new user who declined
 * an invitation, or someone removed from every workspace. Refused when the user
 * already belongs to a workspace, so the call cannot be used to create many.
 */
export async function ensureOwnWorkspace(
  db: Database,
  input: { userId: string; name: string },
  onWorkspaceCreated?: WorkspaceCreatedHook,
): Promise<{ created: boolean; workspaceId: string | null }> {
  return withDbContext(db, { userId: input.userId }, async (tx) => {
    // Serialise with concurrent calls and sign-ins for this user.
    const locked = await tx.execute(sql`select id from coldoutbox.users where id = ${input.userId} for update`);
    if (locked.rows.length === 0) throw new Error('The account does not exist.');
    const [existing] = await tx
      .select({ workspaceId: memberships.workspaceId })
      .from(memberships)
      .where(eq(memberships.userId, input.userId))
      .limit(1);
    if (existing) return { created: false, workspaceId: null };
    const workspaceId = await insertWorkspaceWithOwner(tx, {
      userId: input.userId,
      name: input.name,
      ...(onWorkspaceCreated ? { onCreated: onWorkspaceCreated } : {}),
    });
    return { created: true, workspaceId };
  });
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface ActiveSession {
  sessionId: string;
  userId: string;
  email: string;
  displayName: string;
  provisioned: boolean;
  activeWorkspaceId: string | null;
  createdAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

/**
 * `replaced`: the session was rotated or replaced by a newer one in the same browser. A request that
 * still carried the old cookie must not clear the cookie, because the browser may already hold the new one.
 */
export type LoadSessionResult =
  { status: 'active'; session: ActiveSession } | { status: 'expired' | 'missing' | 'replaced' };

/**
 * Look a session up by its token hash. Expired sessions are revoked on sight.
 * The idle deadline slides forward at most once per `touchAfterSeconds`, and
 * never past the absolute deadline.
 */
export async function loadSession(
  db: Database,
  tokenHash: string,
  options: { idleSeconds: number; touchAfterSeconds: number },
): Promise<LoadSessionResult> {
  return withDbContext(db, { sessionTokenHash: tokenHash }, async (tx) => {
    const [row] = await tx
      .select({
        id: sessions.id,
        userId: sessions.userId,
        activeWorkspaceId: sessions.activeWorkspaceId,
        createdAt: sessions.createdAt,
        idleExpiresAt: sessions.idleExpiresAt,
        absoluteExpiresAt: sessions.absoluteExpiresAt,
        revokedAt: sessions.revokedAt,
        revokedReason: sessions.revokedReason,
        expired: sql<boolean>`(${sessions.idleExpiresAt} <= now() or ${sessions.absoluteExpiresAt} <= now())`,
        touch: sql<boolean>`(${sessions.lastSeenAt} < now() - make_interval(secs => ${options.touchAfterSeconds}))`,
      })
      .from(sessions)
      .where(eq(sessions.tokenHash, tokenHash));
    if (!row) return { status: 'missing' };
    if (row.revokedAt !== null) {
      return { status: row.revokedReason === 'rotated' || row.revokedReason === 'replaced' ? 'replaced' : 'missing' };
    }
    if (row.expired) {
      await tx
        .update(sessions)
        .set({ revokedAt: sql`now()`, revokedReason: 'expired' })
        .where(eq(sessions.id, row.id));
      return { status: 'expired' };
    }
    let idleExpiresAt = row.idleExpiresAt;
    if (row.touch) {
      const [touched] = await tx
        .update(sessions)
        .set({
          lastSeenAt: sql`now()`,
          idleExpiresAt: sql`least(now() + make_interval(secs => ${options.idleSeconds}), ${sessions.absoluteExpiresAt})`,
        })
        .where(eq(sessions.id, row.id))
        .returning({ idleExpiresAt: sessions.idleExpiresAt });
      if (touched) idleExpiresAt = touched.idleExpiresAt;
    }
    await setDbContext(tx, { userId: row.userId });
    const [user] = await tx
      .select({ email: users.email, displayName: users.displayName, provisionedAt: users.provisionedAt })
      .from(users)
      .where(eq(users.id, row.userId));
    if (!user) return { status: 'missing' };
    return {
      status: 'active',
      session: {
        sessionId: row.id,
        userId: row.userId,
        email: user.email,
        displayName: user.displayName,
        provisioned: user.provisionedAt !== null,
        activeWorkspaceId: row.activeWorkspaceId,
        createdAt: row.createdAt,
        idleExpiresAt,
        absoluteExpiresAt: row.absoluteExpiresAt,
      },
    };
  });
}

export async function revokeSession(db: Database, tokenHash: string, reason: SessionRevokeReason): Promise<boolean> {
  return withDbContext(db, { sessionTokenHash: tokenHash }, async (tx) => {
    const revoked = await tx
      .update(sessions)
      .set({ revokedAt: sql`now()`, revokedReason: reason })
      .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });
    return revoked.length === 1;
  });
}

/**
 * Replace a session with a new token after a privilege change. The new session
 * keeps the old absolute deadline, so rotation never extends a session's life.
 */
export async function rotateSession(
  tx: Transaction,
  input: { userId: string; oldTokenHash: string; newTokenHash: string; idleSeconds: number },
): Promise<boolean> {
  await setDbContext(tx, { sessionTokenHash: input.oldTokenHash });
  const [old] = await tx
    .update(sessions)
    .set({ revokedAt: sql`now()`, revokedReason: 'rotated' })
    .where(
      and(
        eq(sessions.tokenHash, input.oldTokenHash),
        eq(sessions.userId, input.userId),
        isNull(sessions.revokedAt),
        gt(sessions.absoluteExpiresAt, sql`now()`),
      ),
    )
    .returning({ activeWorkspaceId: sessions.activeWorkspaceId, absoluteExpiresAt: sessions.absoluteExpiresAt });
  await setDbContext(tx, { sessionTokenHash: null });
  if (!old) return false;
  await tx.insert(sessions).values({
    userId: input.userId,
    tokenHash: input.newTokenHash,
    activeWorkspaceId: old.activeWorkspaceId,
    idleExpiresAt: sql`least(now() + make_interval(secs => ${input.idleSeconds}), ${old.absoluteExpiresAt.toISOString()}::timestamptz)`,
    absoluteExpiresAt: old.absoluteExpiresAt,
  });
  return true;
}

export interface MembershipSummary {
  workspaceId: string;
  name: string;
  role: WorkspaceRole;
}

/** Every workspace the user belongs to, by name. */
export async function listUserWorkspaces(db: Database, userId: string): Promise<MembershipSummary[]> {
  return withDbContext(db, { userId }, (tx) =>
    tx
      .select({ workspaceId: memberships.workspaceId, name: workspaces.name, role: memberships.role })
      .from(memberships)
      .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
      .where(eq(memberships.userId, userId))
      .orderBy(asc(workspaces.name), asc(workspaces.id)),
  );
}

/** Remember the last workspace opened in this session. Refused unless the user is a member. */
export async function setActiveWorkspace(
  db: Database,
  input: { tokenHash: string; userId: string; workspaceId: string },
): Promise<boolean> {
  return withDbContext(db, { userId: input.userId, sessionTokenHash: input.tokenHash }, async (tx) => {
    const [member] = await tx
      .select({ role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.userId, input.userId), eq(memberships.workspaceId, input.workspaceId)));
    if (!member) return false;
    await tx
      .update(sessions)
      .set({ activeWorkspaceId: input.workspaceId })
      .where(and(eq(sessions.tokenHash, input.tokenHash), isNull(sessions.revokedAt)));
    return true;
  });
}

/** Test and maintenance helper: remove attempts that expired over an hour ago. */
export async function pruneLoginAttempts(db: Database): Promise<number> {
  return withDbContext(db, {}, async (tx) => {
    const removed = await tx
      .delete(loginAttempts)
      .where(lt(loginAttempts.expiresAt, sql`now() - interval '1 hour'`))
      .returning({ id: loginAttempts.id });
    return removed.length;
  });
}
