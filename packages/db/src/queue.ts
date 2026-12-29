import { PgBoss, type JobWithMetadata, type Queue } from 'pg-boss';
import type { Logger } from '@coldoutbox/runtime';

/**
 * The PostgreSQL-backed job queue. pg-boss keeps its tables in its own schema.
 * Only `db:migrate` installs or upgrades that schema; the API and worker run
 * with `migrate: false` under the runtime role. Jobs carry record IDs only,
 * never raw files, tokens or message content.
 */

export const QUEUE_SCHEMA = 'pgboss';

export const DIAGNOSTIC_QUEUE = 'diagnostic-run';

export interface DiagnosticJobData {
  runId: string;
}

/** Checks the email domains of one workspace's leads (S02, 1.19 and 1.20). */
export const DOMAIN_CHECK_QUEUE = 'domain-checks';

export interface DomainCheckJobData {
  workspaceId: string;
}

/** Runs one confirmed import (S02). The job carries IDs only; the rows are read from import_rows. */
export const LEAD_IMPORT_QUEUE = 'lead-import';
export const LEAD_IMPORT_RETRY_LIMIT = 2;

export interface LeadImportJobData {
  workspaceId: string;
  importId: string;
}

/** Syncs one mailbox (S03). The job carries IDs only; credentials are read and opened inside it. */
export const MAILBOX_SYNC_QUEUE = 'mailbox-sync';

export interface MailboxSyncJobData {
  workspaceId: string;
  mailboxId: string;
}

/** Checks one workspace's sending domains: SPF, DKIM, DMARC and MX (S04, 1.03). */
export const SENDER_DOMAIN_QUEUE = 'sender-domain-health';

/** Reads one workspace's HetrixTools blacklist monitor results (S04, 2.05). */
export const BLOCKLIST_QUEUE = 'blocklist-refresh';

export interface WorkspaceJobData {
  workspaceId: string;
}

/** S07: one AI request (a draft or a reply label suggestion). IDs only; the prompt is built inside the job. */
export const AI_TASK_QUEUE = 'ai-task';

export interface AiTaskJobData {
  workspaceId: string;
  taskId: string;
}

/** S07: reads one public company page a person named. IDs only. */
export const RESEARCH_QUEUE = 'company-research';

export interface ResearchJobData {
  workspaceId: string;
  researchId: string;
}

/** S10: reads one workspace's Google Postmaster Tools statistics. Workspace ID only; the authorization is opened inside. */
export const POSTMASTER_QUEUE = 'postmaster-sync';

