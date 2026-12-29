import { z } from 'zod';

/**
 * API contracts for /api/v1. The API derives JSON Schema from these for request
 * validation and response serialisation (unknown fields are dropped). The web
 * app parses every response with the same schemas before using it.
 */

export const API_PREFIX = '/api/v1';

const isoDateTime = z.iso.datetime({ offset: true });

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const errorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
  }),
});
export type ErrorBody = z.infer<typeof errorBody>;

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export const liveResponse = z.object({ status: z.literal('ok') });

export const readyResponse = z.object({
  status: z.enum(['ready', 'not-ready']),
  checks: z.object({
    database: z.enum(['ok', 'unavailable']),
    migrations: z.enum(['current', 'pending', 'mismatch', 'unknown']),
  }),
});
export type ReadyResponse = z.infer<typeof readyResponse>;

// ---------------------------------------------------------------------------
// Development status (not available in production)
// ---------------------------------------------------------------------------

export const workerStates = ['online', 'stale', 'stopped', 'never-seen', 'unknown'] as const;

export const systemStatus = z.object({
  environment: z.enum(['development', 'test']),
  checkedAt: isoDateTime,
  api: z.object({
    status: z.literal('ok'),
    version: z.string(),
    nodeVersion: z.string(),
    uptimeSeconds: z.number().int().nonnegative(),
  }),
  database: z.object({
    status: z.enum(['ok', 'unavailable']),
    latencyMs: z.number().int().nonnegative().nullable(),
    serverVersion: z.string().nullable(),
  }),
  migrations: z.object({
    status: z.enum(['current', 'pending', 'mismatch', 'unknown']),
    applied: z.number().int().nonnegative().nullable(),
    expected: z.number().int().nonnegative(),
  }),
  worker: z.object({
    status: z.enum(workerStates),
    lastSeenAt: isoDateTime.nullable(),
    ageSeconds: z.number().nonnegative().nullable(),
    version: z.string().nullable(),
    staleAfterSeconds: z.number().int().positive(),
  }),
  queue: z.object({
    name: z.string(),
    status: z.enum(['ok', 'unknown']),
    waiting: z.number().int().nonnegative().nullable(),
    active: z.number().int().nonnegative().nullable(),
    completed: z.number().int().nonnegative().nullable(),
    failed: z.number().int().nonnegative().nullable(),
  }),
});
export type SystemStatus = z.infer<typeof systemStatus>;

// ---------------------------------------------------------------------------
// Synthetic diagnostic jobs (not available in production)
// ---------------------------------------------------------------------------

export const MAX_HOLD_MS = 30_000;

export const diagnosticRunRequest = z.object({
  requestKey: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  outcome: z.enum(['succeed', 'fail']).default('succeed'),
  holdMs: z.number().int().min(0).max(MAX_HOLD_MS).default(0),
});
export type DiagnosticRunRequest = z.input<typeof diagnosticRunRequest>;

export const jobStates = ['created', 'retry', 'active', 'completed', 'cancelled', 'failed'] as const;

export const diagnosticRun = z.object({
  id: z.uuid(),
  outcome: z.enum(['succeed', 'fail']),
  holdMs: z.number().int(),
  status: z.enum(['queued', 'completed']),
  effectCount: z.number().int().nonnegative(),
  requestedAt: isoDateTime,
  completedAt: isoDateTime.nullable(),
  job: z
    .object({
      state: z.enum(jobStates),
      retryCount: z.number().int().nonnegative(),
      retryLimit: z.number().int().nonnegative(),
      failureMessage: z.string().nullable(),
    })
    .nullable(),
});
export type DiagnosticRun = z.infer<typeof diagnosticRun>;

export const diagnosticRunList = z.object({ runs: z.array(diagnosticRun) });
export type DiagnosticRunList = z.infer<typeof diagnosticRunList>;

export * from './accounts.ts';
export * from './leads.ts';
export * from './mailboxes.ts';
export * from './protection.ts';
export * from './campaigns.ts';
export * from './sending.ts';
export * from './ai.ts';
export * from './results.ts';
export * from './billing.ts';
export * from './postmaster.ts';
export * from './website.ts';
export * from './writing.ts';
export * from './sending-activity.ts';
export * from './compose.ts';
export * from './warmup.ts';
