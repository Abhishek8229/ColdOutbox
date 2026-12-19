import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * S00 schema. Only the structures the engineering foundation needs:
 * - service_heartbeats: proves a worker is alive without giving it a public port.
 * - diagnostic_runs: synthetic jobs that prove enqueue-in-transaction, processing,
 *   retries, failure visibility and idempotent handling end to end.
 *
 * Both tables are operational, not customer data, so they carry no workspace
 * identity. Customer-owned tables from S01 onward must include workspace identity
 * and row security as described in ARCHITECTURE.md.
 */
export const appSchema = pgSchema('coldoutbox');

export const SERVICES = ['worker'] as const;
export type Service = (typeof SERVICES)[number];

export const serviceHeartbeats = appSchema.table(
  'service_heartbeats',
  {
    instanceId: uuid('instance_id').primaryKey(),
    service: text('service').$type<Service>().notNull(),
    version: text('version').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  },
  (table) => [
    index('service_heartbeats_service_last_seen_idx').on(table.service, table.lastSeenAt.desc()),
    check('service_heartbeats_service_check', sql`${table.service} in ('worker')`),
  ],
);

export const DIAGNOSTIC_OUTCOMES = ['succeed', 'fail'] as const;
export type DiagnosticOutcome = (typeof DIAGNOSTIC_OUTCOMES)[number];

export const DIAGNOSTIC_STATUSES = ['queued', 'completed'] as const;
export type DiagnosticStatus = (typeof DIAGNOSTIC_STATUSES)[number];

export const MAX_DIAGNOSTIC_HOLD_MS = 30_000;

export const diagnosticRuns = appSchema.table(
  'diagnostic_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestKey: text('request_key').notNull().unique('diagnostic_runs_request_key_unique'),
    outcome: text('outcome').$type<DiagnosticOutcome>().notNull(),
    holdMs: integer('hold_ms').notNull().default(0),
    status: text('status').$type<DiagnosticStatus>().notNull().default('queued'),
    effectCount: integer('effect_count').notNull().default(0),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    check('diagnostic_runs_outcome_check', sql`${table.outcome} in ('succeed', 'fail')`),
    check('diagnostic_runs_status_check', sql`${table.status} in ('queued', 'completed')`),
    check('diagnostic_runs_hold_ms_check', sql`${table.holdMs} between 0 and 30000`),
    check('diagnostic_runs_request_key_check', sql`char_length(${table.requestKey}) between 8 and 128`),
    check(
      'diagnostic_runs_completion_check',
      sql`(${table.status} = 'completed') = (${table.completedAt} is not null)`,
    ),
    index('diagnostic_runs_requested_at_idx').on(table.requestedAt.desc()),
  ],
);

// ---------------------------------------------------------------------------
// S01: accounts, sessions and private workspaces.
//
// Row security (migration 0002_s01_row_security.sql) covers every table below
// with default denial. The runtime role sees a row only when the transaction
// carries the matching context, set with set_config(..., true) by
// withDbContext() in context.ts:
// - workspace rows: coldoutbox.workspace_id
// - a user's own rows: coldoutbox.user_id
// - one session, login attempt or sign-in identity: the hash or identity it is
//   looked up by, so knowing the secret is the only way in.
//
// Secrets (session tokens, login binding cookies, nonces) are stored only as
// SHA-256 hex digests.
// ---------------------------------------------------------------------------

const sha256Hex = (column: string) => sql`${sql.raw(column)} ~ '^[0-9a-f]{64}$'`;

export const users = appSchema.table(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Canonical issuer, https://accounts.google.com. With subject, the only identity key. */
    issuer: text('issuer').notNull(),
    /** Google's stable account ID (the `sub` claim). Never the email address. */
    subject: text('subject').notNull(),
    /** Verified address from the latest sign-in. Display and invitation binding only. */
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    /** Set once the first workspace exists (private or joined), so concurrent sign-ins never create two. */
    provisionedAt: timestamp('provisioned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSignInAt: timestamp('last_sign_in_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('users_issuer_subject_unique').on(table.issuer, table.subject),
    check('users_issuer_check', sql`${table.issuer} = 'https://accounts.google.com'`),
    check('users_subject_check', sql`char_length(${table.subject}) between 1 and 255`),
    check('users_email_check', sql`char_length(${table.email}) between 3 and 254`),
    check('users_display_name_check', sql`char_length(${table.displayName}) between 1 and 100`),
  ],
);

export const SESSION_REVOKE_REASONS = ['signed_out', 'replaced', 'rotated', 'expired'] as const;
export type SessionRevokeReason = (typeof SESSION_REVOKE_REASONS)[number];

export const sessions = appSchema.table(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 of the cookie value. The cookie value itself is never stored. */
    tokenHash: text('token_hash').notNull().unique('sessions_token_hash_unique'),
    /** Last workspace the user opened. A hint only; membership is checked on every request. */
    activeWorkspaceId: uuid('active_workspace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason').$type<SessionRevokeReason>(),
  },
  (table) => [
    index('sessions_user_id_idx').on(table.userId),
    check('sessions_token_hash_check', sha256Hex('token_hash')),
    check(
      'sessions_revoked_check',
      sql`(${table.revokedAt} is null) = (${table.revokedReason} is null) and (${table.revokedReason} is null or ${table.revokedReason} in ('signed_out', 'replaced', 'rotated', 'expired'))`,
    ),
    check('sessions_expiry_check', sql`${table.idleExpiresAt} <= ${table.absoluteExpiresAt}`),
  ],
);

