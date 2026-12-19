import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { Database } from './client.ts';
import { serviceHeartbeats, type Service } from './schema.ts';

/**
 * Worker liveness. The worker has no public listener, so it proves it is alive
 * by writing a heartbeat row. Times come from the database clock so that the
 * API and worker agree even when their own clocks drift.
 */

export interface HeartbeatIdentity {
  instanceId: string;
  service: Service;
  version: string;
}

export async function recordHeartbeat(db: Database, identity: HeartbeatIdentity): Promise<void> {
  await db
    .insert(serviceHeartbeats)
    .values({ ...identity, startedAt: sql`now()`, lastSeenAt: sql`now()` })
    .onConflictDoUpdate({ target: serviceHeartbeats.instanceId, set: { lastSeenAt: sql`now()`, stoppedAt: null } });
}

export async function markStopped(db: Database, instanceId: string): Promise<void> {
  await db
    .update(serviceHeartbeats)
    .set({ stoppedAt: sql`now()`, lastSeenAt: sql`now()` })
    .where(eq(serviceHeartbeats.instanceId, instanceId));
}

/** Remove heartbeat rows of instances that have been silent for `days`. */
export async function pruneHeartbeats(db: Database, days: number): Promise<number> {
  const removed = await db
    .delete(serviceHeartbeats)
    .where(lt(serviceHeartbeats.lastSeenAt, sql`now() - make_interval(days => ${days})`))
    .returning({ id: serviceHeartbeats.instanceId });
  return removed.length;
}

export interface HeartbeatSnapshot {
  instanceId: string;
  version: string;
  startedAt: Date;
  lastSeenAt: Date;
  stoppedAt: Date | null;
  /** Seconds since the last heartbeat, measured by the database clock. */
  ageSeconds: number;
}

export async function latestHeartbeat(db: Database, service: Service): Promise<HeartbeatSnapshot | null> {
  const rows = await db
    .select({
      instanceId: serviceHeartbeats.instanceId,
      version: serviceHeartbeats.version,
      startedAt: serviceHeartbeats.startedAt,
      lastSeenAt: serviceHeartbeats.lastSeenAt,
      stoppedAt: serviceHeartbeats.stoppedAt,
      ageSeconds: sql<string>`extract(epoch from (now() - ${serviceHeartbeats.lastSeenAt}))`,
    })
    .from(serviceHeartbeats)
    .where(and(eq(serviceHeartbeats.service, service)))
    .orderBy(desc(serviceHeartbeats.lastSeenAt))
    .limit(1);
  const row = rows[0];
  return row ? { ...row, ageSeconds: Math.max(0, Number(row.ageSeconds)) } : null;
}

export type WorkerState = 'online' | 'stale' | 'stopped' | 'never-seen';

/**
 * Pure classification. A heartbeat older than `staleAfterSeconds` without a
 * recorded clean stop means the worker may have crashed or lost the database.
 */
export function classifyWorker(snapshot: HeartbeatSnapshot | null, staleAfterSeconds: number): WorkerState {
  if (snapshot === null) return 'never-seen';
  if (snapshot.stoppedAt !== null) return 'stopped';
  return snapshot.ageSeconds <= staleAfterSeconds ? 'online' : 'stale';
}
