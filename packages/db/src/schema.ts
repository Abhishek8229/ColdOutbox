import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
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
    // One lead's changes in its panel, newest first, without walking the workspace's whole history.
    index('activity_events_subject_seq_idx').on(table.workspaceId, table.subjectId, table.seq.desc()),
    // Lets lead_activity refer to an event of the same workspace only (composite key).
    unique('activity_events_workspace_id_unique').on(table.workspaceId, table.id),
    check(
      'activity_events_subject_type_check',
      sql`${table.subjectType} in ('workspace', 'invitation', 'member', 'import', 'lead', 'leads', 'tag', 'source', 'list', 'stage', 'view', 'mailbox', 'conversation', 'hold', 'company', 'domain', 'integration', 'campaign')`,
    ),
    check(
      'activity_events_text_check',
      sql`char_length(${table.reason}) <= 300 and char_length(${table.subjectLabel}) <= 200 and char_length(${table.actorName}) <= 100`,
    ),
    check('activity_events_correlation_check', sql`char_length(${table.correlationId}) between 1 and 64`),
  ],
);

// ---------------------------------------------------------------------------
// S02: imports, leads, sources, tags and the do-not-contact list.
// Row security in 0007_s02_leads_row_security.sql. Every table carries
// workspace identity, and references between them are composite
// (workspace_id, id), so a row can never point into another workspace.
// ---------------------------------------------------------------------------