/**
 * One "Continue with Google" attempt. The browser holds a random binding secret
 * in a short-lived HttpOnly cookie; Google puts the nonce into the ID token.
 * A token is accepted only with the cookie of the browser that asked for its
 * nonce, once, before the attempt expires.
 */
export const loginAttempts = appSchema.table(
  'login_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bindingHash: text('binding_hash').notNull().unique('login_attempts_binding_hash_unique'),
    nonceHash: text('nonce_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    index('login_attempts_expires_at_idx').on(table.expiresAt),
    check('login_attempts_binding_hash_check', sha256Hex('binding_hash')),
    check('login_attempts_nonce_hash_check', sha256Hex('nonce_hash')),
  ],
);

export const workspaces = appSchema.table(
  'workspaces',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('workspaces_name_check', sql`char_length(${table.name}) between 1 and 80`)],
);

export const WORKSPACE_ROLES = ['owner', 'operator', 'reviewer', 'viewer'] as const;

export const memberships = appSchema.table(
  'memberships',
  {
    workspaceId: uuid('workspace_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text('role').$type<(typeof WORKSPACE_ROLES)[number]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'memberships_pkey', columns: [table.workspaceId, table.userId] }),
    foreignKey({ name: 'memberships_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ name: 'memberships_user_fk', columns: [table.userId], foreignColumns: [users.id] }),
    index('memberships_user_id_idx').on(table.userId),
    check('memberships_role_check', sql`${table.role} in ('owner', 'operator', 'reviewer', 'viewer')`),
  ],
);

// ---------------------------------------------------------------------------
// S01: invitations and activity history. Row security in
// 0004_s01_team_row_security.sql.
// ---------------------------------------------------------------------------

export const INVITATION_ROLES = ['operator', 'reviewer', 'viewer'] as const;

/**
 * A private invitation link. The link carries a random secret; only its SHA-256
 * is stored. Bound to one normalised email address and one role. Used once.
 * Names are snapshots so the invited person can see who invited them without
 * reading the workspace's member list.
 */
export const invitations = appSchema.table(
  'invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    email: text('email').notNull(),
    role: text('role').$type<(typeof INVITATION_ROLES)[number]>().notNull(),
    tokenHash: text('token_hash').notNull().unique('invitations_token_hash_unique'),
    workspaceName: text('workspace_name').notNull(),
    inviterName: text('inviter_name').notNull(),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by'),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    acceptedBy: uuid('accepted_by'),
    declinedAt: timestamp('declined_at', { withTimezone: true }),
  },
  (table) => [
    unique('invitations_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({ name: 'invitations_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ name: 'invitations_created_by_fk', columns: [table.createdBy], foreignColumns: [users.id] }),
    foreignKey({ name: 'invitations_accepted_by_fk', columns: [table.acceptedBy], foreignColumns: [users.id] }),
    index('invitations_workspace_created_idx').on(table.workspaceId, table.createdAt.desc()),
    check('invitations_role_check', sql`${table.role} in ('operator', 'reviewer', 'viewer')`),
    check('invitations_token_hash_check', sha256Hex('token_hash')),
    check(
      'invitations_email_check',
      sql`char_length(${table.email}) between 3 and 254 and ${table.email} = lower(${table.email})`,
    ),
    check(
      'invitations_single_outcome_check',
      sql`num_nonnulls(${table.revokedAt}, ${table.acceptedAt}, ${table.declinedAt}) <= 1`,
    ),
    check('invitations_accepted_check', sql`(${table.acceptedAt} is null) = (${table.acceptedBy} is null)`),
  ],
);

export const activityEvents = appSchema.table(
  'activity_events',
  {
    /** Ordering and cursor. Gaps are normal. */
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    id: uuid('id').notNull().defaultRandom().unique('activity_events_id_unique'),
    workspaceId: uuid('workspace_id').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    /** Null for automated decisions. */
    actorUserId: uuid('actor_user_id'),
    actorName: text('actor_name').notNull(),
    action: text('action').notNull(),
    reason: text('reason').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    subjectLabel: text('subject_label').notNull(),
    /** Small structured facts such as roles. Never addresses, links, tokens or content. */
    details: jsonb('details').$type<Record<string, string>>().notNull().default({}),
    correlationId: text('correlation_id').notNull(),
  },
  (table) => [
    foreignKey({ name: 'activity_events_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    index('activity_events_workspace_seq_idx').on(table.workspaceId, table.seq.desc()),
    check('activity_events_subject_type_check', sql`${table.subjectType} in ('workspace', 'invitation', 'member')`),
    check(
      'activity_events_text_check',
      sql`char_length(${table.reason}) <= 300 and char_length(${table.subjectLabel}) <= 200 and char_length(${table.actorName}) <= 100`,
    ),
    check('activity_events_correlation_check', sql`char_length(${table.correlationId}) between 1 and 64`),
  ],
);
