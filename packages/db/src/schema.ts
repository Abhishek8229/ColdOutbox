import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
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
      sql`${table.subjectType} in ('workspace', 'invitation', 'member', 'import', 'lead', 'leads', 'tag', 'source', 'list', 'stage', 'view')`,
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
    check('leads_priority_check', sql`${table.priority} between 0 and 3`),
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

export const SUPPRESSION_REASONS = ['manual', 'imported_refusal'] as const;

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
      sql`(${table.withdrawnAt} is null) = (${table.withdrawnBy} is null) and (${table.withdrawnAt} is null or ${table.reason} = 'manual')`,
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