export const IMPORT_STATUSES = ['uploaded', 'queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(', ')})`);

/** Named places leads come from (GetLeads, Instantly, a referral). Separate from tags and categories. */
export const sources = appSchema.table(
  'sources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by'),
  },
  (table) => [
    unique('sources_workspace_id_unique').on(table.workspaceId, table.id),
    unique('sources_workspace_name_unique').on(table.workspaceId, table.nameKey),
    foreignKey({ name: 'sources_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check('sources_name_check', sql`char_length(${table.name}) between 1 and 80`),
  ],
);

/**
 * One uploaded file and its journey: uploaded (staged rows, mapping under
 * review), queued, running, then completed, failed or cancelled. The raw file
 * is never stored; its parsed rows live in import_rows until purged.
 */
export const imports = appSchema.table(
  'imports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    fileName: text('file_name').notNull(),
    fileKind: text('file_kind').$type<'csv' | 'xlsx'>().notNull(),
    fileBytes: integer('file_bytes').notNull(),
    fileSha256: text('file_sha256').notNull(),
    encoding: text('encoding'),
    delimiter: text('delimiter'),
    sheetName: text('sheet_name'),
    sheetNames: jsonb('sheet_names').$type<string[]>().notNull().default([]),
    notes: jsonb('notes').$type<string[]>().notNull().default([]),
    headers: jsonb('headers').$type<string[]>().notNull(),
    rowCount: integer('row_count').notNull(),
    blankRows: integer('blank_rows').notNull().default(0),
    status: text('status').$type<ImportStatus>().notNull().default('uploaded'),
    mapping: jsonb('mapping').$type<{ target: string; customLabel?: string }[]>().notNull(),
    mappingVersion: integer('mapping_version').notNull().default(1),
    retainUnmapped: boolean('retain_unmapped').notNull().default(false),
    options: jsonb('options').$type<Record<string, unknown>>(),
    summary: jsonb('summary').$type<Record<string, unknown>>(),
    processedRows: integer('processed_rows').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    failureMessage: text('failure_message'),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    confirmedBy: uuid('confirmed_by'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    progressAt: timestamp('progress_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    rowsPurgedAt: timestamp('rows_purged_at', { withTimezone: true }),
  },
  (table) => [
    unique('imports_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({ name: 'imports_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ name: 'imports_created_by_fk', columns: [table.createdBy], foreignColumns: [users.id] }),
    index('imports_workspace_created_idx').on(table.workspaceId, table.createdAt.desc()),
    index('imports_workspace_sha_idx').on(table.workspaceId, table.fileSha256),
    check('imports_status_check', inList('status', IMPORT_STATUSES)),
    check('imports_file_kind_check', sql`${table.fileKind} in ('csv', 'xlsx')`),
    check('imports_sha_check', sha256Hex('file_sha256')),
    check(
      'imports_counts_check',
      sql`${table.rowCount} >= 0 and ${table.processedRows} between 0 and ${table.rowCount}`,
    ),
    check('imports_file_name_check', sql`char_length(${table.fileName}) between 1 and 200`),
  ],
);

/** Parsed rows of one import, kept for review, the problem report and recovery. Purged after completion. */
export const importRows = appSchema.table(
  'import_rows',
  {
    workspaceId: uuid('workspace_id').notNull(),
    importId: uuid('import_id').notNull(),
    rowNumber: integer('row_number').notNull(),
    line: integer('line').notNull(),
    values: jsonb('values').$type<string[]>().notNull(),
    unreadable: boolean('unreadable').notNull().default(false),
    outcome: text('outcome'),
    flags: jsonb('flags').$type<string[]>(),
    problem: text('problem'),
    /** The lead this row created or added to. Informational; leads are archived, never deleted, in S02. */
    leadId: uuid('lead_id'),
  },
  (table) => [
    primaryKey({ name: 'import_rows_pkey', columns: [table.importId, table.rowNumber] }),
    foreignKey({
      name: 'import_rows_import_fk',
      columns: [table.workspaceId, table.importId],
      foreignColumns: [imports.workspaceId, imports.id],
    }).onDelete('cascade'),
  ],
);

export const COMPANY_MATCHES = ['match', 'mismatch', 'personal', 'unknown'] as const;
export const PRIOR_STATES = [
  'none',
  'unclear',
  'contacted',
  'replied',
  'interested',
  'bounced',
  'not_interested',
] as const;

/**
 * A person the workspace may consider contacting. The address is the
 * identity: unique per workspace by its comparison key, set once.
 * Quality columns are ColdOutbox's own offline checks, recomputed whenever
 * their inputs change. prior_* summarise outreach history from earlier tools,
 * in three separate steps; they never schedule anything.
 */
export const leads = appSchema.table(
  'leads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    email: text('email').notNull(),
    emailKey: text('email_key').notNull(),
    /** SHA-256 of workspace ID and comparison key. Matches the do-not-contact list without storing addresses there. */
    emailHash: text('email_hash').notNull(),
    emailDomain: text('email_domain').notNull(),
    firstName: text('first_name'),
    lastName: text('last_name'),
    fullName: text('full_name'),
    title: text('title'),
    company: text('company'),
    companyDomain: text('company_domain'),
    website: text('website'),
    linkedinUrl: text('linkedin_url'),
    linkedinKey: text('linkedin_key'),
    phone: text('phone'),
    location: text('location'),
    city: text('city'),
    region: text('region'),
    country: text('country'),
    industry: text('industry'),
    companySize: text('company_size'),
    category: text('category'),
    notes: text('notes'),
    priority: smallint('priority').notNull().default(0),
    /** The person's own pipeline stage (lead_stages). Null until someone sets one. */
    stageId: uuid('stage_id'),
    customFields: jsonb('custom_fields').$type<Record<string, string>>().notNull().default({}),
    formatCheckedAt: timestamp('format_checked_at', { withTimezone: true }).notNull().defaultNow(),
    isShared: boolean('is_shared').notNull().default(false),
    isDisposable: boolean('is_disposable').notNull().default(false),
    disposableList: text('disposable_list'),
    companyMatch: text('company_match').$type<(typeof COMPANY_MATCHES)[number]>().notNull().default('unknown'),
    companyKey: text('company_key'),
    priorState: text('prior_state').$type<(typeof PRIOR_STATES)[number]>().notNull().default('none'),
    priorEmailsSent: smallint('prior_emails_sent'),
    priorInitialOn: date('prior_initial_on', { mode: 'string' }),
    priorFollowUp1On: date('prior_follow_up_1_on', { mode: 'string' }),
    priorFollowUp2On: date('prior_follow_up_2_on', { mode: 'string' }),
    priorLastContactOn: date('prior_last_contact_on', { mode: 'string' }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    archivedBy: uuid('archived_by'),
    /**
     * In the Recycle Bin. A deleted lead is always archived as well, so every rule that keeps archived
     * leads out of lists, counts, campaigns and sending keeps deleted ones out too; archived_at alone
     * (deleted_at null) is the separate Archive. Restoring clears deleted_at, and archived_at too
     * unless the lead was archived before it was deleted.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedBy: uuid('deleted_by'),
    archivedBeforeDelete: boolean('archived_before_delete').notNull().default(false),
    createdVia: text('created_via').$type<'import' | 'manual'>().notNull(),
    firstImportId: uuid('first_import_id'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    version: integer('version').notNull().default(1),
    searchText: text('search_text').generatedAlwaysAs(
      sql`lower(coalesce(email, '') || ' ' || coalesce(full_name, '') || ' ' || coalesce(company, '') || ' ' || coalesce(title, '') || ' ' || coalesce(company_domain, '') || ' ' || coalesce(city, '') || ' ' || coalesce(region, '') || ' ' || coalesce(country, '') || ' ' || coalesce(location, '') || ' ' || coalesce(category, '') || ' ' || coalesce(industry, ''))`,
    ),
  },
  (table) => [
    unique('leads_workspace_id_unique').on(table.workspaceId, table.id),
    unique('leads_workspace_email_key_unique').on(table.workspaceId, table.emailKey),
    foreignKey({ name: 'leads_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    index('leads_workspace_created_idx').on(table.workspaceId, table.createdAt.desc(), table.id),
    index('leads_workspace_domain_idx').on(table.workspaceId, table.emailDomain),
    index('leads_workspace_company_key_idx').on(table.workspaceId, table.companyKey),
    index('leads_workspace_linkedin_idx').on(table.workspaceId, table.linkedinKey),
    index('leads_workspace_hash_idx').on(table.workspaceId, table.emailHash),
    index('leads_workspace_stage_idx').on(table.workspaceId, table.stageId),
    index('leads_workspace_deleted_idx')
      .on(table.workspaceId, table.deletedAt.desc())
      .where(sql`deleted_at is not null`),
    check('leads_priority_check', sql`${table.priority} between 0 and 3`),
    check('leads_deleted_check', sql`${table.deletedAt} is null or ${table.archivedAt} is not null`),
    check('leads_email_hash_check', sha256Hex('email_hash')),
    check(
      'leads_email_check',
      sql`char_length(${table.email}) between 3 and 320 and position('@' in ${table.email}) > 1`,
    ),
    check('leads_company_match_check', inList('company_match', COMPANY_MATCHES)),
    check('leads_prior_state_check', inList('prior_state', PRIOR_STATES)),
    check('leads_created_via_check', sql`${table.createdVia} in ('import', 'manual')`),
    check('leads_notes_check', sql`${table.notes} is null or char_length(${table.notes}) <= 10000`),
    check('leads_custom_fields_check', sql`jsonb_typeof(${table.customFields}) = 'object'`),
    check(
      'leads_prior_emails_check',
      sql`${table.priorEmailsSent} is null or ${table.priorEmailsSent} between 0 and 3`,
    ),
    // Follow-up 2 never precedes Follow-up 1, and neither precedes the initial email.
    check(
      'leads_prior_order_check',
      sql`(${table.priorFollowUp1On} is null or ${table.priorInitialOn} is null or ${table.priorFollowUp1On} >= ${table.priorInitialOn})
      and (${table.priorFollowUp2On} is null or ${table.priorFollowUp1On} is null or ${table.priorFollowUp2On} >= ${table.priorFollowUp1On})
      and (${table.priorFollowUp2On} is null or ${table.priorInitialOn} is null or ${table.priorFollowUp2On} >= ${table.priorInitialOn})
      and (${table.priorFollowUp2On} is null or ${table.priorEmailsSent} is null or ${table.priorEmailsSent} = 3)
      and (${table.priorFollowUp1On} is null or ${table.priorEmailsSent} is null or ${table.priorEmailsSent} >= 2)`,
    ),
  ],
);

export const SUPPLIER_CLASSES = ['valid', 'risky', 'invalid', 'pending', 'unknown', 'none'] as const;

/**
 * Where a lead came from, one row per source row (1.23, 1.35): the file and
 * row, the named source, the address exactly as the file had it, the
 * supplier's own verification claim and the original history columns.
 * Evidence is append-only.
 */
export const leadSourceRows = appSchema.table(
  'lead_source_rows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    sourceId: uuid('source_id'),
    importId: uuid('import_id'),
    rowNumber: integer('row_number'),
    originalEmail: text('original_email').notNull(),
    sourceRecordId: text('source_record_id'),
    supplierLabel: text('supplier_label'),
    supplierClass: text('supplier_class').$type<(typeof SUPPLIER_CLASSES)[number]>().notNull().default('none'),
    supplierCheckedOn: date('supplier_checked_on', { mode: 'string' }),
    originalCreatedAt: text('original_created_at'),
    originalUpdatedAt: text('original_updated_at'),
    history: jsonb('history').$type<Record<string, string>>().notNull().default({}),
    retained: jsonb('retained').$type<Record<string, string>>().notNull().default({}),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    addedBy: uuid('added_by'),
  },
  (table) => [
    foreignKey({
      name: 'lead_source_rows_lead_fk',
      columns: [table.workspaceId, table.leadId],
      foreignColumns: [leads.workspaceId, leads.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'lead_source_rows_source_fk',
      columns: [table.workspaceId, table.sourceId],
      foreignColumns: [sources.workspaceId, sources.id],
    }),
    foreignKey({
      name: 'lead_source_rows_import_fk',
      columns: [table.workspaceId, table.importId],
      foreignColumns: [imports.workspaceId, imports.id],
    }),
    index('lead_source_rows_lead_idx').on(table.workspaceId, table.leadId),
    index('lead_source_rows_import_idx').on(table.workspaceId, table.importId),
    index('lead_source_rows_source_idx').on(table.workspaceId, table.sourceId),
    index('lead_source_rows_supplier_idx').on(table.workspaceId, table.supplierClass),
    check('lead_source_rows_supplier_class_check', inList('supplier_class', SUPPLIER_CLASSES)),
  ],
);

export const tags = appSchema.table(
  'tags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('tags_workspace_id_unique').on(table.workspaceId, table.id),
    unique('tags_workspace_name_unique').on(table.workspaceId, table.nameKey),
    foreignKey({ name: 'tags_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check('tags_name_check', sql`char_length(${table.name}) between 1 and 50`),
  ],
);

export const leadTags = appSchema.table(
  'lead_tags',
  {
    workspaceId: uuid('workspace_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    tagId: uuid('tag_id').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'lead_tags_pkey', columns: [table.leadId, table.tagId] }),
    foreignKey({
      name: 'lead_tags_lead_fk',
      columns: [table.workspaceId, table.leadId],
      foreignColumns: [leads.workspaceId, leads.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'lead_tags_tag_fk',
      columns: [table.workspaceId, table.tagId],
      foreignColumns: [tags.workspaceId, tags.id],
    }).onDelete('cascade'),
    index('lead_tags_tag_idx').on(table.workspaceId, table.tagId),
  ],
);

export const SUPPRESSION_REASONS = ['manual', 'imported_refusal', 'recipient_request', 'delivery_failure'] as const;
/** Reasons a person may withdraw (owners, with a reason). A recipient's own request and an imported refusal never. */
export const WITHDRAWABLE_SUPPRESSIONS = ['manual', 'delivery_failure'] as const;

/**
 * The workspace's do-not-contact list. Kept apart from leads, by a one-way
 * hash of the address, so it survives archiving, re-imports and later
 * deletion. Entries are never deleted; a mistaken manual entry is withdrawn
 * with a reason. Imported refusals cannot be withdrawn in S02.
 */
export const suppressions = appSchema.table(
  'suppressions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    emailHash: text('email_hash').notNull(),
    reason: text('reason').$type<(typeof SUPPRESSION_REASONS)[number]>().notNull(),
    note: text('note'),
    importId: uuid('import_id'),
    /** S04: the delivery report that caused a delivery_failure entry. */
    eventId: uuid('event_id'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawnBy: uuid('withdrawn_by'),
    withdrawnNote: text('withdrawn_note'),
  },
  (table) => [
    foreignKey({ name: 'suppressions_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    uniqueIndex('suppressions_active_unique')
      .on(table.workspaceId, table.emailHash)
      .where(sql`withdrawn_at is null`),
    check('suppressions_hash_check', sha256Hex('email_hash')),
    check('suppressions_reason_check', inList('reason', SUPPRESSION_REASONS)),
    check('suppressions_note_check', sql`${table.note} is null or char_length(${table.note}) <= 300`),
    check(
      'suppressions_withdrawn_check',
      // No person is named only when a recipient's own request replaced a weaker entry.
      sql`(${table.withdrawnBy} is null or ${table.withdrawnAt} is not null) and (${table.withdrawnAt} is null or ${table.reason} in ('manual', 'delivery_failure'))`,
    ),
  ],
);

export const DOMAIN_STATES = ['exists', 'not_found', 'unknown', 'reserved'] as const;
export const MAIL_ROUTES = ['mx', 'implicit', 'null_mx', 'none', 'unknown'] as const;

/**
 * Domain checks per workspace (1.19, 1.20): whether each email domain exists
 * and how it says it receives mail, with the time of the check and when to
 * check again. Kept per workspace, so one customer's list never reveals
 * anything to another. Never a statement about one mailbox.
 */
export const domainChecks = appSchema.table(
  'domain_checks',
  {
    workspaceId: uuid('workspace_id').notNull(),
    domain: text('domain').notNull(),
    domainState: text('domain_state').$type<(typeof DOMAIN_STATES)[number]>().notNull(),
    mailRoute: text('mail_route').$type<(typeof MAIL_ROUTES)[number]>().notNull(),
    mxHosts: jsonb('mx_hosts').$type<string[]>().notNull().default([]),
    failure: text('failure'),
    method: text('method').$type<'dns' | 'fixture' | 'none'>().notNull(),
    attempts: integer('attempts').notNull().default(1),
    checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ name: 'domain_checks_pkey', columns: [table.workspaceId, table.domain] }),
    foreignKey({ name: 'domain_checks_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    index('domain_checks_expiry_idx').on(table.workspaceId, table.expiresAt),
    check('domain_checks_state_check', inList('domain_state', DOMAIN_STATES)),
    check('domain_checks_route_check', inList('mail_route', MAIL_ROUTES)),
    check('domain_checks_method_check', sql`${table.method} in ('dns', 'fixture', 'none')`),
    check('domain_checks_domain_check', sql`char_length(${table.domain}) between 3 and 253`),
  ],
);

export const STAGE_KINDS = ['open', 'positive', 'closed'] as const;

/**
 * Custom statuses (1.34): the person's own pipeline, such as Referred or
 * Interview. A stage is a label only. It never overrides a safety state: a
 * lead on the do-not-contact list stays blocked whatever its stage.
 */
export const leadStages = appSchema.table(
  'lead_stages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    kind: text('kind').$type<(typeof STAGE_KINDS)[number]>().notNull().default('open'),
    position: integer('position').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('lead_stages_workspace_id_unique').on(table.workspaceId, table.id),
    unique('lead_stages_workspace_name_unique').on(table.workspaceId, table.nameKey),
    foreignKey({ name: 'lead_stages_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check('lead_stages_name_check', sql`char_length(${table.name}) between 1 and 40`),
    check('lead_stages_kind_check', inList('kind', STAGE_KINDS)),
  ],
);

/** Saved lists (1.29). A lead can be on many lists; counts of people stay unique. */
export const leadLists = appSchema.table(
  'lead_lists',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    description: text('description'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('lead_lists_workspace_id_unique').on(table.workspaceId, table.id),
    unique('lead_lists_workspace_name_unique').on(table.workspaceId, table.nameKey),
    foreignKey({ name: 'lead_lists_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check('lead_lists_name_check', sql`char_length(${table.name}) between 1 and 80`),
    check(
      'lead_lists_description_check',
      sql`${table.description} is null or char_length(${table.description}) <= 300`,
    ),
  ],
);

export const leadListMembers = appSchema.table(
  'list_members',
  {
    workspaceId: uuid('workspace_id').notNull(),
    listId: uuid('list_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    addedBy: uuid('added_by'),
  },
  (table) => [
    primaryKey({ name: 'list_members_pkey', columns: [table.listId, table.leadId] }),
    foreignKey({
      name: 'list_members_list_fk',
      columns: [table.workspaceId, table.listId],
      foreignColumns: [leadLists.workspaceId, leadLists.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'list_members_lead_fk',
      columns: [table.workspaceId, table.leadId],
      foreignColumns: [leads.workspaceId, leads.id],
    }).onDelete('cascade'),
    index('list_members_lead_idx').on(table.workspaceId, table.leadId),
  ],
);

/** Named filters shared by the workspace (the Leads screen's saved views). */
export const savedViews = appSchema.table(
  'saved_views',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    query: jsonb('query').$type<Record<string, unknown>>().notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('saved_views_workspace_name_unique').on(table.workspaceId, table.nameKey),
    foreignKey({ name: 'saved_views_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check('saved_views_name_check', sql`char_length(${table.name}) between 1 and 60`),
    check('saved_views_query_check', sql`jsonb_typeof(${table.query}) = 'object'`),
  ],
);

/**
 * One workspace activity event that changed many leads (a bulk change, a stage
 * removal), linked to each lead it actually changed, so every lead's own history
 * shows it. The event's text is stored once; these rows hold only IDs. Append-only
 * like the activity history itself (S02 cleanup).
 */
export const leadActivity = appSchema.table(
  'lead_activity',
  {
    workspaceId: uuid('workspace_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    eventId: uuid('event_id').notNull(),
  },
  (table) => [
    primaryKey({ name: 'lead_activity_pkey', columns: [table.workspaceId, table.leadId, table.eventId] }),
    foreignKey({
      name: 'lead_activity_lead_fk',
      columns: [table.workspaceId, table.leadId],
      foreignColumns: [leads.workspaceId, leads.id],
    }),
    foreignKey({
      name: 'lead_activity_event_fk',
      columns: [table.workspaceId, table.eventId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
  ],
);

// ---------------------------------------------------------------------------
// S03: mailboxes, sync state and the read-only inbox. Row security in
// 0017_s03_mailboxes_row_security.sql. Every table carries workspace identity
// and refers to its mailbox by (workspace_id, id), so nothing can point into
// another workspace. Everything a mailbox owns is removed with it (cascade);
// leads and the activity history are not.
//
// Secrets are never stored in clear: authorizations and message bodies are
// sealed with AES-256-GCM under keys held outside the database
// (packages/runtime/src/sealed.ts), and the OAuth state is stored as SHA-256.
// ---------------------------------------------------------------------------

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const MAILBOX_PROVIDER_VALUES = ['google', 'microsoft'] as const;
export const MAILBOX_STATUS_VALUES = ['connected', 'reconnect_required', 'disconnected'] as const;
export const MAILBOX_REASON_VALUES = [
  'revoked',
  'permission_missing',
  'admin_policy',
  'disconnected_by_user',
  'credentials_unreadable',
] as const;

/**
 * One connected mailbox. A provider account is connected in at most one
 * workspace at a time (unique provider identity), and appears once there even
 * when it has aliases: aliases are listed with it and never become mailboxes
 * of their own (1.01).
 */
export const mailboxes = appSchema.table(
  'mailboxes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    provider: text('provider').$type<(typeof MAILBOX_PROVIDER_VALUES)[number]>().notNull(),
    /** Google: the mailbox's primary address. Microsoft: the account's home ID (object ID and tenant). */
    providerAccountId: text('provider_account_id').notNull(),
    /** Primary address, lowercased. */
    email: text('email').notNull(),
    displayName: text('display_name'),
    /** Domain part of the address; mailboxes are grouped by it (1.02). */
    domain: text('domain').notNull(),
    status: text('status').$type<(typeof MAILBOX_STATUS_VALUES)[number]>().notNull().default('connected'),
    statusReason: text('status_reason').$type<(typeof MAILBOX_REASON_VALUES)[number]>(),
    grantedScopes: text('granted_scopes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** True when connected through the local provider double. Shown on screen. */
    simulated: boolean('simulated').notNull().default(false),
    connectedBy: uuid('connected_by').notNull(),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('mailboxes_workspace_id_unique').on(table.workspaceId, table.id),
    // Global on purpose: one workspace per provider account. The conflicting row stays invisible.
    // A mailbox disconnected in one workspace no longer blocks connecting it in another.
    uniqueIndex('mailboxes_provider_account_active_unique')
      .on(table.provider, table.providerAccountId)
      .where(sql`status <> 'disconnected'`),
    foreignKey({ name: 'mailboxes_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({ name: 'mailboxes_connected_by_fk', columns: [table.connectedBy], foreignColumns: [users.id] }),
    index('mailboxes_workspace_domain_idx').on(table.workspaceId, table.domain, table.email),
    check('mailboxes_provider_check', inList('provider', MAILBOX_PROVIDER_VALUES)),
    check('mailboxes_status_check', inList('status', MAILBOX_STATUS_VALUES)),
    check(
      'mailboxes_reason_check',
      sql`(${table.status} = 'connected') = (${table.statusReason} is null) and (${table.statusReason} is null or ${sql.raw(`status_reason in (${MAILBOX_REASON_VALUES.map((v) => `'${v}'`).join(', ')})`)})`,
    ),
    check(
      'mailboxes_email_check',
      sql`char_length(${table.email}) between 3 and 254 and ${table.email} = lower(${table.email})`,
    ),
    check('mailboxes_account_check', sql`char_length(${table.providerAccountId}) between 1 and 300`),
    check(
      'mailboxes_display_name_check',
      sql`${table.displayName} is null or char_length(${table.displayName}) <= 120`,
    ),
  ],
);

/** Other addresses of a mailbox reported by the provider (Gmail send-as, Microsoft proxy addresses). */
export const mailboxAliases = appSchema.table(
  'mailbox_aliases',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    address: text('address').notNull(),
  },
  (table) => [
    primaryKey({ name: 'mailbox_aliases_pkey', columns: [table.mailboxId, table.address] }),
    foreignKey({
      name: 'mailbox_aliases_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    index('mailbox_aliases_workspace_address_idx').on(table.workspaceId, table.address),
    check(
      'mailbox_aliases_address_check',
      sql`char_length(${table.address}) between 3 and 254 and ${table.address} = lower(${table.address})`,
    ),
  ],
);

/** The sealed authorization for one mailbox. Deleted on disconnect, revocation and removal. */
export const mailboxCredentials = appSchema.table(
  'mailbox_credentials',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').primaryKey(),
    keyId: text('key_id').notNull(),
    sealed: bytea('sealed').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'mailbox_credentials_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    check('mailbox_credentials_size_check', sql`octet_length(${table.sealed}) <= 65536`),
  ],
);

export const SYNC_PHASE_VALUES = ['initial', 'incremental', 'rebuilding'] as const;
export const SYNC_COVERAGE_VALUES = ['none', 'partial', 'complete'] as const;

/**
 * Where sync stands for one mailbox. The cursor (Gmail history position and
 * baseline page, or nothing for Microsoft, whose positions live per folder)
 * advances only in the transaction that saves the messages it covers. A lease
 * lets one worker sync a mailbox at a time.
 */
export const mailboxSyncState = appSchema.table(
  'mailbox_sync_state',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').primaryKey(),
    phase: text('phase').$type<(typeof SYNC_PHASE_VALUES)[number]>().notNull().default('initial'),
    coverage: text('coverage').$type<(typeof SYNC_COVERAGE_VALUES)[number]>().notNull().default('none'),
    cursor: jsonb('cursor').$type<Record<string, unknown>>().notNull().default({}),
    leaseId: uuid('lease_id'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    historyRebuilds: integer('history_rebuilds').notNull().default(0),
    lastRebuildAt: timestamp('last_rebuild_at', { withTimezone: true }),
    messagesExamined: bigint('messages_examined', { mode: 'number' }).notNull().default(0),
    messagesKept: bigint('messages_kept', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'mailbox_sync_state_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    check('mailbox_sync_state_phase_check', inList('phase', SYNC_PHASE_VALUES)),
    check('mailbox_sync_state_coverage_check', inList('coverage', SYNC_COVERAGE_VALUES)),
    check('mailbox_sync_state_lease_check', sql`(${table.leaseId} is null) = (${table.leaseExpiresAt} is null)`),
    check('mailbox_sync_state_cursor_check', sql`jsonb_typeof(${table.cursor}) = 'object'`),
  ],
);

/**
 * When each connected mailbox is next due for sync. IDs and times only, no
 * mail data. The worker's scheduler reads it across workspaces (row security
 * allows that only with the scheduler context) and then works on each mailbox
 * inside its own workspace's context.
 */
export const mailboxSyncSchedule = appSchema.table(
  'mailbox_sync_schedule',
  {
    mailboxId: uuid('mailbox_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    /** Null while the mailbox is not connected; the row stays so maintenance can find the workspace. */
    nextSyncAt: timestamp('next_sync_at', { withTimezone: true }).defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'mailbox_sync_schedule_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    index('mailbox_sync_schedule_due_idx').on(table.nextSyncAt),
  ],
);

/** Microsoft Graph keeps change positions per folder; one row per tracked folder. */
export const mailboxFolders = appSchema.table(
  'mailbox_folders',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    folderId: text('folder_id').notNull(),
    name: text('name').notNull(),
    /** inbox, sentitems, junkemail, archive, deleteditems, or null for a person's own folder. */
    wellKnown: text('well_known'),
    /** Next page of the round in progress. */
    nextLink: text('next_link'),
    /** Position after the last completed round. */
    deltaLink: text('delta_link'),
    resets: integer('resets').notNull().default(0),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ name: 'mailbox_folders_pkey', columns: [table.mailboxId, table.folderId] }),
    foreignKey({
      name: 'mailbox_folders_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    check(
      'mailbox_folders_text_check',
      sql`char_length(${table.folderId}) <= 300 and char_length(${table.name}) <= 200`,
    ),
    check(
      'mailbox_folders_link_check',
      sql`coalesce(char_length(${table.nextLink}), 0) <= 4000 and coalesce(char_length(${table.deltaLink}), 0) <= 4000`,
    ),
  ],
);

/**
 * Who may read a mailbox's conversations, besides holding inbox.read. The
 * person who connected the mailbox gets access at connection and decides who
 * else may read it. Removed with the membership (composite foreign key).
 */
export const mailboxAccess = appSchema.table(
  'mailbox_access',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    userId: uuid('user_id').notNull(),
    grantedBy: uuid('granted_by'),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'mailbox_access_pkey', columns: [table.mailboxId, table.userId] }),
    foreignKey({
      name: 'mailbox_access_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mailbox_access_member_fk',
      columns: [table.workspaceId, table.userId],
      foreignColumns: [memberships.workspaceId, memberships.userId],
    }).onDelete('cascade'),
    index('mailbox_access_user_idx').on(table.workspaceId, table.userId),
  ],
);

/**
 * One mailbox consent attempt. The browser holds a random binding secret in a
 * short-lived HttpOnly cookie; the provider returns the state. A callback is
 * accepted once, before expiry, only with both. The PKCE verifier is sealed.
 */
export const mailboxConnectAttempts = appSchema.table(
  'mailbox_connect_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    userId: uuid('user_id').notNull(),
    provider: text('provider').$type<(typeof MAILBOX_PROVIDER_VALUES)[number]>().notNull(),
    stateHash: text('state_hash').notNull().unique('mailbox_connect_attempts_state_unique'),
    bindingHash: text('binding_hash').notNull(),
    verifierSealed: bytea('verifier_sealed').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    reconnectMailboxId: uuid('reconnect_mailbox_id'),
    /** The consent asked to send too, so the code is redeemed for that permission. */
    sending: boolean('sending').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'mailbox_connect_attempts_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    foreignKey({ name: 'mailbox_connect_attempts_user_fk', columns: [table.userId], foreignColumns: [users.id] }),
    index('mailbox_connect_attempts_expiry_idx').on(table.workspaceId, table.expiresAt),
    check('mailbox_connect_attempts_provider_check', inList('provider', MAILBOX_PROVIDER_VALUES)),
    check('mailbox_connect_attempts_state_check', sha256Hex('state_hash')),
    check('mailbox_connect_attempts_binding_check', sha256Hex('binding_hash')),
    check('mailbox_connect_attempts_redirect_check', sql`char_length(${table.redirectUri}) <= 500`),
  ],
);

/** A work conversation: one provider thread in one mailbox that involves a lead (1.51). */
export const mailConversations = appSchema.table(
  'mail_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    providerThreadId: text('provider_thread_id').notNull(),
    subject: text('subject').notNull(),
    subjectKey: text('subject_key').notNull(),
    /** Everyone in the conversation except the mailbox itself, as comparison keys. */
    participants: text('participants')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    messageCount: integer('message_count').notNull().default(0),
    unreadCount: integer('unread_count').notNull().default(0),
    firstMessageAt: timestamp('first_message_at', { withTimezone: true }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** A reply thread of a delivery test: shown only in the Warm-up Inbox and left out of outreach figures. */
    warmup: boolean('warmup').notNull().default(false),
  },
  (table) => [
    unique('mail_conversations_workspace_id_unique').on(table.workspaceId, table.id),
    unique('mail_conversations_thread_unique').on(table.mailboxId, table.providerThreadId),
    foreignKey({
      name: 'mail_conversations_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    index('mail_conversations_recent_idx').on(table.workspaceId, table.lastMessageAt.desc(), table.id),
    index('mail_conversations_subject_idx').on(table.mailboxId, table.subjectKey),
    check(
      'mail_conversations_text_check',
      sql`char_length(${table.subject}) <= 300 and char_length(${table.providerThreadId}) <= 300`,
    ),
  ],
);

export const MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export const MESSAGE_FOLDERS = ['inbox', 'sent', 'archive', 'spam', 'trash', 'other'] as const;
export const BODY_STATES = ['stored', 'pending', 'not_kept'] as const;
export const AUTO_KIND_VALUES = ['delivery_report', 'out_of_office', 'auto_reply'] as const;

/**
 * One kept message. Unique by mailbox and provider message ID, so a repeated
 * or late event updates the same row. provider_version (Gmail history ID,
 * Graph last-modified time) only moves forward: an older event never
 * overwrites a newer one. A message held for review has no conversation and
 * no body until a person links it.
 */
export const mailMessages = appSchema.table(
  'mail_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    conversationId: uuid('conversation_id'),
    providerMessageId: text('provider_message_id').notNull(),
    providerThreadId: text('provider_thread_id').notNull(),
    providerVersion: bigint('provider_version', { mode: 'number' }).notNull(),
    internetMessageId: text('internet_message_id'),
    inReplyTo: text('in_reply_to'),
    referenceIds: text('reference_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    direction: text('direction').$type<(typeof MESSAGE_DIRECTIONS)[number]>().notNull(),
    fromAddress: text('from_address'),
    fromName: text('from_name'),
    toAddresses: text('to_addresses')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    ccAddresses: text('cc_addresses')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    subject: text('subject').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    unread: boolean('unread').notNull().default(false),
    folder: text('folder').$type<(typeof MESSAGE_FOLDERS)[number]>().notNull(),
    /** Graph folder ID the message is in now; null for Gmail. */
    providerFolderId: text('provider_folder_id'),
    bodyState: text('body_state').$type<(typeof BODY_STATES)[number]>().notNull(),
    bodyKeyId: text('body_key_id'),
    bodySealed: bytea('body_sealed'),
    bodyTruncated: boolean('body_truncated').notNull().default(false),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    /** S04: an automated message (delivery report, absence or other automatic reply), never a human reply. */
    autoKind: text('auto_kind').$type<(typeof AUTO_KIND_VALUES)[number]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('mail_messages_workspace_id_unique').on(table.workspaceId, table.id),
    unique('mail_messages_provider_unique').on(table.mailboxId, table.providerMessageId),
    foreignKey({
      name: 'mail_messages_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mail_messages_conversation_fk',
      columns: [table.workspaceId, table.conversationId],
      foreignColumns: [mailConversations.workspaceId, mailConversations.id],
    }).onDelete('cascade'),
    index('mail_messages_conversation_idx').on(table.conversationId, table.receivedAt),
    index('mail_messages_internet_id_idx').on(table.mailboxId, table.internetMessageId),
    // Replies from a person, for Results and first-contact checks, without reading every message.
    index('mail_messages_inbound_sender_idx')
      .on(table.workspaceId, table.fromAddress, table.receivedAt)
      .where(sql`direction = 'inbound'`),
    index('mail_messages_pending_body_idx')
      .on(table.mailboxId)
      .where(sql`body_state = 'pending'`),
    check('mail_messages_direction_check', inList('direction', MESSAGE_DIRECTIONS)),
    check('mail_messages_folder_check', inList('folder', MESSAGE_FOLDERS)),
    check('mail_messages_body_state_check', inList('body_state', BODY_STATES)),
    check('mail_messages_auto_kind_check', sql`${table.autoKind} is null or ${inList('auto_kind', AUTO_KIND_VALUES)}`),
    check(
      'mail_messages_body_check',
      sql`(${table.bodyState} = 'stored') = (${table.bodySealed} is not null) and (${table.bodySealed} is null) = (${table.bodyKeyId} is null)`,
    ),
    check('mail_messages_review_check', sql`${table.conversationId} is not null or ${table.bodyState} = 'not_kept'`),
    check('mail_messages_body_size_check', sql`coalesce(octet_length(${table.bodySealed}), 0) <= 262144`),
    check(
      'mail_messages_text_check',
      sql`char_length(${table.subject}) <= 300 and char_length(${table.providerMessageId}) <= 300 and coalesce(char_length(${table.fromName}), 0) <= 120`,
    ),
  ],
);

/** Which leads a conversation involves. A conversation can involve several; a lead can have many. */
export const conversationLeads = appSchema.table(
  'conversation_leads',
  {
    workspaceId: uuid('workspace_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    leadId: uuid('lead_id').notNull(),
  },
  (table) => [
    primaryKey({ name: 'conversation_leads_pkey', columns: [table.conversationId, table.leadId] }),
    foreignKey({
      name: 'conversation_leads_conversation_fk',
      columns: [table.workspaceId, table.conversationId],
      foreignColumns: [mailConversations.workspaceId, mailConversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'conversation_leads_lead_fk',
      columns: [table.workspaceId, table.leadId],
      foreignColumns: [leads.workspaceId, leads.id],
    }),
    index('conversation_leads_lead_idx').on(table.workspaceId, table.leadId),
  ],
);

export const MATCH_REVIEW_STATUSES = ['open', 'linked'] as const;

/**
 * A message that might belong to a lead's conversation but is linked only by
 * its subject. Never matched automatically; a person links it or dismisses it.
 * Dismissing deletes the message's details and leaves a hash of its provider
 * ID so a later sync does not bring it back.
 */
export const mailMatchReviews = appSchema.table(
  'mail_match_reviews',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    messageId: uuid('message_id').notNull(),
    candidateConversationId: uuid('candidate_conversation_id').notNull(),
    reason: text('reason').$type<'subject_only'>().notNull(),
    status: text('status').$type<(typeof MATCH_REVIEW_STATUSES)[number]>().notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedBy: uuid('resolved_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => [
    unique('mail_match_reviews_message_unique').on(table.messageId),
    foreignKey({
      name: 'mail_match_reviews_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mail_match_reviews_message_fk',
      columns: [table.workspaceId, table.messageId],
      foreignColumns: [mailMessages.workspaceId, mailMessages.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mail_match_reviews_conversation_fk',
      columns: [table.workspaceId, table.candidateConversationId],
      foreignColumns: [mailConversations.workspaceId, mailConversations.id],
    }).onDelete('cascade'),
    index('mail_match_reviews_open_idx').on(table.workspaceId, table.status, table.createdAt.desc()),
    check('mail_match_reviews_reason_check', sql`${table.reason} in ('subject_only')`),
    check('mail_match_reviews_status_check', inList('status', MATCH_REVIEW_STATUSES)),
    check('mail_match_reviews_resolved_check', sql`(${table.status} = 'open') = (${table.resolvedAt} is null)`),
  ],
);

/** Messages a person said were not related: SHA-256 of the provider message ID only. */
export const mailDismissed = appSchema.table(
  'mail_dismissed',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    messageHash: text('message_hash').notNull(),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'mail_dismissed_pkey', columns: [table.mailboxId, table.messageHash] }),
    foreignKey({
      name: 'mail_dismissed_mailbox_fk',
      columns: [table.workspaceId, table.mailboxId],
      foreignColumns: [mailboxes.workspaceId, mailboxes.id],
    }).onDelete('cascade'),
    check('mail_dismissed_hash_check', sha256Hex('message_hash')),
  ],
);

// ---------------------------------------------------------------------------
// S04: domain health, protection and recipient history. Row security in
// 0021_s04_protection_row_security.sql. Recipient events and holds are kept
// apart from leads and mailboxes, keyed by what they protect (an address
// hash, a company key, a mailbox address, a domain), so deleting, archiving,
// re-importing, removing a mailbox or reconnecting never clears one.
// ---------------------------------------------------------------------------

export const RECIPIENT_EVENT_KINDS = ['delivery_failure', 'out_of_office', 'auto_reply', 'stop_request'] as const;
export const FAILURE_CATEGORY_VALUES = ['permanent', 'temporary', 'sender_restriction', 'unclear'] as const;
export const FAILURE_SCOPE_VALUES = ['recipient', 'recipient_domain', 'sender', 'sender_domain', 'unknown'] as const;

/**
 * Recipient history from mail (1.08, 1.09, 1.54): one row per delivery report
 * or automatic reply and recipient. Unique by the message (a hash of mailbox
 * and provider message ID) and recipient, so the same report seen twice, by a
 * rebuild or a moved message, is recorded and acted on once. Append-only.
 * Holds no message text: only fixed reason codes and the status code.
 */
export const recipientEvents = appSchema.table(
  'recipient_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    /** The mailbox it arrived in. No foreign key: the history outlives a removed mailbox. */
    mailboxId: uuid('mailbox_id').notNull(),
    /** The sending mailbox's address at the time, for sender restrictions. */
    mailboxEmail: text('mailbox_email').notNull(),
    messageHash: text('message_hash').notNull(),
    /** The recipient's address hash in this workspace (same as leads.email_hash), when known. */
    recipientHash: text('recipient_hash'),
    recipientDomain: text('recipient_domain'),
    kind: text('kind').$type<(typeof RECIPIENT_EVENT_KINDS)[number]>().notNull(),
    category: text('category').$type<(typeof FAILURE_CATEGORY_VALUES)[number]>(),
    scope: text('scope').$type<(typeof FAILURE_SCOPE_VALUES)[number]>(),
    reasonCode: text('reason_code'),
    statusCode: text('status_code'),
    returnOn: date('return_on', { mode: 'string' }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('recipient_events_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({
      name: 'recipient_events_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    uniqueIndex('recipient_events_once_unique').on(
      table.workspaceId,
      table.messageHash,
      sql`coalesce(recipient_hash, '')`,
    ),
    index('recipient_events_recipient_idx').on(table.workspaceId, table.recipientHash, table.occurredAt.desc()),
    index('recipient_events_recent_idx').on(table.workspaceId, table.occurredAt.desc()),
    check('recipient_events_kind_check', inList('kind', RECIPIENT_EVENT_KINDS)),
    check('recipient_events_hash_check', sha256Hex('message_hash')),
    check(
      'recipient_events_recipient_check',
      sql`${table.recipientHash} is null or ${table.recipientHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'recipient_events_failure_check',
      sql`(${table.kind} = 'delivery_failure') = (${table.category} is not null)
      and (${table.category} is null or ${inList('category', FAILURE_CATEGORY_VALUES)})
      and (${table.scope} is null or ${inList('scope', FAILURE_SCOPE_VALUES)})`,
    ),
    check(
      'recipient_events_text_check',
      sql`coalesce(char_length(${table.reasonCode}), 0) <= 40 and coalesce(char_length(${table.recipientDomain}), 0) <= 253
      and (${table.statusCode} is null or ${table.statusCode} ~ '^[245][.][0-9]{1,3}[.][0-9]{1,3}$')
      and char_length(${table.mailboxEmail}) <= 254`,
    ),
  ],
);

export const HOLD_SCOPE_VALUES = ['lead', 'company', 'mailbox', 'domain'] as const;
export const HOLD_REASON_VALUES = [
  'delivery_delayed',
  'delivery_unclear',
  'out_of_office',
  'opt_out_review',
  'provider_restriction',
  'sender_authentication',
  'sender_policy',
  'blocklist_listing',
  'manual',
] as const;
export const HOLD_SOURCE_VALUES = ['mail', 'blocklist', 'person'] as const;

/**
 * Holds on a recipient, a company, a sending mailbox or a sending domain
 * (1.08, 1.17, 1.31, 1.54). At most one active hold per target and reason.
 * Never deleted; released by a person with a reason (an out-of-office hold
 * also stops applying after its return date). A trigger keeps everything but
 * the release, the return date and the latest event fixed.
 */
export const protectionHolds = appSchema.table(
  'protection_holds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    scope: text('scope').$type<(typeof HOLD_SCOPE_VALUES)[number]>().notNull(),
    /** lead: address hash; company: group key; mailbox: address; domain: domain name. */
    targetKey: text('target_key').notNull(),
    reason: text('reason').$type<(typeof HOLD_REASON_VALUES)[number]>().notNull(),
    source: text('source').$type<(typeof HOLD_SOURCE_VALUES)[number]>().notNull(),
    /** A status code or blocklist count; fixed vocabulary, never provider text. */
    detail: text('detail'),
    note: text('note'),
    untilOn: date('until_on', { mode: 'string' }),
    eventId: uuid('event_id'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    releasedBy: uuid('released_by'),
    releaseNote: text('release_note'),
  },
  (table) => [
    unique('protection_holds_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({
      name: 'protection_holds_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    uniqueIndex('protection_holds_active_unique')
      .on(table.workspaceId, table.scope, table.targetKey, table.reason)
      .where(sql`released_at is null`),
    index('protection_holds_target_idx').on(table.workspaceId, table.scope, table.targetKey),
    check('protection_holds_scope_check', inList('scope', HOLD_SCOPE_VALUES)),
    check('protection_holds_reason_check', inList('reason', HOLD_REASON_VALUES)),
    check('protection_holds_source_check', inList('source', HOLD_SOURCE_VALUES)),
    check(
      'protection_holds_target_check',
      sql`char_length(${table.targetKey}) between 1 and 260 and (${table.scope} <> 'lead' or ${table.targetKey} ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      'protection_holds_released_check',
      sql`(${table.releasedAt} is null) = (${table.releasedBy} is null) and (${table.releasedAt} is null) = (${table.releaseNote} is null)`,
    ),
    check(
      'protection_holds_text_check',
      sql`coalesce(char_length(${table.note}), 0) <= 300 and coalesce(char_length(${table.releaseNote}), 0) <= 300 and coalesce(char_length(${table.detail}), 0) <= 60`,
    ),
  ],
);

/**
 * Domain health and blocklist results per workspace and sending domain (1.03,
 * 2.05). Kept per workspace like lead domain checks, so nothing one customer
 * learns is shown to another. DKIM selectors are the workspace's own additions
 * to the providers' defaults.
 */
export const senderDomains = appSchema.table(
  'sender_domains',
  {
    workspaceId: uuid('workspace_id').notNull(),
    domain: text('domain').notNull(),
    dkimSelectors: text('dkim_selectors')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    health: jsonb('health').$type<Record<string, unknown>[]>(),
    healthMethod: text('health_method').$type<'dns' | 'fixture' | 'none'>(),
    healthCheckedAt: timestamp('health_checked_at', { withTimezone: true }),
    healthRequestedAt: timestamp('health_requested_at', { withTimezone: true }),
    blocklistState: text('blocklist_state'),
    blocklistListed: jsonb('blocklist_listed').$type<string[]>().notNull().default([]),
    blocklistCheckedAt: timestamp('blocklist_checked_at', { withTimezone: true }),
    blocklistFetchedAt: timestamp('blocklist_fetched_at', { withTimezone: true }),
    blocklistSimulated: boolean('blocklist_simulated').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'sender_domains_pkey', columns: [table.workspaceId, table.domain] }),
    foreignKey({ name: 'sender_domains_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check(
      'sender_domains_domain_check',
      sql`char_length(${table.domain}) between 3 and 253 and ${table.domain} = lower(${table.domain})`,
    ),
    check(
      'sender_domains_method_check',
      sql`${table.healthMethod} is null or ${table.healthMethod} in ('dns', 'fixture', 'none')`,
    ),
    check('sender_domains_selectors_check', sql`cardinality(${table.dkimSelectors}) <= 10`),
    check('sender_domains_health_check', sql`${table.health} is null or jsonb_typeof(${table.health}) = 'array'`),
  ],
);

export const INTEGRATION_PROVIDERS = ['hetrixtools'] as const;

/**
 * A workspace's own account at an outside service (2.05: HetrixTools). The API
 * key is sealed under the external keys (packages/runtime/src/sealed.ts), bound
 * to the workspace, and never returned. One account is never shared between
 * workspaces.
 */
export const workspaceIntegrations = appSchema.table(
  'workspace_integrations',
  {
    workspaceId: uuid('workspace_id').notNull(),
    provider: text('provider').$type<(typeof INTEGRATION_PROVIDERS)[number]>().notNull(),
    keyId: text('key_id').notNull(),
    sealed: bytea('sealed').notNull(),
    configuredBy: uuid('configured_by'),
    configuredAt: timestamp('configured_at', { withTimezone: true }).notNull().defaultNow(),
    lastStatus: text('last_status'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ name: 'workspace_integrations_pkey', columns: [table.workspaceId, table.provider] }),
    foreignKey({
      name: 'workspace_integrations_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    check('workspace_integrations_provider_check', inList('provider', INTEGRATION_PROVIDERS)),
    check('workspace_integrations_size_check', sql`octet_length(${table.sealed}) <= 4096`),
  ],
);

// ---------------------------------------------------------------------------
// S05: manual campaigns, drafts, approvals and permission evidence. Row
// security in 0023_s05_campaigns_row_security.sql. Nothing here schedules,
// reserves or sends anything: no send intents, attempts or counters exist
// before S06. Revisions, hand edits, decisions, acknowledgments and
// permission evidence are append-only history.
// ---------------------------------------------------------------------------

export const CAMPAIGN_STATUS_VALUES = ['draft', 'archived'] as const;
export const RUN_STATE_VALUES = ['not_launched', 'running', 'paused', 'cancelled', 'completed'] as const;
export const APPROVAL_MODE_VALUES = ['individual', 'batch', 'campaign'] as const;
export const SEQUENCE_STEP_VALUES = ['initial', 'follow_up_1', 'follow_up_2'] as const;
export const DRAFT_ORIGIN_VALUES = ['manual', 'pasted', 'ai', 'template', 'external_ai'] as const;

/**
 * A campaign draft (1.38). `settings` is the current working copy; every save
 * also writes an immutable campaign_revisions row. `change_seq` counts every
 * change that can alter a message, and `marks` records the counter value of
 * the latest change per step, plan and mode, so an approval made before a
 * change never counts again (1.45–1.47).
 */
export const campaigns = appSchema.table(
  'campaigns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    status: text('status').$type<(typeof CAMPAIGN_STATUS_VALUES)[number]>().notNull().default('draft'),
    approvalMode: text('approval_mode').$type<(typeof APPROVAL_MODE_VALUES)[number]>().notNull().default('individual'),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull(),
    revision: integer('revision').notNull().default(1),
    changeSeq: bigint('change_seq', { mode: 'number' }).notNull().default(1),
    marks: jsonb('marks').$type<Record<string, number>>().notNull().default({}),
    audienceCount: integer('audience_count').notNull().default(0),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** S06: whether sending runs. Separate from status, so a running campaign stays an editable draft. */
    runState: text('run_state').$type<(typeof RUN_STATE_VALUES)[number]>().notNull().default('not_launched'),
    launchedAt: timestamp('launched_at', { withTimezone: true }),
    launchedBy: uuid('launched_by'),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    pausedBy: uuid('paused_by'),
    /** manual, or safety (an automatic safety pause that needs review). */
    pauseReason: text('pause_reason'),
    /** Counts and rule version behind an automatic safety pause. Never addresses. */
    safetyEvidence: jsonb('safety_evidence').$type<Record<string, unknown>>(),
    /** Gradual sending stops growing from this moment (the first warning) until a person resumes. */
    gradualFrozenAt: timestamp('gradual_frozen_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /**
     * Deleted by a person: hidden everywhere and never sends again. The row stays (archived), so sent
     * messages, outreach history, replies and suppression records keep their campaign.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedBy: uuid('deleted_by'),
  },
  (table) => [
    unique('campaigns_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({ name: 'campaigns_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    index('campaigns_workspace_updated_idx').on(table.workspaceId, table.updatedAt.desc()),
    check('campaigns_run_state_check', inList('run_state', RUN_STATE_VALUES)),
    check(
      'campaigns_pause_check',
      sql`(${table.runState} = 'paused') = (${table.pausedAt} is not null) and (${table.pauseReason} is null or ${table.pauseReason} in ('manual', 'safety'))`,
    ),
    check('campaigns_name_check', sql`char_length(${table.name}) between 1 and 120`),
    check('campaigns_status_check', inList('status', CAMPAIGN_STATUS_VALUES)),
    check('campaigns_mode_check', inList('approval_mode', APPROVAL_MODE_VALUES)),
    check(
      'campaigns_settings_check',
      sql`jsonb_typeof(${table.settings}) = 'object' and jsonb_typeof(${table.marks}) = 'object' and octet_length(${table.settings}::text) <= 131072`,
    ),
    check(
      'campaigns_counts_check',
      sql`${table.revision} >= 1 and ${table.changeSeq} >= 1 and ${table.audienceCount} >= 0`,
    ),
    check('campaigns_archived_check', sql`(${table.status} = 'archived') = (${table.archivedAt} is not null)`),
    check(
      'campaigns_deleted_check',
      sql`(${table.deletedAt} is null) = (${table.deletedBy} is null)
      and (${table.deletedAt} is null or (${table.status} = 'archived' and ${table.runState} in ('not_launched', 'cancelled', 'completed')))`,
    ),
  ],
);

/** Every saved version of a campaign's settings, never changed afterwards. */
export const campaignRevisions = appSchema.table(
  'campaign_revisions',
  {
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    revision: integer('revision').notNull(),
    name: text('name').notNull(),
    approvalMode: text('approval_mode').$type<(typeof APPROVAL_MODE_VALUES)[number]>().notNull(),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull(),
    audienceCount: integer('audience_count').notNull(),
    changeSeq: bigint('change_seq', { mode: 'number' }).notNull(),
    changed: jsonb('changed').$type<string[]>().notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'campaign_revisions_pkey', columns: [table.campaignId, table.revision] }),
    foreignKey({
      name: 'campaign_revisions_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    check('campaign_revisions_mode_check', inList('approval_mode', APPROVAL_MODE_VALUES)),
    check('campaign_revisions_settings_check', sql`jsonb_typeof(${table.settings}) = 'object'`),
  ],
);

/**
 * The people in a campaign: one row per campaign and lead, so nobody is
 * enrolled twice (1.38). Removal is recorded, never deleted; adding someone
 * again records the change counter, so earlier approvals do not carry over.
 * New list members join only when a person updates the audience.
 */
export const campaignEnrollments = appSchema.table(
  'campaign_enrollments',
  {
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    source: text('source').$type<'list' | 'manual'>().notNull(),
    addedSeq: bigint('added_seq', { mode: 'number' }).notNull(),
    addedBy: uuid('added_by'),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    removedBy: uuid('removed_by'),
  },
  (table) => [
    primaryKey({ name: 'campaign_enrollments_pkey', columns: [table.campaignId, table.leadId] }),
    foreignKey({
      name: 'campaign_enrollments_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    foreignKey({
      name: 'campaign_enrollments_lead_fk',
      columns: [table.workspaceId, table.leadId],
      foreignColumns: [leads.workspaceId, leads.id],
    }),
    index('campaign_enrollments_lead_idx').on(table.workspaceId, table.leadId),
    index('campaign_enrollments_active_idx').on(table.campaignId, table.addedSeq, table.leadId),
    check('campaign_enrollments_source_check', sql`${table.source} in ('list', 'manual')`),
  ],
);

/** Hand edits of one person's draft for one step. The latest row applies; `reverted` returns to the template. */
export const campaignDraftEdits = appSchema.table(
  'campaign_draft_edits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    step: text('step').$type<(typeof SEQUENCE_STEP_VALUES)[number]>().notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    reverted: boolean('reverted').notNull().default(false),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** S07: how the version was written: by hand, pasted from another tool, or by the AI writer. */
    origin: text('origin').$type<(typeof DRAFT_ORIGIN_VALUES)[number]>().notNull().default('manual'),
    /** S07: the AI task that wrote this version, for "information used". */
    aiTaskId: uuid('ai_task_id'),
    /**
     * For text from an External AI batch and later edits of it: digests of the recipient's details when
     * the batch was prepared (recipient-basis.ts), so later changes are noticed. Null otherwise.
     */
    recipientBasis: jsonb('recipient_basis').$type<Record<string, unknown>>(),
  },
  (table) => [
    foreignKey({
      name: 'campaign_draft_edits_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    index('campaign_draft_edits_draft_idx').on(table.campaignId, table.leadId, table.step, table.seq.desc()),
    check('campaign_draft_edits_step_check', inList('step', SEQUENCE_STEP_VALUES)),
    check('campaign_draft_edits_origin_check', inList('origin', DRAFT_ORIGIN_VALUES)),
    check('campaign_draft_edits_ai_check', sql`(${table.origin} = 'ai') = (${table.aiTaskId} is not null)`),
    check(
      'campaign_draft_edits_text_check',
      sql`char_length(${table.subject}) <= 200 and char_length(${table.body}) <= 12000`,
    ),
    check(
      'campaign_draft_edits_basis_check',
      sql`${table.recipientBasis} is null or (jsonb_typeof(${table.recipientBasis}) = 'object'
        and octet_length(${table.recipientBasis}::text) <= 65536)`,
    ),
  ],
);

/**
 * Every approval decision (1.45–1.47), never changed afterwards. A message
 * decision keeps a copy of exactly what was reviewed (sender, recipient,
 * subject, body) and its fingerprint; a plan decision keeps the plan's
 * fingerprint and revision. Whether a decision still counts is decided from
 * the campaign's change counter, not stored here.
 */
export const campaignDecisions = appSchema.table(
  'campaign_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    scope: text('scope').$type<'message' | 'plan'>().notNull(),
    decision: text('decision').$type<'approved' | 'rejected'>().notNull(),
    mode: text('mode').$type<(typeof APPROVAL_MODE_VALUES)[number]>().notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    revision: integer('revision').notNull(),
    fingerprint: text('fingerprint').notNull(),
    leadId: uuid('lead_id'),
    step: text('step').$type<(typeof SEQUENCE_STEP_VALUES)[number]>(),
    batchId: uuid('batch_id'),
    senderEmail: text('sender_email'),
    recipientEmail: text('recipient_email'),
    subject: text('subject'),
    body: text('body'),
    audienceCount: integer('audience_count'),
    note: text('note'),
    decidedBy: uuid('decided_by').notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'campaign_decisions_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    index('campaign_decisions_draft_idx').on(table.campaignId, table.leadId, table.step, table.seq.desc()),
    index('campaign_decisions_recent_idx').on(table.campaignId, table.decidedAt.desc()),
    check('campaign_decisions_scope_check', sql`${table.scope} in ('message', 'plan')`),
    check('campaign_decisions_decision_check', sql`${table.decision} in ('approved', 'rejected')`),
    check('campaign_decisions_mode_check', inList('mode', APPROVAL_MODE_VALUES)),
    check('campaign_decisions_fingerprint_check', sha256Hex('fingerprint')),
    check(
      'campaign_decisions_shape_check',
      sql`(${table.scope} = 'plan' and ${table.leadId} is null and ${table.step} is null)
      or (${table.scope} = 'message' and ${table.leadId} is not null and ${table.step} is not null
          and ${table.subject} is not null and ${table.body} is not null and ${table.senderEmail} is not null
          and ${table.recipientEmail} is not null)`,
    ),
    check('campaign_decisions_step_check', sql`${table.step} is null or ${inList('step', SEQUENCE_STEP_VALUES)}`),
    check('campaign_decisions_note_check', sql`${table.note} is null or char_length(${table.note}) <= 300`),
  ],
);

/**
 * The exact version of every planned message when a campaign plan was approved. The approval covers only these:
 * a message whose content changed since (a person's details, a mailbox's link) needs review again, and
 * unchanged messages keep their approval. Append-only, like the decision it belongs to.
 */
export const campaignPlanDrafts = appSchema.table(
  'campaign_plan_drafts',
  {
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    decisionId: uuid('decision_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    step: text('step').$type<(typeof SEQUENCE_STEP_VALUES)[number]>().notNull(),
    fingerprint: text('fingerprint').notNull(),
  },
  (table) => [
    primaryKey({ name: 'campaign_plan_drafts_pk', columns: [table.decisionId, table.leadId, table.step] }),
    foreignKey({
      name: 'campaign_plan_drafts_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    foreignKey({
      name: 'campaign_plan_drafts_decision_fk',
      columns: [table.decisionId],
      foreignColumns: [campaignDecisions.id],
    }),
    check('campaign_plan_drafts_step_check', inList('step', SEQUENCE_STEP_VALUES)),
    check('campaign_plan_drafts_fingerprint_check', sha256Hex('fingerprint')),
  ],
);

/**
 * "I reviewed this warning" for one rule on one exact version (2.14): a step's
 * template (lead_id null) or one person's hand-edited draft. Changing the text
 * changes the fingerprint, so the warning is asked again.
 */
export const campaignAcknowledgments = appSchema.table(
  'campaign_acknowledgments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    step: text('step').$type<(typeof SEQUENCE_STEP_VALUES)[number]>().notNull(),
    leadId: uuid('lead_id'),
    fingerprint: text('fingerprint').notNull(),
    code: text('code').notNull(),
    acknowledgedBy: uuid('acknowledged_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'campaign_acknowledgments_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    uniqueIndex('campaign_acknowledgments_once_unique').on(
      table.campaignId,
      table.step,
      sql`coalesce(lead_id::text, '')`,
      table.fingerprint,
      table.code,
    ),
    check('campaign_acknowledgments_step_check', inList('step', SEQUENCE_STEP_VALUES)),
    check('campaign_acknowledgments_fingerprint_check', sha256Hex('fingerprint')),
    check('campaign_acknowledgments_code_check', sql`char_length(${table.code}) between 1 and 40`),
  ],
);

export const PERMISSION_BASIS_VALUES = ['requested', 'relationship', 'referral', 'assessed'] as const;

/**
 * Permission evidence per address (ARCHITECTURE.md, "Who can be scheduled"),
 * kept by the workspace's one-way address hash like the do-not-contact list,
 * so it outlives archiving and re-imports. A person records the basis and a
 * reference; it is never inferred from an import or a check. Withdrawn, never
 * deleted; a trigger keeps everything but the withdrawal fixed.
 */
export const contactPermissions = appSchema.table(
  'contact_permissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    emailHash: text('email_hash').notNull(),
    basis: text('basis').$type<(typeof PERMISSION_BASIS_VALUES)[number]>().notNull(),
    reference: text('reference').notNull(),
    reviewOn: date('review_on', { mode: 'string' }).notNull(),
    recordedBy: uuid('recorded_by').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawnBy: uuid('withdrawn_by'),
    withdrawnNote: text('withdrawn_note'),
  },
  (table) => [
    foreignKey({
      name: 'contact_permissions_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    uniqueIndex('contact_permissions_active_unique')
      .on(table.workspaceId, table.emailHash)
      .where(sql`withdrawn_at is null`),
    check('contact_permissions_hash_check', sha256Hex('email_hash')),
    check('contact_permissions_basis_check', inList('basis', PERMISSION_BASIS_VALUES)),
    check('contact_permissions_reference_check', sql`char_length(${table.reference}) between 3 and 300`),
    check(
      'contact_permissions_withdrawn_check',
      sql`(${table.withdrawnAt} is null) = (${table.withdrawnBy} is null) and (${table.withdrawnAt} is null) = (${table.withdrawnNote} is null)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// S06: dispatch, emergency stop, limits, outreach claims, notifications,
// manual replies, interested handoffs, placement tests and opt-out tokens.
// Row security in 0025_s06_dispatch_row_security.sql. The worker is the only
// code that submits mail; the API writes intents and the worker sends them
// after repeating every check.
// ---------------------------------------------------------------------------

/**
 * One row per workspace: the emergency stop (1.07) and the workspace's daily
 * limit. The stop is a committed fact, so it survives restarts; `stop_version`
 * moves forward with every stop and resume so a dispatch decision made before
 * a stop can tell.
 */
export const workspaceSending = appSchema.table(
  'workspace_sending',
  {
    workspaceId: uuid('workspace_id').primaryKey(),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
    stoppedBy: uuid('stopped_by'),
    stopNote: text('stop_note'),
    stopVersion: bigint('stop_version', { mode: 'number' }).notNull().default(0),
    resumedAt: timestamp('resumed_at', { withTimezone: true }),
    resumedBy: uuid('resumed_by'),
    /** The global workspace limit (rolling 24 hours). 0 pauses sending; it is never unlimited. */
    dailyLimit: integer('daily_limit').notNull().default(2000),
    /** Moves forward with every change to a global limit, so two people editing at once cannot overwrite each other. */
    limitsVersion: bigint('limits_version', { mode: 'number' }).notNull().default(0),
    /** IANA zone for calendar-day reporting ("sent today"). Null until chosen: UTC. Limits never use it. */
    reportingTimeZone: text('reporting_time_zone'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'workspace_sending_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    check('workspace_sending_limit_check', sql`${table.dailyLimit} between 0 and 2000`),
    check('workspace_sending_limits_version_check', sql`${table.limitsVersion} >= 0`),
    check(
      'workspace_sending_reporting_zone_check',
      sql`${table.reportingTimeZone} is null or char_length(${table.reportingTimeZone}) between 1 and 64`,
    ),
    check('workspace_sending_note_check', sql`${table.stopNote} is null or char_length(${table.stopNote}) <= 300`),
    check('workspace_sending_version_check', sql`${table.stopVersion} >= 0`),
  ],
);

/**
 * Global sending limits for one sending domain or one mailbox address, shared by every campaign,
 * reply and test of the workspace (rolling 24 hours). No row means the documented default (the
 * platform ceiling). Mailboxes are keyed by their lowercased address, so disconnecting, deleting and
 * reconnecting a mailbox keeps its limit, and its usage is counted by address too. 0 pauses sending.
 */
export const sendingLimits = appSchema.table(
  'sending_limits',
  {
    workspaceId: uuid('workspace_id').notNull(),
    scope: text('scope').$type<'domain' | 'mailbox'>().notNull(),
    key: text('key').notNull(),
    dailyLimit: integer('daily_limit').notNull(),
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'sending_limits_pkey', columns: [table.workspaceId, table.scope, table.key] }),
    foreignKey({ name: 'sending_limits_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check('sending_limits_scope_check', sql`${table.scope} in ('domain', 'mailbox')`),
    check(
      'sending_limits_limit_check',
      sql`${table.dailyLimit} >= 0 and ${table.dailyLimit} <= (case when ${table.scope} = 'mailbox' then 200 else 600 end)`,
    ),
    check(
      'sending_limits_key_check',
      sql`char_length(${table.key}) between 1 and 254 and ${table.key} = lower(${table.key})`,
    ),
  ],
);

export const SEND_KIND_VALUES = ['campaign', 'reply', 'placement_test', 'manual'] as const;
export const INTENT_STATUS_VALUES = [
  'waiting',
  'scheduled',
  'held',
  'submitting',
  'accepted',
  'sent',
  'unknown',
  'failed',
  'cancelled',
] as const;

/**
 * Every outbound message, campaign step, manual reply or placement test, as
 * one logical intent (ARCHITECTURE.md, "Sending safely"). A campaign step is
 * unique per campaign, lead and step; a manual action is unique by its
 * operation key. A retry is another attempt of the same intent, never a new
 * intent. `reserved_at` is set when capacity is reserved and counts against
 * every limit for 24 hours; it is cleared only when nothing was submitted.
 * The mailbox has no foreign key on purpose: the history outlives a removed
 * mailbox.
 */
export const sendIntents = appSchema.table(
  'send_intents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    kind: text('kind').$type<(typeof SEND_KIND_VALUES)[number]>().notNull(),
    campaignId: uuid('campaign_id'),
    leadId: uuid('lead_id'),
    step: text('step').$type<(typeof SEQUENCE_STEP_VALUES)[number]>(),
    operationKey: text('operation_key'),
    requestedBy: uuid('requested_by'),
    mailboxId: uuid('mailbox_id').notNull(),
    senderEmail: text('sender_email').notNull(),
    senderDomain: text('sender_domain').notNull(),
    recipientEmail: text('recipient_email').notNull(),
    emailHash: text('email_hash').notNull(),
    companyKey: text('company_key'),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    /** The approved draft's fingerprint (campaign steps only). */
    fingerprint: text('fingerprint'),
    /** Reply target or a follow-up's original conversation. */
    conversationId: uuid('conversation_id'),
    providerThreadId: text('provider_thread_id'),
    inReplyTo: text('in_reply_to'),
    referenceIds: text('reference_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** For a reply: the provider message being answered (Graph createReply). */
    replyToProviderMessageId: text('reply_to_provider_message_id'),
    status: text('status').$type<(typeof INTENT_STATUS_VALUES)[number]>().notNull(),
    reason: text('reason'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    reservedAt: timestamp('reserved_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    preSubmitFailures: integer('pre_submit_failures').notNull().default(0),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    providerMessageId: text('provider_message_id'),
    internetMessageId: text('internet_message_id'),
    /** Simulated mailbox at the time the intent was made; the worker refuses a mismatch with its mode. */
    simulated: boolean('simulated').notNull().default(false),
    /** S07: the A/B experiment and the variant this person was allocated (2.12). Null without a test. */
    experimentId: uuid('experiment_id'),
    variant: text('variant').$type<'a' | 'b'>(),
    /**
     * A step resumed after its lead was restored from the Recycle Bin: the cancelled intent it replaces
     * (reason 'lead_deleted'). The cancelled one is kept as history; at most one replacement each.
     */
    replacesIntentId: uuid('replaces_intent_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('send_intents_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({
      name: 'send_intents_replaces_fk',
      columns: [table.workspaceId, table.replacesIntentId],
      foreignColumns: [table.workspaceId, table.id],
    }),
    uniqueIndex('send_intents_replaces_unique')
      .on(table.replacesIntentId)
      .where(sql`replaces_intent_id is not null`),
    foreignKey({ name: 'send_intents_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({
      name: 'send_intents_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    // One original intent per campaign step and person; a resumed step is a linked replacement.
    uniqueIndex('send_intents_step_unique')
      .on(table.campaignId, table.leadId, table.step)
      .where(sql`kind = 'campaign' and replaces_intent_id is null`),
    // And never two live intents for one step: whatever replaced it, at most one is not cancelled.
    uniqueIndex('send_intents_step_live_unique')
      .on(table.campaignId, table.leadId, table.step)
      .where(sql`kind = 'campaign' and status <> 'cancelled'`),
    uniqueIndex('send_intents_operation_unique')
      .on(table.workspaceId, table.operationKey)
      .where(sql`operation_key is not null`),
    index('send_intents_reserved_idx')
      .on(table.workspaceId, table.reservedAt)
      .where(sql`reserved_at is not null`),
    index('send_intents_campaign_idx').on(table.campaignId, table.status),
    index('send_intents_lead_idx').on(table.workspaceId, table.emailHash),
    index('send_intents_provider_idx').on(table.mailboxId, table.providerMessageId),
    // Sending Activity: confirmed sends by time (the header counter, Today and History).
    index('send_intents_sent_time_idx')
      .on(table.workspaceId, sql`coalesce(accepted_at, sent_at)`)
      .where(sql`status in ('accepted', 'sent')`),
    // Sending Activity: planned work by time (Today's remaining and Upcoming).
    index('send_intents_planned_idx')
      .on(table.workspaceId, table.dueAt)
      .where(sql`status = 'scheduled'`),
    index('send_intents_open_idx')
      .on(table.workspaceId, table.status)
      .where(sql`status in ('submitting', 'accepted', 'unknown')`),
    check('send_intents_kind_check', inList('kind', SEND_KIND_VALUES)),
    check('send_intents_status_check', inList('status', INTENT_STATUS_VALUES)),
    check(
      'send_intents_shape_check',
      sql`(${table.kind} = 'campaign') = (${table.campaignId} is not null and ${table.leadId} is not null and ${table.step} is not null and ${table.fingerprint} is not null)
      and (${table.kind} = 'campaign' or ${table.operationKey} is not null)`,
    ),
    check('send_intents_step_check', sql`${table.step} is null or ${inList('step', SEQUENCE_STEP_VALUES)}`),
    check('send_intents_hash_check', sha256Hex('email_hash')),
    check(
      'send_intents_text_check',
      sql`char_length(${table.subject}) <= 300 and char_length(${table.body}) <= 12000
      and char_length(${table.recipientEmail}) between 3 and 254 and char_length(${table.senderEmail}) between 3 and 254
      and coalesce(char_length(${table.reason}), 0) <= 60 and coalesce(char_length(${table.operationKey}), 0) <= 128`,
    ),
    check('send_intents_counts_check', sql`${table.attempts} >= 0 and ${table.preSubmitFailures} >= 0`),
    check(
      'send_intents_variant_check',
      sql`(${table.variant} is null) = (${table.experimentId} is null) and (${table.variant} is null or ${table.variant} in ('a', 'b'))`,
    ),
  ],
);

/**
 * Each hand-over attempt of an intent. At most one attempt is open (no
 * outcome) per intent, enforced by a unique index, so two workers can never
 * both be submitting the same message. Append-only apart from recording the
 * outcome once.
 */
export const sendAttempts = appSchema.table(
  'send_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    intentId: uuid('intent_id').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** accepted, refused, not_submitted or unknown. Null while the attempt is in flight. */
    outcome: text('outcome'),
    errorKind: text('error_kind'),
    stopVersion: bigint('stop_version', { mode: 'number' }).notNull(),
    workerId: uuid('worker_id'),
  },
  (table) => [
    foreignKey({
      name: 'send_attempts_intent_fk',
      columns: [table.workspaceId, table.intentId],
      foreignColumns: [sendIntents.workspaceId, sendIntents.id],
    }),
    unique('send_attempts_number_unique').on(table.intentId, table.attemptNo),
    uniqueIndex('send_attempts_open_unique')
      .on(table.intentId)
      .where(sql`outcome is null`),
    check(
      'send_attempts_outcome_check',
      sql`(${table.outcome} is null) = (${table.finishedAt} is null) and (${table.outcome} is null or ${table.outcome} in ('accepted', 'refused', 'not_submitted', 'unknown'))`,
    ),
    check('send_attempts_error_check', sql`coalesce(char_length(${table.errorKind}), 0) <= 40`),
  ],
);

/**
 * When each scheduled intent is next due. IDs and times only, so the worker's
 * scheduler can read it across workspaces (scheduler context) and then work
 * on each intent inside its own workspace's context. A row exists only while
 * the intent is scheduled and armed; a stop or pause parks it (row removed).
 */
export const sendSchedule = appSchema.table(
  'send_schedule',
  {
    intentId: uuid('intent_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: 'send_schedule_intent_fk',
      columns: [table.workspaceId, table.intentId],
      foreignColumns: [sendIntents.workspaceId, sendIntents.id],
    }).onDelete('cascade'),
    index('send_schedule_due_idx').on(table.dueAt),
  ],
);

/**
 * One active outreach claim per workspace and address across campaigns
 * (1.11): two campaigns can never both write to the same person. Released when
 * the person's sequence ends; never deleted.
 */
export const outreachClaims = appSchema.table(
  'outreach_claims',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    emailHash: text('email_hash').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    releaseReason: text('release_reason'),
  },
  (table) => [
    foreignKey({
      name: 'outreach_claims_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    uniqueIndex('outreach_claims_active_unique')
      .on(table.workspaceId, table.emailHash)
      .where(sql`released_at is null`),
    index('outreach_claims_campaign_idx').on(table.campaignId, table.leadId),
    check('outreach_claims_hash_check', sha256Hex('email_hash')),
    check(
      'outreach_claims_release_check',
      sql`(${table.releasedAt} is null) = (${table.releaseReason} is null) and coalesce(char_length(${table.releaseReason}), 0) <= 60`,
    ),
  ],
);

/**
 * Compose: one manually written email, outside any campaign. A row without an intent is a draft (its
 * author's own, never sent, never counted). Confirming Send now or a schedule links it to exactly one
 * send intent of kind 'manual' (the unique intent and the operation key `compose:<id>` make a second
 * confirmation return the first), after which the worker sends it like every other message. The row
 * keeps the parts the person wrote (body and signature apart) and the chosen time and zone, for the
 * Scheduled tab and for editing before submission. Row security in the next migration.
 */
export const composeEmails = appSchema.table(
  'compose_emails',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    createdBy: uuid('created_by').notNull(),
    /** The chosen sending mailbox. No foreign key: the history outlives a removed mailbox. */
    mailboxId: uuid('mailbox_id'),
    recipient: text('recipient').notNull().default(''),
    subject: text('subject').notNull().default(''),
    body: text('body').notNull().default(''),
    signature: text('signature').notNull().default(''),
    /** Optimistic concurrency for autosave and edits: every write raises it by one. */
    revision: integer('revision').notNull().default(1),
    /** The send intent once confirmed; null while it is a draft. */
    intentId: uuid('intent_id'),
    /** The time the person asked for (null: send now) and the zone they chose it in. */
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
    timeZone: text('time_zone'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('compose_emails_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({ name: 'compose_emails_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    foreignKey({
      name: 'compose_emails_intent_fk',
      columns: [table.workspaceId, table.intentId],
      foreignColumns: [sendIntents.workspaceId, sendIntents.id],
    }),
    uniqueIndex('compose_emails_intent_unique')
      .on(table.workspaceId, table.intentId)
      .where(sql`intent_id is not null`),
    index('compose_emails_drafts_idx')
      .on(table.workspaceId, table.createdBy, table.updatedAt.desc())
      .where(sql`intent_id is null`),
    index('compose_emails_confirmed_idx')
      .on(table.workspaceId, table.confirmedAt.desc())
      .where(sql`intent_id is not null`),
    check(
      'compose_emails_text_check',
      sql`char_length(${table.recipient}) <= 320 and char_length(${table.subject}) <= 300
      and char_length(${table.body}) <= 10000 and char_length(${table.signature}) <= 2000
      and coalesce(char_length(${table.timeZone}), 0) <= 64`,
    ),
    check('compose_emails_revision_check', sql`${table.revision} >= 1`),
    check('compose_emails_confirmed_check', sql`(${table.intentId} is null) = (${table.confirmedAt} is null)`),
  ],
);

export const NOTIFICATION_KINDS = [
  'reply',
  'mailbox_disconnected',
  'send_uncertain',
  'send_refused',
  'safety_pause',
  'safety_warning',
  'sending_stopped',
] as const;

/**
 * In-app notifications (1.56). Counts and fixed wording only: no addresses,
 * message text or credentials. Unique per workspace by a dedupe key, so the
 * same event never notifies twice. A reply notification names its mailbox, so
 * only people who may read that mailbox see it.
 */
export const notifications = appSchema.table(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    kind: text('kind').$type<(typeof NOTIFICATION_KINDS)[number]>().notNull(),
    severity: text('severity').$type<'info' | 'warning' | 'urgent'>().notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    link: text('link'),
    mailboxId: uuid('mailbox_id'),
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    dismissedBy: uuid('dismissed_by'),
  },
  (table) => [
    foreignKey({ name: 'notifications_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    unique('notifications_dedupe_unique').on(table.workspaceId, table.dedupeKey),
    index('notifications_recent_idx').on(table.workspaceId, table.createdAt.desc()),
    check('notifications_kind_check', inList('kind', NOTIFICATION_KINDS)),
    check('notifications_severity_check', sql`${table.severity} in ('info', 'warning', 'urgent')`),
    check(
      'notifications_text_check',
      sql`char_length(${table.title}) <= 120 and char_length(${table.body}) <= 300 and coalesce(char_length(${table.link}), 0) <= 300 and char_length(${table.dedupeKey}) <= 200`,
    ),
    check('notifications_dismissed_check', sql`(${table.dismissedAt} is null) = (${table.dismissedBy} is null)`),
  ],
);

/**
 * A person marked a conversation as interested and chose to move it to their
 * own mail by hand (1.53). Only the fact is kept: which conversation, how many
 * messages, who and when. The destination address is never asked for or
 * stored, and nothing is forwarded automatically. Append-only.
 */
export const conversationHandoffs = appSchema.table(
  'conversation_handoffs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    leadId: uuid('lead_id'),
    messageCount: integer('message_count').notNull(),
    markedBy: uuid('marked_by').notNull(),
    markedAt: timestamp('marked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'conversation_handoffs_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    index('conversation_handoffs_conversation_idx').on(table.workspaceId, table.conversationId),
  ],
);

/**
 * Addresses an owner authorized for manual inbox placement tests (2.04). A
 * test goes only to one of these, checked by the API and again by the worker.
 */
export const placementTestAddresses = appSchema.table(
  'placement_test_addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    address: text('address').notNull(),
    addedBy: uuid('added_by').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    removedBy: uuid('removed_by'),
    label: text('label'),
    /** When an owner recorded that the person agreed to receive test messages. Null: never used by schedules. */
    consentAt: timestamp('consent_at', { withTimezone: true }),
    consentBy: uuid('consent_by'),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
  },
  (table) => [
    check('placement_test_addresses_label_check', sql`coalesce(char_length(${table.label}), 0) <= 100`),
    foreignKey({
      name: 'placement_test_addresses_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    uniqueIndex('placement_test_addresses_active_unique')
      .on(table.workspaceId, table.address)
      .where(sql`removed_at is null`),
    check(
      'placement_test_addresses_address_check',
      sql`char_length(${table.address}) between 3 and 254 and ${table.address} = lower(${table.address})`,
    ),
    check('placement_test_addresses_removed_check', sql`(${table.removedAt} is null) = (${table.removedBy} is null)`),
  ],
);

/**
 * One manual placement test and what a person observed in the test mailbox:
 * the folder, the provider, the date, and the SPF, DKIM and DMARC results the
 * message's headers showed. A provider acceptance is never labelled "Inbox".
 */
export const placementTests = appSchema.table(
  'placement_tests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    intentId: uuid('intent_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    senderDomain: text('sender_domain').notNull(),
    address: text('address').notNull(),
    observedFolder: text('observed_folder'),
    testProvider: text('test_provider'),
    observedOn: date('observed_on', { mode: 'string' }),
    spf: text('spf'),
    dkim: text('dkim'),
    dmarc: text('dmarc'),
    note: text('note'),
    /** Set for tests a warm-up schedule created: the schedule revision whose content was confirmed. */
    scheduleRevision: integer('schedule_revision'),
    observedBy: uuid('observed_by'),
    observedAt: timestamp('observed_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'placement_tests_intent_fk',
      columns: [table.workspaceId, table.intentId],
      foreignColumns: [sendIntents.workspaceId, sendIntents.id],
    }),
    index('placement_tests_recent_idx').on(table.workspaceId, table.createdAt.desc()),
    check(
      'placement_tests_observed_check',
      sql`(${table.observedAt} is null) = (${table.observedFolder} is null)
      and (${table.observedFolder} is null or ${table.observedFolder} in ('inbox', 'promotions', 'primary', 'other_tab', 'spam', 'not_found'))
      and coalesce(${table.spf}, 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce(${table.dkim}, 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce(${table.dmarc}, 'not_checked') in ('pass', 'fail', 'none', 'not_checked')
      and coalesce(char_length(${table.note}), 0) <= 300 and coalesce(char_length(${table.testProvider}), 0) <= 40`,
    ),
  ],
);

/**
 * Opaque one-click opt-out tokens (RFC 8058), for opt-out only, never for
 * analytics. Only a SHA-256 of the token is stored; using it adds the address
 * to the do-not-contact list. Nothing records when or whether a token was
 * fetched; only its use is recorded.
 */
export const optOutTokens = appSchema.table(
  'opt_out_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    emailHash: text('email_hash').notNull(),
    intentId: uuid('intent_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'opt_out_tokens_intent_fk',
      columns: [table.workspaceId, table.intentId],
      foreignColumns: [sendIntents.workspaceId, sendIntents.id],
    }),
    check('opt_out_tokens_hash_check', sha256Hex('token_hash')),
    check('opt_out_tokens_email_check', sha256Hex('email_hash')),
  ],
);

// ---------------------------------------------------------------------------
// S07: results, A/B variants and optional AI. Row security in
// 0027_s07_ai_results_row_security.sql. AI never approves, schedules or
// sends: a generated draft is stored as one more draft version and goes
// through the same approval rules as a hand edit.
// ---------------------------------------------------------------------------

/**
 * The variant each person was allocated per experiment (2.12), written once at
 * launch. The primary key makes the allocation single; the runtime role can
 * neither change nor delete it, and a trigger refuses an intent whose variant
 * differs from it.
 */
export const campaignVariantAssignments = appSchema.table(
  'campaign_variant_assignments',
  {
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    experimentId: uuid('experiment_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    variant: text('variant').$type<'a' | 'b'>().notNull(),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'campaign_variant_assignments_pkey',
      columns: [table.campaignId, table.experimentId, table.leadId],
    }),
    foreignKey({
      name: 'campaign_variant_assignments_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    check('campaign_variant_assignments_variant_check', sql`${table.variant} in ('a', 'b')`),
  ],
);

/**
 * Writing samples supplied by the team (1.44). Never collected from an inbox.
 * Removing one deletes its text and keeps only the fact that it existed, so
 * an earlier draft can say "a removed sample".
 */
export const writingSamples = appSchema.table(
  'writing_samples',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    removedBy: uuid('removed_by'),
  },
  (table) => [
    unique('writing_samples_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({
      name: 'writing_samples_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    index('writing_samples_workspace_idx').on(table.workspaceId, table.createdAt.desc()),
    check(
      'writing_samples_text_check',
      sql`char_length(${table.title}) <= 80 and char_length(${table.body}) <= 6000
      and (${table.removedAt} is null or (${table.body} = '' and ${table.title} = ''))
      and (${table.removedAt} is null) = (${table.removedBy} is null)`,
    ),
  ],
);

export const AI_PROVIDER_VALUES = ['wiro'] as const;

/**
 * A workspace's own AI provider key (KEY), sealed with the external keys
 * (AES-256-GCM, bound to workspace and provider). Never returned to a
 * browser; only a short hint of its end is shown. One per workspace and
 * provider; removing it deletes the sealed value.
 */
export const aiCredentials = appSchema.table(
  'ai_credentials',
  {
    workspaceId: uuid('workspace_id').notNull(),
    provider: text('provider').$type<(typeof AI_PROVIDER_VALUES)[number]>().notNull(),
    keyId: text('key_id').notNull(),
    sealed: bytea('sealed').notNull(),
    hint: text('hint').notNull(),
    configuredBy: uuid('configured_by'),
    configuredAt: timestamp('configured_at', { withTimezone: true }).notNull().defaultNow(),
    lastStatus: text('last_status'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ name: 'ai_credentials_pkey', columns: [table.workspaceId, table.provider] }),
    foreignKey({
      name: 'ai_credentials_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    check('ai_credentials_provider_check', inList('provider', AI_PROVIDER_VALUES)),
    check(
      'ai_credentials_size_check',
      sql`octet_length(${table.sealed}) <= 4096 and char_length(${table.hint}) <= 8 and coalesce(char_length(${table.lastStatus}), 0) <= 40`,
    ),
  ],
);

/** Workspace choices about AI. Absent means the defaults: no AI suggestions on replies. */
export const workspaceAiSettings = appSchema.table(
  'ai_settings',
  {
    workspaceId: uuid('workspace_id').primaryKey(),
    replySuggestions: boolean('reply_suggestions').notNull().default(false),
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({ name: 'ai_settings_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
  ],
);

export const AI_TASK_KIND_VALUES = ['draft', 'reply_label'] as const;
export const AI_TASK_STATUS_VALUES = ['queued', 'running', 'submitted', 'succeeded', 'failed', 'unknown'] as const;
export const AI_PAYER_VALUES = ['simulated', 'personal_key', 'hosted_trial', 'purchased'] as const;

/**
 * One AI request (KEY): a draft for one person and step, or a label
 * suggestion for one reply. The payer and provider are fixed when it is
 * made; a failure never moves it to another. `running` is committed before
 * the provider call, so a crash leaves evidence and the task becomes
 * `unknown`, never resubmitted. The prompt is not stored; `input_summary`
 * lists the fields, facts and samples that were used.
 */
export const aiTasks = appSchema.table(
  'ai_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    kind: text('kind').$type<(typeof AI_TASK_KIND_VALUES)[number]>().notNull(),
    payer: text('payer').$type<(typeof AI_PAYER_VALUES)[number]>().notNull(),
    provider: text('provider').notNull(),
    model: text('model'),
    status: text('status').$type<(typeof AI_TASK_STATUS_VALUES)[number]>().notNull().default('queued'),
    operationKey: text('operation_key').notNull(),
    campaignId: uuid('campaign_id'),
    leadId: uuid('lead_id'),
    step: text('step').$type<(typeof SEQUENCE_STEP_VALUES)[number]>(),
    /** The draft fingerprint the person saw when asking; a changed draft is not overwritten silently. */
    baseFingerprint: text('base_fingerprint'),
    messageId: uuid('message_id'),
    inputSummary: jsonb('input_summary').$type<Record<string, unknown>>(),
    providerTaskId: text('provider_task_id'),
    resultSubject: text('result_subject'),
    resultBody: text('result_body'),
    resultLabel: text('result_label'),
    costUsd: text('cost_usd'),
    errorCode: text('error_code'),
    attempts: integer('attempts').notNull().default(0),
    /** S08: drafting units this request reserved (1 for the hosted trial or purchased units, else 0). */
    units: smallint('units').notNull().default(0),
    /** S08: an explicit request to write a draft again, which uses another unit. */
    regenerate: boolean('regenerate').notNull().default(false),
    requestedBy: uuid('requested_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    unique('ai_tasks_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({ name: 'ai_tasks_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    uniqueIndex('ai_tasks_operation_unique').on(table.workspaceId, table.operationKey),
    uniqueIndex('ai_tasks_open_draft_unique')
      .on(table.campaignId, table.leadId, table.step)
      .where(sql`kind = 'draft' and status in ('queued', 'running', 'submitted')`),
    uniqueIndex('ai_tasks_open_label_unique')
      .on(table.workspaceId, table.messageId)
      .where(sql`kind = 'reply_label' and status in ('queued', 'running', 'submitted')`),
    index('ai_tasks_draft_idx').on(table.campaignId, table.leadId, table.step, table.createdAt.desc()),
    index('ai_tasks_recent_idx').on(table.workspaceId, table.createdAt.desc()),
    check('ai_tasks_kind_check', inList('kind', AI_TASK_KIND_VALUES)),
    check('ai_tasks_status_check', inList('status', AI_TASK_STATUS_VALUES)),
    check('ai_tasks_payer_check', inList('payer', AI_PAYER_VALUES)),
    check(
      'ai_tasks_units_check',
      sql`${table.units} = case when ${table.payer} in ('hosted_trial', 'purchased') then 1 else 0 end`,
    ),
    check('ai_tasks_step_check', sql`${table.step} is null or ${inList('step', SEQUENCE_STEP_VALUES)}`),
    check(
      'ai_tasks_shape_check',
      sql`(${table.kind} = 'draft') = (${table.campaignId} is not null and ${table.leadId} is not null and ${table.step} is not null)
      and (${table.kind} = 'reply_label') = (${table.messageId} is not null)`,
    ),
    check(
      'ai_tasks_text_check',
      sql`char_length(${table.operationKey}) between 8 and 128 and char_length(${table.provider}) <= 40
      and coalesce(char_length(${table.model}), 0) <= 120 and coalesce(char_length(${table.providerTaskId}), 0) <= 120
      and coalesce(char_length(${table.resultSubject}), 0) <= 200 and coalesce(char_length(${table.resultBody}), 0) <= 12000
      and coalesce(char_length(${table.errorCode}), 0) <= 40 and coalesce(char_length(${table.costUsd}), 0) <= 30
      and (${table.resultLabel} is null or ${table.resultLabel} in ('interested', 'negative', 'referral', 'uncertain'))
      and (${table.inputSummary} is null or octet_length(${table.inputSummary}::text) <= 32768)`,
    ),
  ],
);

export const RESEARCH_STATUS_VALUES = ['queued', 'done', 'failed', 'unavailable'] as const;

/**
 * One read of a public company page that a person named (2.10). Only the
 * supplied company; no people or contact details are collected. Facts are
 * verbatim sentences kept with the page's address and retrieval time.
 */
export const companyResearch = appSchema.table(
  'company_research',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    companyKey: text('company_key').notNull(),
    companyName: text('company_name').notNull(),
    url: text('url').notNull(),
    status: text('status').$type<(typeof RESEARCH_STATUS_VALUES)[number]>().notNull().default('queued'),
    errorCode: text('error_code'),
    pageTitle: text('page_title'),
    simulated: boolean('simulated').notNull().default(false),
    retrievedAt: timestamp('retrieved_at', { withTimezone: true }),
    requestedBy: uuid('requested_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('company_research_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({
      name: 'company_research_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    index('company_research_company_idx').on(table.workspaceId, table.companyKey, table.createdAt.desc()),
    check('company_research_status_check', inList('status', RESEARCH_STATUS_VALUES)),
    check(
      'company_research_text_check',
      sql`char_length(${table.companyKey}) between 1 and 300 and char_length(${table.companyName}) between 1 and 200
      and char_length(${table.url}) between 9 and 500 and ${table.url} like 'https://%'
      and coalesce(char_length(${table.errorCode}), 0) <= 40 and coalesce(char_length(${table.pageTitle}), 0) <= 200`,
    ),
  ],
);

export const FACT_STATUS_VALUES = ['pending', 'approved', 'rejected'] as const;

/** A sentence found on a researched page. Only approved facts may be given to the AI writer. */
export const researchFacts = appSchema.table(
  'research_facts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    researchId: uuid('research_id').notNull(),
    companyKey: text('company_key').notNull(),
    text: text('text').notNull(),
    sourceUrl: text('source_url').notNull(),
    retrievedAt: timestamp('retrieved_at', { withTimezone: true }).notNull(),
    status: text('status').$type<(typeof FACT_STATUS_VALUES)[number]>().notNull().default('pending'),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'research_facts_research_fk',
      columns: [table.workspaceId, table.researchId],
      foreignColumns: [companyResearch.workspaceId, companyResearch.id],
    }),
    index('research_facts_company_idx').on(table.workspaceId, table.companyKey, table.status),
    check('research_facts_status_check', inList('status', FACT_STATUS_VALUES)),
    check(
      'research_facts_text_check',
      sql`char_length(${table.text}) between 1 and 400 and char_length(${table.sourceUrl}) between 9 and 500
      and (${table.status} = 'pending') = (${table.decidedAt} is null)`,
    ),
  ],
);

export const REPLY_LABEL_VALUES = ['interested', 'negative', 'referral', 'uncertain'] as const;

/**
 * Labels on human replies (2.11). A person's label (`source = 'person'`) is
 * what counts; an AI suggestion (`source = 'suggestion'`) is shown until a
 * person confirms or corrects it. Append-only: the latest row of each source
 * applies, and every correction stays in the history. A label never sends,
 * schedules or restarts anything.
 */
export const replyLabels = appSchema.table(
  'reply_labels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    messageId: uuid('message_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    leadId: uuid('lead_id'),
    label: text('label').$type<(typeof REPLY_LABEL_VALUES)[number]>().notNull(),
    source: text('source').$type<'person' | 'suggestion'>().notNull(),
    aiTaskId: uuid('ai_task_id'),
    setBy: uuid('set_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'reply_labels_message_fk',
      columns: [table.workspaceId, table.messageId],
      foreignColumns: [mailMessages.workspaceId, mailMessages.id],
    }).onDelete('cascade'),
    index('reply_labels_message_idx').on(table.workspaceId, table.messageId, table.createdAt.desc()),
    index('reply_labels_lead_idx').on(table.workspaceId, table.leadId),
    check('reply_labels_label_check', inList('label', REPLY_LABEL_VALUES)),
    check(
      'reply_labels_source_check',
      sql`(${table.source} = 'person' and ${table.setBy} is not null) or (${table.source} = 'suggestion' and ${table.aiTaskId} is not null)`,
    ),
  ],
);

export const OUTCOME_KIND_VALUES = [
  'interested',
  'referral',
  'meeting',
  'interview',
  'offer',
  'not_interested',
  'other',
] as const;

/**
 * Outcomes a person records about a contact: interest, a referral, a meeting,
 * an interview or an offer (PRD: user-entered, never inferred). Withdrawn,
 * never deleted.
 */
export const contactOutcomes = appSchema.table(
  'contact_outcomes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    leadId: uuid('lead_id').notNull(),
    campaignId: uuid('campaign_id'),
    outcome: text('outcome').$type<(typeof OUTCOME_KIND_VALUES)[number]>().notNull(),
    note: text('note'),
    recordedBy: uuid('recorded_by').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawnBy: uuid('withdrawn_by'),
  },
  (table) => [
    foreignKey({
      name: 'contact_outcomes_lead_fk',
      columns: [table.workspaceId, table.leadId],
      foreignColumns: [leads.workspaceId, leads.id],
    }),
    foreignKey({
      name: 'contact_outcomes_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    index('contact_outcomes_lead_idx').on(table.workspaceId, table.leadId, table.recordedAt.desc()),
    index('contact_outcomes_campaign_idx').on(table.workspaceId, table.campaignId),
    check('contact_outcomes_outcome_check', inList('outcome', OUTCOME_KIND_VALUES)),
    check(
      'contact_outcomes_text_check',
      sql`coalesce(char_length(${table.note}), 0) <= 300 and (${table.withdrawnAt} is null) = (${table.withdrawnBy} is null)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// S08: hosted trial, drafting units, operator budget and one-time purchases
// ---------------------------------------------------------------------------

/**
 * One free trial per stable Google identity and one per network (TRY). The
 * identity key is the SHA-256 of the Google issuer and subject, kept for
 * good; the network key is a keyed digest (HMAC-SHA-256 with
 * TRIAL_NETWORK_KEY) of the normalized client address, erased after the
 * retention period. Both are unique, so two simultaneous requests cannot
 * create two grants. Row security shows a person only their own grant; the
 * conflict check runs in an owner-owned function that reveals no other user.
 */
export const trialGrants = appSchema.table(
  'trial_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    identityKey: text('identity_key').notNull(),
    networkKey: text('network_key'),
    networkExpiresAt: timestamp('network_expires_at', { withTimezone: true }),
    userId: uuid('user_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    units: smallint('units').notNull(),
    committedMicros: bigint('committed_micros', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({ name: 'trial_grants_user_fk', columns: [table.userId], foreignColumns: [users.id] }),
    foreignKey({ name: 'trial_grants_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    uniqueIndex('trial_grants_identity_unique').on(table.identityKey),
    uniqueIndex('trial_grants_user_unique').on(table.userId),
    uniqueIndex('trial_grants_network_unique')
      .on(table.networkKey)
      .where(sql`network_key is not null`),
    check(
      'trial_grants_keys_check',
      sql`${sha256Hex('identity_key')} and (${table.networkKey} is null or ${sha256Hex('network_key')})
      and (${table.networkKey} is null) = (${table.networkExpiresAt} is null) and ${table.units} between 1 and 100
      and ${table.committedMicros} >= 0`,
    ),
  ],
);

export const CREDIT_POOL_VALUES = ['trial', 'purchased'] as const;
export const CREDIT_ENTRY_KIND_VALUES = [
  'grant',
  'purchase',
  'reserve',
  'release',
  'consume',
  'refund',
  'freeze',
  'unfreeze',
  'dispute_loss',
] as const;

/**
 * A workspace's drafting units per pool. Changed only together with one
 * appended credit entry; the checks make a negative balance impossible and
 * the row lock serializes concurrent spending.
 */
export const creditBalances = appSchema.table(
  'credit_balances',
  {
    workspaceId: uuid('workspace_id').notNull(),
    pool: text('pool').$type<(typeof CREDIT_POOL_VALUES)[number]>().notNull(),
    available: integer('available').notNull().default(0),
    reserved: integer('reserved').notNull().default(0),
    frozen: integer('frozen').notNull().default(0),
    consumed: integer('consumed').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'credit_balances_pkey', columns: [table.workspaceId, table.pool] }),
    foreignKey({ name: 'credit_balances_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check('credit_balances_pool_check', inList('pool', CREDIT_POOL_VALUES)),
    check(
      'credit_balances_non_negative_check',
      sql`${table.available} >= 0 and ${table.reserved} >= 0 and ${table.frozen} >= 0 and ${table.consumed} >= 0`,
    ),
  ],
);

/**
 * The append-only credit ledger. Every entry has a unique key per workspace
 * (for example reserve:<task>, consume:<task>, purchase:<order>,
 * refund:<provider refund>), so a repeated request, job or payment notice
 * never applies twice. Reversals link the entry they reverse.
 */
export const creditEntries = appSchema.table(
  'credit_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    pool: text('pool').$type<(typeof CREDIT_POOL_VALUES)[number]>().notNull(),
    kind: text('kind').$type<(typeof CREDIT_ENTRY_KIND_VALUES)[number]>().notNull(),
    units: integer('units').notNull(),
    entryKey: text('entry_key').notNull(),
    aiTaskId: uuid('ai_task_id'),
    orderId: uuid('order_id'),
    reversesEntryId: uuid('reverses_entry_id'),
    availableAfter: integer('available_after').notNull(),
    reservedAfter: integer('reserved_after').notNull(),
    frozenAfter: integer('frozen_after').notNull(),
    actorUserId: uuid('actor_user_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({ name: 'credit_entries_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    uniqueIndex('credit_entries_key_unique').on(table.workspaceId, table.entryKey),
    index('credit_entries_recent_idx').on(table.workspaceId, table.createdAt.desc()),
    index('credit_entries_task_idx').on(table.workspaceId, table.aiTaskId),
    index('credit_entries_order_idx').on(table.workspaceId, table.orderId),
    check('credit_entries_pool_check', inList('pool', CREDIT_POOL_VALUES)),
    check('credit_entries_kind_check', inList('kind', CREDIT_ENTRY_KIND_VALUES)),
    check(
      'credit_entries_shape_check',
      sql`${table.units} between 1 and 100000 and char_length(${table.entryKey}) between 3 and 160
      and ${table.availableAfter} >= 0 and ${table.reservedAfter} >= 0 and ${table.frozenAfter} >= 0
      and (${table.kind} not in ('reserve', 'release', 'consume') or ${table.aiTaskId} is not null)
      and (${table.kind} not in ('purchase', 'refund', 'freeze', 'unfreeze', 'dispute_loss') or ${table.orderId} is not null)`,
    ),
  ],
);

export const PAYMENT_PROVIDER_VALUES = ['simulated', 'razorpay'] as const;
export const ORDER_STATUS_VALUES = [
  'creating',
  'pending',
  'paid',
  'failed',
  'cancelled',
  'expired',
  'refunded',
  'review',
] as const;
export const DISPUTE_STATE_VALUES = ['none', 'open', 'won', 'lost'] as const;

/**
 * One checkout for one pack, with the pack, amount and currency fixed by the
 * server when it was made. No card or bank details are ever stored. Units are
 * added only after the provider confirms a captured payment of exactly this
 * amount (never from a browser redirect).
 */
export const paymentOrders = appSchema.table(
  'payment_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    operationKey: text('operation_key').notNull(),
    packId: text('pack_id').notNull(),
    units: integer('units').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: text('currency').notNull(),
    provider: text('provider').$type<(typeof PAYMENT_PROVIDER_VALUES)[number]>().notNull(),
    environment: text('environment').$type<'test' | 'live'>().notNull(),
    merchantId: text('merchant_id'),
    providerCheckoutId: text('provider_checkout_id'),
    checkoutUrl: text('checkout_url'),
    status: text('status').$type<(typeof ORDER_STATUS_VALUES)[number]>().notNull().default('creating'),
    reviewReason: text('review_reason'),
    providerPaymentId: text('provider_payment_id'),
    receiptNumber: text('receipt_number'),
    lastAttemptFailed: boolean('last_attempt_failed').notNull().default(false),
    refundedMinor: bigint('refunded_minor', { mode: 'number' }).notNull().default(0),
    refundedUnits: integer('refunded_units').notNull().default(0),
    unrecoveredUnits: integer('unrecovered_units').notNull().default(0),
    disputeState: text('dispute_state').$type<(typeof DISPUTE_STATE_VALUES)[number]>().notNull().default('none'),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
  },
  (table) => [
    unique('payment_orders_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({ name: 'payment_orders_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    uniqueIndex('payment_orders_operation_unique').on(table.workspaceId, table.operationKey),
    uniqueIndex('payment_orders_checkout_unique')
      .on(table.provider, table.providerCheckoutId)
      .where(sql`provider_checkout_id is not null`),
    uniqueIndex('payment_orders_payment_unique')
      .on(table.provider, table.providerPaymentId)
      .where(sql`provider_payment_id is not null`),
    uniqueIndex('payment_orders_receipt_unique')
      .on(table.receiptNumber)
      .where(sql`receipt_number is not null`),
    index('payment_orders_recent_idx').on(table.workspaceId, table.createdAt.desc()),
    check('payment_orders_provider_check', inList('provider', PAYMENT_PROVIDER_VALUES)),
    check('payment_orders_status_check', inList('status', ORDER_STATUS_VALUES)),
    check('payment_orders_dispute_check', inList('dispute_state', DISPUTE_STATE_VALUES)),
    check(
      'payment_orders_shape_check',
      sql`${table.environment} in ('test', 'live') and ${table.units} between 1 and 10000
      and ${table.amountMinor} between 1 and 100000000 and ${table.currency} ~ '^[A-Z]{3}$'
      and char_length(${table.operationKey}) between 8 and 128 and char_length(${table.packId}) <= 40
      and coalesce(char_length(${table.providerCheckoutId}), 0) <= 120 and coalesce(char_length(${table.providerPaymentId}), 0) <= 120
      and coalesce(char_length(${table.checkoutUrl}), 0) <= 500 and coalesce(char_length(${table.merchantId}), 0) <= 60
      and coalesce(char_length(${table.reviewReason}), 0) <= 40 and coalesce(char_length(${table.receiptNumber}), 0) <= 40
      and ${table.refundedMinor} between 0 and ${table.amountMinor} and ${table.refundedUnits} >= 0 and ${table.unrecoveredUnits} >= 0
      and (${table.status} <> 'paid' or ${table.receiptNumber} is not null)`,
    ),
  ],
);

/**
 * Payment notices received, one row per provider event ID (unique across
 * the installation), so a repeated notice is recognised and never applied
 * twice. Only IDs and the outcome are kept, not the payload.
 */
export const paymentEvents = appSchema.table(
  'payment_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    orderId: uuid('order_id').notNull(),
    provider: text('provider').$type<(typeof PAYMENT_PROVIDER_VALUES)[number]>().notNull(),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    outcome: text('outcome').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'payment_events_order_fk',
      columns: [table.workspaceId, table.orderId],
      foreignColumns: [paymentOrders.workspaceId, paymentOrders.id],
    }),
    uniqueIndex('payment_events_event_unique').on(table.provider, table.eventId),
    index('payment_events_order_idx').on(table.workspaceId, table.orderId, table.receivedAt),
    check(
      'payment_events_text_check',
      sql`char_length(${table.eventId}) between 1 and 120 and char_length(${table.eventType}) <= 60 and char_length(${table.outcome}) <= 40`,
    ),
  ],
);

/** A refund the provider confirmed, applied once per provider refund ID. */
export const paymentRefunds = appSchema.table(
  'payment_refunds',
  {
    workspaceId: uuid('workspace_id').notNull(),
    orderId: uuid('order_id').notNull(),
    provider: text('provider').$type<(typeof PAYMENT_PROVIDER_VALUES)[number]>().notNull(),
    providerRefundId: text('provider_refund_id').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    unitsReversed: integer('units_reversed').notNull(),
    unitsUnrecovered: integer('units_unrecovered').notNull(),
    entryId: uuid('entry_id'),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'payment_refunds_pkey', columns: [table.provider, table.providerRefundId] }),
    foreignKey({
      name: 'payment_refunds_order_fk',
      columns: [table.workspaceId, table.orderId],
      foreignColumns: [paymentOrders.workspaceId, paymentOrders.id],
    }),
    index('payment_refunds_order_idx').on(table.workspaceId, table.orderId),
    check(
      'payment_refunds_shape_check',
      sql`${table.amountMinor} > 0 and ${table.unitsReversed} >= 0 and ${table.unitsUnrecovered} >= 0 and char_length(${table.providerRefundId}) <= 120`,
    ),
  ],
);

/** A dispute or chargeback on a purchase, with the units held while it is open. */
export const paymentDisputes = appSchema.table(
  'payment_disputes',
  {
    workspaceId: uuid('workspace_id').notNull(),
    orderId: uuid('order_id').notNull(),
    provider: text('provider').$type<(typeof PAYMENT_PROVIDER_VALUES)[number]>().notNull(),
    providerDisputeId: text('provider_dispute_id').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    status: text('status').$type<'reported' | 'open' | 'won' | 'lost' | 'closed'>().notNull(),
    unitsFrozen: integer('units_frozen').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'payment_disputes_pkey', columns: [table.provider, table.providerDisputeId] }),
    foreignKey({
      name: 'payment_disputes_order_fk',
      columns: [table.workspaceId, table.orderId],
      foreignColumns: [paymentOrders.workspaceId, paymentOrders.id],
    }),
    index('payment_disputes_order_idx').on(table.workspaceId, table.orderId),
    check(
      'payment_disputes_shape_check',
      sql`${table.status} in ('reported', 'open', 'won', 'lost', 'closed') and ${table.amountMinor} >= 0
      and ${table.unitsFrozen} >= 0 and char_length(${table.providerDisputeId}) <= 120`,
    ),
  ],
);

export const BUDGET_POOL_VALUES = ['trial', 'purchased'] as const;
export const BUDGET_RESERVATION_STATES = ['reserved', 'running', 'held', 'settled', 'released'] as const;

/**
 * The operator's hosted AI money (BUD), one row for the installation, in
 * micro-dollars. Trial commitments are counted when a trial is granted, so
 * the funds promised to existing trials are never spent on anything else.
 * No customer data. Only owner-owned functions read or change it; the
 * runtime role has no access (row security without a policy, privileges
 * withdrawn).
 */
export const aiBudgetTotals = appSchema.table(
  'ai_budget_totals',
  {
    id: smallint('id').primaryKey().default(1),
    trialCommittedMicros: bigint('trial_committed_micros', { mode: 'number' }).notNull().default(0),
    trialReservedMicros: bigint('trial_reserved_micros', { mode: 'number' }).notNull().default(0),
    trialSpentMicros: bigint('trial_spent_micros', { mode: 'number' }).notNull().default(0),
    paidReservedMicros: bigint('paid_reserved_micros', { mode: 'number' }).notNull().default(0),
    paidSpentMicros: bigint('paid_spent_micros', { mode: 'number' }).notNull().default(0),
    inFlight: integer('in_flight').notNull().default(0),
    trialGrants: integer('trial_grants').notNull().default(0),
    overMaxEvents: integer('over_max_events').notNull().default(0),
    paused: boolean('paused').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'ai_budget_totals_check',
      sql`${table.id} = 1 and ${table.trialCommittedMicros} >= 0 and ${table.trialReservedMicros} >= 0
      and ${table.trialSpentMicros} >= 0 and ${table.paidReservedMicros} >= 0 and ${table.paidSpentMicros} >= 0
      and ${table.inFlight} >= 0 and ${table.trialGrants} >= 0 and ${table.overMaxEvents} >= 0`,
    ),
  ],
);

/** Hosted AI money per UTC day, for the daily limit. No customer data. Owner-owned functions only. */
export const aiBudgetDays = appSchema.table(
  'ai_budget_days',
  {
    day: date('day', { mode: 'string' }).primaryKey(),
    reservedMicros: bigint('reserved_micros', { mode: 'number' }).notNull().default(0),
    spentMicros: bigint('spent_micros', { mode: 'number' }).notNull().default(0),
  },
  (table) => [check('ai_budget_days_check', sql`${table.reservedMicros} >= 0 and ${table.spentMicros} >= 0`)],
);

/**
 * The budget set aside for one hosted AI request, by task ID, so a restart
 * or a repeated job never reserves or settles twice. Actual provider cost is
 * recorded here, apart from the user's drafting units. Owner-owned functions
 * only.
 */
export const aiBudgetReservations = appSchema.table(
  'ai_budget_reservations',
  {
    taskId: uuid('task_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    userId: uuid('user_id').notNull(),
    pool: text('pool').$type<(typeof BUDGET_POOL_VALUES)[number]>().notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    reservedMicros: bigint('reserved_micros', { mode: 'number' }).notNull(),
    actualMicros: bigint('actual_micros', { mode: 'number' }),
    state: text('state').$type<(typeof BUDGET_RESERVATION_STATES)[number]>().notNull().default('reserved'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
  },
  (table) => [
    index('ai_budget_reservations_user_day_idx').on(table.userId, table.day),
    index('ai_budget_reservations_open_idx')
      .on(table.state)
      .where(sql`state in ('reserved', 'running', 'held')`),
    check('ai_budget_reservations_pool_check', inList('pool', BUDGET_POOL_VALUES)),
    check('ai_budget_reservations_state_check', inList('state', BUDGET_RESERVATION_STATES)),
    check(
      'ai_budget_reservations_amount_check',
      sql`${table.reservedMicros} > 0 and (${table.actualMicros} is null or ${table.actualMicros} >= 0)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// S09: installation holds and workspace quarantine. Row security in
// 0032_s09_operations_row_security.sql. Both are written only by operator
// commands (`ops`) with the owner or administrator connection; the runtime
// role can read them and nothing else.
// ---------------------------------------------------------------------------

export const INSTALLATION_HOLD_VALUES = ['maintenance', 'recovery'] as const;
export type InstallationHoldKind = (typeof INSTALLATION_HOLD_VALUES)[number];

/**
 * One row for the whole installation (operational, no customer data). A hold
 * pauses every outbound handoff, AI request and purchase while an upgrade
 * runs (`maintenance`) or after a restore until the operator has reconciled
 * the restored data (`recovery`). `schema_compat_floor` is the number of
 * migrations an application release must know to run against this schema, so
 * the previous compatible release can run after an additive upgrade.
 */
export const installationState = appSchema.table(
  'installation_state',
  {
    id: smallint('id').primaryKey().default(1),
    holdKind: text('hold_kind').$type<InstallationHoldKind>(),
    holdNote: text('hold_note'),
    holdSince: timestamp('hold_since', { withTimezone: true }),
    restoredBackupId: text('restored_backup_id'),
    restoredSnapshotAt: timestamp('restored_snapshot_at', { withTimezone: true }),
    schemaCompatFloor: integer('schema_compat_floor').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('installation_state_single_check', sql`${table.id} = 1`),
    check(
      'installation_state_hold_check',
      sql`(${table.holdKind} is null) = (${table.holdSince} is null) and (${table.holdKind} is null or ${inList('hold_kind', INSTALLATION_HOLD_VALUES)})`,
    ),
    check(
      'installation_state_text_check',
      sql`coalesce(char_length(${table.holdNote}), 0) <= 300 and coalesce(char_length(${table.restoredBackupId}), 0) <= 80`,
    ),
    check('installation_state_floor_check', sql`${table.schemaCompatFloor} >= 0`),
  ],
);

/**
 * An operator's quarantine of one workspace after an abuse report or a
 * resource problem: sending is stopped and new imports, exports, mailbox
 * connections, invitations, AI requests and purchases are refused, while
 * reading, editing, opt-outs and the emergency stop keep working. Released
 * once, never deleted.
 */
export const workspaceQuarantines = appSchema.table(
  'workspace_quarantines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    reason: text('reason').notNull(),
    reference: text('reference'),
    placedBy: text('placed_by').notNull(),
    placedAt: timestamp('placed_at', { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    releasedBy: text('released_by'),
    releaseNote: text('release_note'),
  },
  (table) => [
    foreignKey({
      name: 'workspace_quarantines_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    uniqueIndex('workspace_quarantines_active_unique')
      .on(table.workspaceId)
      .where(sql`released_at is null`),
    check(
      'workspace_quarantines_text_check',
      sql`char_length(${table.reason}) between 3 and 300 and coalesce(char_length(${table.reference}), 0) <= 120
      and char_length(${table.placedBy}) between 1 and 120 and coalesce(char_length(${table.releasedBy}), 0) <= 120
      and coalesce(char_length(${table.releaseNote}), 0) <= 300`,
    ),
    check(
      'workspace_quarantines_release_check',
      sql`(${table.releasedAt} is null) = (${table.releasedBy} is null) and (${table.releasedAt} is null) = (${table.releaseNote} is null)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// S10: Google Postmaster Tools (2.06). Row security in
// 0034_s10_postmaster_row_security.sql. One read-only Google authorization per
// workspace, separate from sign-in and from mailbox consent; the domains read
// are the workspace's own sending domains; statistics are Google's aggregate
// daily values, stored only for days and metrics Google returned (a missing
// row is a gap, never zero). Disconnecting deletes the connection, which
// removes its domains and statistics with it.
// ---------------------------------------------------------------------------

export const POSTMASTER_STATUS_VALUES = ['connected', 'needs_reconnect'] as const;
export const POSTMASTER_REASON_VALUES = [
  'revoked',
  'permission_missing',
  'key_unreadable',
  'connector_removed',
  'api_disabled',
] as const;
export const POSTMASTER_DOMAIN_STATE_VALUES = [
  'not_synced',
  'ok',
  'partial',
  'no_data',
  'access_denied',
  'rate_limited',
  'unavailable',
  'unexpected',
] as const;

/** A consent attempt: state, browser binding and PKCE verifier, used once within ten minutes. */
export const postmasterConnectAttempts = appSchema.table(
  'postmaster_connect_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    userId: uuid('user_id').notNull(),
    stateHash: text('state_hash').notNull().unique('postmaster_connect_attempts_state_unique'),
    bindingHash: text('binding_hash').notNull(),
    verifierSealed: bytea('verifier_sealed').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'postmaster_connect_attempts_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    foreignKey({ name: 'postmaster_connect_attempts_user_fk', columns: [table.userId], foreignColumns: [users.id] }),
    index('postmaster_connect_attempts_expiry_idx').on(table.workspaceId, table.expiresAt),
    check('postmaster_connect_attempts_state_check', sha256Hex('state_hash')),
    check('postmaster_connect_attempts_binding_check', sha256Hex('binding_hash')),
    check('postmaster_connect_attempts_redirect_check', sql`char_length(${table.redirectUri}) <= 500`),
  ],
);

/** The workspace's Postmaster Tools authorization. The refresh token is sealed and never returned. */
export const postmasterConnections = appSchema.table(
  'postmaster_connections',
  {
    workspaceId: uuid('workspace_id').primaryKey(),
    accountEmail: text('account_email').notNull(),
    /** SHA-256 of the Google account's stable subject, to tell a reconnection from another account. */
    accountSubjectHash: text('account_subject_hash').notNull(),
    grantedScopes: text('granted_scopes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    keyId: text('key_id'),
    sealed: bytea('sealed'),
    status: text('status').$type<(typeof POSTMASTER_STATUS_VALUES)[number]>().notNull().default('connected'),
    statusReason: text('status_reason').$type<(typeof POSTMASTER_REASON_VALUES)[number]>(),
    simulated: boolean('simulated').notNull().default(false),
    connectedBy: uuid('connected_by').notNull(),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    lastError: text('last_error'),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
    /** When a person last asked for a refresh, for the cooldown. */
    refreshRequestedAt: timestamp('refresh_requested_at', { withTimezone: true }),
    /** Google asked to wait until then (rate limit); no read starts before it. */
    retryAfter: timestamp('retry_after', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'postmaster_connections_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    foreignKey({ name: 'postmaster_connections_user_fk', columns: [table.connectedBy], foreignColumns: [users.id] }),
    check('postmaster_connections_status_check', inList('status', POSTMASTER_STATUS_VALUES)),
    check(
      'postmaster_connections_reason_check',
      sql`(${table.status} = 'connected') = (${table.statusReason} is null) and (${table.statusReason} is null or ${inList('status_reason', POSTMASTER_REASON_VALUES)})`,
    ),
    check(
      'postmaster_connections_secret_check',
      sql`(${table.sealed} is null) = (${table.keyId} is null) and (${table.status} <> 'connected' or ${table.sealed} is not null) and coalesce(octet_length(${table.sealed}), 0) <= 4096`,
    ),
    check('postmaster_connections_subject_check', sha256Hex('account_subject_hash')),
    check(
      'postmaster_connections_text_check',
      sql`char_length(${table.accountEmail}) between 3 and 320 and cardinality(${table.grantedScopes}) <= 10 and coalesce(char_length(${table.lastError}), 0) <= 40`,
    ),
  ],
);

/** What the last read of one sending domain found, and the newest day Google had data for. */
export const postmasterDomains = appSchema.table(
  'postmaster_domains',
  {
    workspaceId: uuid('workspace_id').notNull(),
    domain: text('domain').notNull(),
    state: text('state').$type<(typeof POSTMASTER_DOMAIN_STATE_VALUES)[number]>().notNull().default('not_synced'),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    latestReportOn: date('latest_report_on', { mode: 'string' }),
    /** Entries in Google's last answer that could not be used (malformed or out of range). */
    rejectedValues: integer('rejected_values').notNull().default(0),
    simulated: boolean('simulated').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'postmaster_domains_pkey', columns: [table.workspaceId, table.domain] }),
    foreignKey({
      name: 'postmaster_domains_connection_fk',
      columns: [table.workspaceId],
      foreignColumns: [postmasterConnections.workspaceId],
    }).onDelete('cascade'),
    check(
      'postmaster_domains_domain_check',
      sql`char_length(${table.domain}) between 3 and 253 and ${table.domain} = lower(${table.domain})`,
    ),
    check('postmaster_domains_state_check', inList('state', POSTMASTER_DOMAIN_STATE_VALUES)),
    check('postmaster_domains_rejected_check', sql`${table.rejectedValues} >= 0`),
  ],
);

/** One daily value Google reported for one metric of one domain. Rates are fractions from 0 to 1. */
export const postmasterDailyStats = appSchema.table(
  'postmaster_daily_stats',
  {
    workspaceId: uuid('workspace_id').notNull(),
    domain: text('domain').notNull(),
    reportOn: date('report_on', { mode: 'string' }).notNull(),
    metric: text('metric').notNull(),
    value: doublePrecision('value').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'postmaster_daily_stats_pkey',
      columns: [table.workspaceId, table.domain, table.reportOn, table.metric],
    }),
    foreignKey({
      name: 'postmaster_daily_stats_domain_fk',
      columns: [table.workspaceId, table.domain],
      foreignColumns: [postmasterDomains.workspaceId, postmasterDomains.domain],
    }).onDelete('cascade'),
    check('postmaster_daily_stats_metric_check', sql`${table.metric} ~ '^[a-z][a-z_]{2,60}$'`),
    check(
      'postmaster_daily_stats_value_check',
      sql`${table.value} >= 0 and (${table.metric} like '%count%' or ${table.value} <= 1)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Website attribution and website analytics (final revamp). Row security in
// 0036_website_attribution_row_security.sql. Attribution adds one aggregate
// code per sending mailbox to links of the one website a workspace owner
// names. Nothing here identifies a recipient: no pixel, no per-person token,
// no redirect. Analytics are aggregate counts read from the workspace's own
// Simple Analytics account.
// ---------------------------------------------------------------------------

export const PLAIN_TEXT_LINK_MODES = ['as_written', 'full_url'] as const;

/** The website whose links carry a mailbox code, per workspace. Off until an owner turns it on. */
export const websiteAttribution = appSchema.table(
  'website_attribution',
  {
    workspaceId: uuid('workspace_id').primaryKey(),
    enabled: boolean('enabled').notNull().default(false),
    /** Lower-case host without www., for example example.com. */
    siteHost: text('site_host').notNull(),
    /** Plain-text part: keep the text as written, or show the full link with its code. */
    plainText: text('plain_text').$type<(typeof PLAIN_TEXT_LINK_MODES)[number]>().notNull().default('as_written'),
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'website_attribution_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    check(
      'website_attribution_host_check',
      sql`char_length(${table.siteHost}) between 3 and 253 and ${table.siteHost} = lower(${table.siteHost}) and ${table.siteHost} ~ '^[a-z0-9.-]+$'`,
    ),
    check('website_attribution_plain_check', inList('plain_text', PLAIN_TEXT_LINK_MODES)),
  ],
);

/**
 * The stable code of each sending mailbox. Written once, kept when the mailbox
 * is renamed, reordered or removed, so history keeps its meaning. No foreign
 * key to mailboxes on purpose: the code outlives a removed mailbox.
 */
/**
 * Every website code a mailbox has ever used. A code stays with its first mailbox, so past visits counted under
 * it never move to another mailbox. Append-only.
 */
export const attributionCodeHistory = appSchema.table(
  'attribution_code_history',
  {
    workspaceId: uuid('workspace_id').notNull(),
    code: text('code').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    firstUsedAt: timestamp('first_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'attribution_code_history_pk', columns: [table.workspaceId, table.code] }),
    foreignKey({
      name: 'attribution_code_history_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
  ],
);

export const mailboxAttributionCodes = appSchema.table(
  'mailbox_attribution_codes',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxId: uuid('mailbox_id').notNull(),
    code: text('code').notNull(),
    /** The mailbox's domain when the code was made. */
    domain: text('domain').notNull(),
    /**
     * Mailbox-level website attribution: the mailbox's own direct HTTPS website link with exactly
     * this code as its one `ref` parameter. Null until an owner sets one up; kept when turned off.
     */
    url: text('url'),
    /** Off for every mailbox until an owner turns it on. Campaigns still choose separately. */
    enabled: boolean('enabled').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'mailbox_attribution_codes_pkey', columns: [table.workspaceId, table.mailboxId] }),
    unique('mailbox_attribution_codes_code_unique').on(table.workspaceId, table.code),
    foreignKey({
      name: 'mailbox_attribution_codes_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    check('mailbox_attribution_codes_code_check', sql`${table.code} ~ '^[a-z0-9][a-z0-9-]{0,31}$'`),
    check('mailbox_attribution_codes_domain_check', sql`char_length(${table.domain}) between 1 and 253`),
    check(
      'mailbox_attribution_codes_url_check',
      sql`${table.url} is null or (char_length(${table.url}) between 12 and 300 and ${table.url} like 'https://%' and ${table.url} like ('%?ref=' || ${table.code}))`,
    ),
    check('mailbox_attribution_codes_enabled_check', sql`not ${table.enabled} or ${table.url} is not null`),
  ],
);

export const ANALYTICS_PROVIDERS = ['simple_analytics'] as const;

/**
 * A workspace's own Simple Analytics website. The API key is sealed under the
 * external keys, bound to the workspace, and never returned.
 */
export const analyticsConnections = appSchema.table(
  'analytics_connections',
  {
    workspaceId: uuid('workspace_id').primaryKey(),
    provider: text('provider').$type<(typeof ANALYTICS_PROVIDERS)[number]>().notNull(),
    /** The website as Simple Analytics names it, for example example.com. */
    hostname: text('hostname').notNull(),
    keyId: text('key_id'),
    sealed: bytea('sealed'),
    /** Event names to read, exactly as the website records them. Empty: visits only. */
    events: text('events')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    simulated: boolean('simulated').notNull().default(false),
    /** ok, invalid_key, not_found, rate_limited, unavailable. */
    lastStatus: text('last_status'),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    syncedFrom: date('synced_from', { mode: 'string' }),
    syncedTo: date('synced_to', { mode: 'string' }),
    connectedBy: uuid('connected_by'),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'analytics_connections_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    check('analytics_connections_provider_check', inList('provider', ANALYTICS_PROVIDERS)),
    check(
      'analytics_connections_hostname_check',
      sql`char_length(${table.hostname}) between 3 and 253 and ${table.hostname} ~ '^[a-z0-9.-]+$'`,
    ),
    check('analytics_connections_events_check', sql`cardinality(${table.events}) <= 10`),
    check(
      'analytics_connections_key_check',
      sql`(${table.sealed} is null) = (${table.keyId} is null) and coalesce(octet_length(${table.sealed}), 0) <= 4096`,
    ),
    check('analytics_connections_status_check', sql`coalesce(char_length(${table.lastStatus}), 0) <= 40`),
  ],
);

/** Visits per day and code ('' is the whole website), as Simple Analytics reported them. */
export const analyticsDaily = appSchema.table(
  'analytics_daily',
  {
    workspaceId: uuid('workspace_id').notNull(),
    ref: text('ref').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    pageviews: integer('pageviews').notNull(),
    visitors: integer('visitors').notNull(),
  },
  (table) => [
    primaryKey({ name: 'analytics_daily_pkey', columns: [table.workspaceId, table.ref, table.day] }),
    foreignKey({
      name: 'analytics_daily_connection_fk',
      columns: [table.workspaceId],
      foreignColumns: [analyticsConnections.workspaceId],
    }).onDelete('cascade'),
    check('analytics_daily_counts_check', sql`${table.pageviews} >= 0 and ${table.visitors} >= 0`),
    check('analytics_daily_ref_check', sql`char_length(${table.ref}) <= 32`),
  ],
);

/** Event totals per period (7, 14 or 30 days to the sync date) and code. */
export const analyticsEvents = appSchema.table(
  'analytics_events',
  {
    workspaceId: uuid('workspace_id').notNull(),
    periodDays: smallint('period_days').notNull(),
    ref: text('ref').notNull(),
    event: text('event').notNull(),
    total: integer('total').notNull(),
  },
  (table) => [
    primaryKey({
      name: 'analytics_events_pkey',
      columns: [table.workspaceId, table.periodDays, table.ref, table.event],
    }),
    foreignKey({
      name: 'analytics_events_connection_fk',
      columns: [table.workspaceId],
      foreignColumns: [analyticsConnections.workspaceId],
    }).onDelete('cascade'),
    check('analytics_events_period_check', sql`${table.periodDays} in (7, 14, 30)`),
    check('analytics_events_total_check', sql`${table.total} >= 0`),
    check('analytics_events_name_check', sql`char_length(${table.event}) between 1 and 100`),
  ],
);

export const STRUCTURE_CATEGORY_VALUES = [
  'job',
  'product_sales',
  'service_sales',
  'freelancing',
  'networking',
  'partnerships',
  'general',
] as const;

/**
 * A workspace's own saved email structures (final revamp, round 2). The
 * predefined ones live in code and are never stored. A campaign keeps its
 * own copy, so changing or removing a saved structure never changes a
 * campaign. Removal is recorded, never deleted.
 */
export const emailStructures = appSchema.table(
  'email_structures',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    category: text('category').$type<(typeof STRUCTURE_CATEGORY_VALUES)[number]>().notNull(),
    description: text('description').notNull().default(''),
    subject: text('subject').notNull().default(''),
    body: text('body').notNull().default(''),
    signature: text('signature').notNull().default(''),
    followUps: jsonb('follow_ups').$type<{ subject: string; body: string }[]>().notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    removedBy: uuid('removed_by'),
  },
  (table) => [
    unique('email_structures_workspace_id_unique').on(table.workspaceId, table.id),
    foreignKey({
      name: 'email_structures_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    index('email_structures_workspace_idx').on(table.workspaceId, table.updatedAt.desc()),
    check('email_structures_category_check', inList('category', STRUCTURE_CATEGORY_VALUES)),
    check(
      'email_structures_text_check',
      sql`char_length(${table.name}) between 1 and 80 and char_length(${table.description}) <= 200
      and char_length(${table.subject}) <= 200 and char_length(${table.body}) <= 4000
      and char_length(${table.signature}) <= 1000 and jsonb_typeof(${table.followUps}) = 'array'
      and octet_length(${table.followUps}::text) <= 12000`,
    ),
    check('email_structures_removed_check', sql`(${table.removedAt} is null) = (${table.removedBy} is null)`),
  ],
);

/**
 * One exported batch of an External AI campaign. The people are stored in
 * order; a person's reference is the batch code and their position, so an
 * imported answer is matched by reference only and never by order or name.
 * A batch replaced by a retry is closed and refuses imports.
 */
export const campaignExternalBatches = appSchema.table(
  'campaign_external_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id').notNull(),
    campaignId: uuid('campaign_id').notNull(),
    number: integer('number').notNull(),
    code: text('code').notNull(),
    steps: text('steps').array().notNull(),
    leadIds: uuid('lead_ids').array().notNull(),
    /** What the prompt was written from (structure, follow-ups, delays), to warn when it changed. */
    settingsDigest: text('settings_digest').notNull(),
    /**
     * What the batch shared, frozen when it was prepared: the selected fields and, per person in
     * order, only the checked and formatted values that went into the prompt. Null for batches
     * prepared before snapshots existed; those are rebuilt with the original fields only.
     */
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>(),
    lastImport: jsonb('last_import').$type<Record<string, unknown>>(),
    importedAt: timestamp('imported_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('campaign_external_batches_workspace_id_unique').on(table.workspaceId, table.id),
    uniqueIndex('campaign_external_batches_number_unique').on(table.campaignId, table.number),
    uniqueIndex('campaign_external_batches_code_unique').on(table.campaignId, table.code),
    foreignKey({
      name: 'campaign_external_batches_campaign_fk',
      columns: [table.workspaceId, table.campaignId],
      foreignColumns: [campaigns.workspaceId, campaigns.id],
    }),
    check(
      'campaign_external_batches_shape_check',
      sql`${table.number} >= 1 and ${table.code} ~ '^[2-9A-HJKMNP-Z]{4}$'
      and cardinality(${table.leadIds}) between 1 and 50 and cardinality(${table.steps}) between 1 and 3
      and ${table.steps} <@ array['initial', 'follow_up_1', 'follow_up_2']::text[]
      and char_length(${table.settingsDigest}) = 64
      and (${table.lastImport} is null or octet_length(${table.lastImport}::text) <= 65536)
      and (${table.snapshot} is null or (jsonb_typeof(${table.snapshot}) = 'object'
        and octet_length(${table.snapshot}::text) <= 4194304))`,
    ),
  ],
);

/**
 * Per-mailbox warm-up ramp, keyed by the lowercased address so reconnecting a mailbox keeps it. It only
 * ever lowers that address's daily limit. Stopping a ramp deletes the row; the activity history stays.
 */
export const mailboxRamps = appSchema.table(
  'mailbox_ramps',
  {
    workspaceId: uuid('workspace_id').notNull(),
    mailboxKey: text('mailbox_key').notNull(),
    startDaily: integer('start_daily').notNull(),
    targetDaily: integer('target_daily').notNull(),
    durationDays: integer('duration_days').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    sendDays: smallint('send_days').array().notNull(),
    windowStart: integer('window_start').notNull(),
    windowEnd: integer('window_end').notNull(),
    timeZone: text('time_zone').notNull(),
    state: text('state').$type<'active' | 'paused'>().notNull(),
    progressDays: integer('progress_days').notNull().default(0),
    runningSince: timestamp('running_since', { withTimezone: true }),
    updatedBy: uuid('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'mailbox_ramps_pkey', columns: [table.workspaceId, table.mailboxKey] }),
    foreignKey({ name: 'mailbox_ramps_workspace_fk', columns: [table.workspaceId], foreignColumns: [workspaces.id] }),
    check(
      'mailbox_ramps_values_check',
      sql`${table.startDaily} between 1 and 200 and ${table.targetDaily} between ${table.startDaily} and 200
        and ${table.durationDays} between 1 and 3650 and ${table.progressDays} between 0 and ${table.durationDays} - 1
        and cardinality(${table.sendDays}) between 1 and 7 and ${table.windowStart} >= 0
        and ${table.windowEnd} <= 1440 and ${table.windowStart} < ${table.windowEnd}`,
    ),
    check(
      'mailbox_ramps_state_check',
      sql`${table.state} in ('active', 'paused') and (${table.state} = 'active') = (${table.runningSince} is not null)`,
    ),
    check(
      'mailbox_ramps_key_check',
      sql`char_length(${table.mailboxKey}) between 1 and 254 and ${table.mailboxKey} = lower(${table.mailboxKey})`,
    ),
  ],
);

/**
 * The workspace's scheduled delivery tests. Nothing is sent while the state is not 'active', and only an
 * explicit activation of the saved revision sets it. Saving any change turns it off again.
 */
export const warmupSchedules = appSchema.table(
  'warmup_schedules',
  {
    workspaceId: uuid('workspace_id').primaryKey(),
    state: text('state').$type<'off' | 'active' | 'paused'>().notNull().default('off'),
    revision: integer('revision').notNull().default(1),
    mailboxIds: uuid('mailbox_ids').array().notNull(),
    testsPerMailbox: integer('tests_per_mailbox').notNull(),
    recipientGapDays: integer('recipient_gap_days').notNull(),
    sendDays: smallint('send_days').array().notNull(),
    windowStart: integer('window_start').notNull(),
    windowEnd: integer('window_end').notNull(),
    timeZone: text('time_zone').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    activatedBy: uuid('activated_by'),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    updatedBy: uuid('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'warmup_schedules_workspace_fk',
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
    }),
    check(
      'warmup_schedules_state_check',
      sql`${table.state} in ('off', 'active', 'paused') and (${table.state} = 'off' or ${table.activatedBy} is not null)`,
    ),
    check(
      'warmup_schedules_values_check',
      sql`${table.testsPerMailbox} between 1 and 200 and ${table.recipientGapDays} between 1 and 3650
        and cardinality(${table.sendDays}) between 1 and 7 and ${table.windowStart} >= 0
        and ${table.windowEnd} <= 1440 and ${table.windowStart} < ${table.windowEnd}
        and char_length(${table.subject}) between 1 and 200 and char_length(${table.body}) between 1 and 5000`,
    ),
  ],
);
