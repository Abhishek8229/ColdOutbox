import { sql } from 'drizzle-orm';
import { check, index, integer, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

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