/** Every queue the application uses. Created and updated by db:migrate. */
export const QUEUE_DEFINITIONS: readonly Queue[] = [
  {
    name: MAILBOX_SYNC_QUEUE,
    // One waiting and one running job per mailbox (singletonKey = mailbox ID). A lease in
    // mailbox_sync_state also keeps two workers from syncing one mailbox at once.
    policy: 'stately',
    // Provider problems are handled inside the job and rescheduled with backoff; a retry
    // here only covers a crash, and resumes from the last saved position.
    retryLimit: 2,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 300,
    heartbeatSeconds: 30,
  },
  {
    name: DOMAIN_CHECK_QUEUE,
    // One waiting and one running job per workspace (singletonKey = workspace ID).
    policy: 'stately',
    retryLimit: 3,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 300,
    heartbeatSeconds: 30,
  },
  {
    name: SENDER_DOMAIN_QUEUE,
    // One waiting and one running check per workspace (singletonKey = workspace ID).
    policy: 'stately',
    retryLimit: 2,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 300,
    heartbeatSeconds: 30,
  },
  {
    name: BLOCKLIST_QUEUE,
    // One waiting and one running read per workspace. HetrixTools limits API calls per minute.
    policy: 'stately',
    retryLimit: 2,
    retryDelay: 120,
    retryBackoff: true,
    expireInSeconds: 300,
    heartbeatSeconds: 30,
  },
  {
    name: POSTMASTER_QUEUE,
    // One waiting and one running read per workspace (singletonKey = workspace ID). Provider errors are
    // recorded inside the job and never retried there; a retry here only covers a crash.
    policy: 'stately',
    retryLimit: 1,
    retryDelay: 120,
    retryBackoff: true,
    expireInSeconds: 600,
    heartbeatSeconds: 30,
  },
  {
    name: LEAD_IMPORT_QUEUE,
    policy: 'standard',
    // An import is all-or-nothing, so a retry after a crash starts from a clean state.
    retryLimit: LEAD_IMPORT_RETRY_LIMIT,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 900,
    heartbeatSeconds: 30,
  },
  {
    name: DIAGNOSTIC_QUEUE,
    policy: 'standard',
    retryLimit: 2,
    retryDelay: 1,
    retryBackoff: false,
    expireInSeconds: 60,
    heartbeatSeconds: 10,
  },
  {
    name: AI_TASK_QUEUE,
    policy: 'standard',
    // A retry after a crash never resubmits: the task's committed state says whether the
    // provider may have been called, and an unclear one becomes "unknown".
    retryLimit: 2,
    retryDelay: 10,
    retryBackoff: true,
    expireInSeconds: 300,
    heartbeatSeconds: 30,
  },
  {
    name: RESEARCH_QUEUE,
    policy: 'standard',
    retryLimit: 1,
    retryDelay: 30,
    retryBackoff: false,
    expireInSeconds: 120,
    heartbeatSeconds: 30,
  },
];

export type BossRole = 'api' | 'worker' | 'migrate';

export interface BossOptions {
  connectionString: string;
  role: BossRole;
  logger: Logger;
  max?: number;
  /** How often the worker's supervisor recovers expired or stalled jobs (also sets the supervise interval). */
  monitorIntervalSeconds?: number;
}

export function createBoss(options: BossOptions): PgBoss {
  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema: QUEUE_SCHEMA,
    application_name: `coldoutbox-${options.role}`,
    max: options.max ?? 4,
    migrate: options.role === 'migrate',
    // Only the worker runs maintenance and stalled-job recovery.
    supervise: options.role === 'worker',
    schedule: false,
    registerInstance: options.role === 'worker',
    instanceName: `coldoutbox-${options.role}`,
    // The supervise timer drives stalled-job recovery, so it follows the monitor interval.
    ...(options.monitorIntervalSeconds
      ? {
          monitorIntervalSeconds: options.monitorIntervalSeconds,
          superviseIntervalSeconds: options.monitorIntervalSeconds,
        }
      : {}),
    openTelemetry: { enabled: false },
  });
  boss.on('error', (err: unknown) => {
    options.logger.error({ err }, 'job queue error');
  });
  boss.on('warning', (warning: unknown) => {
    options.logger.warn({ warning }, 'job queue warning');
  });
  return boss;
}

/**
 * Create missing queues and bring existing ones in line with QUEUE_DEFINITIONS.
 * Policy and partitioning cannot change in place, so a mismatch stops the
 * migration instead of being ignored.
 */
export async function ensureQueues(boss: PgBoss): Promise<void> {
  for (const definition of QUEUE_DEFINITIONS) {
    const { name, policy, partition, ...rest } = definition;
    const existing = await boss.getQueue(name);
    if (existing === null) {
      await boss.createQueue(name, definition);
      continue;
    }
    if ((policy ?? 'standard') !== existing.policy || Boolean(partition) !== Boolean(existing.partition)) {
      throw new Error(
        `Queue ${name} exists with policy ${String(existing.policy)} and partition ${String(Boolean(existing.partition))}, which this release cannot change in place.`,
      );
    }
    await boss.updateQueue(name, rest);
  }
}

/** One job by ID with its state and metadata, or null when it does not exist. */
export async function findJob<T = object>(boss: PgBoss, queue: string, id: string): Promise<JobWithMetadata<T> | null> {
  const [job] = await boss.findJobs<T>(queue, { id, limit: 1 });
  return job ?? null;
}
