import { z } from 'zod';

/**
 * S09 backup files and their manifests (pure helpers, unit tested).
 *
 * A backup is two files side by side in BACKUP_DIR:
 *   coldoutbox-<UTC time>-<id>.dump.age        the encrypted pg_dump archive
 *   coldoutbox-<UTC time>-<id>.manifest.json   what it holds, in plain text
 * The manifest has no secrets and no customer data: versions, role names,
 * table row counts, sizes and the SHA-256 of the encrypted file. Decisions
 * exports follow the same pattern with `decisions` in the name.
 */

export const BACKUP_PREFIX = 'coldoutbox-';

/** X25519 recipients (age1...) and the post-quantum hybrid recipients age 1.3+ makes by default (age1pq1...). */
const AGE_RECIPIENT = /^age1(?:pq1)?[02-9ac-hj-np-z]{58,4000}$/;
const AGE_IDENTITY = /AGE-SECRET-KEY-(?:PQ-)?1/i;

export function isAgeRecipient(value: string): boolean {
  return AGE_RECIPIENT.test(value);
}

/** True when text holds an age identity (a private key), which must never sit on the backup host's configuration. */
export function containsAgeIdentity(value: string): boolean {
  return AGE_IDENTITY.test(value);
}

/** Recipients from BACKUP_AGE_RECIPIENTS (comma or whitespace separated). Problems never echo a value. */
export function parseRecipients(raw: string | undefined): { recipients: string[]; problems: string[] } {
  if (!raw || raw.trim() === '') return { recipients: [], problems: [] };
  if (containsAgeIdentity(raw))
    return {
      recipients: [],
      problems: [
        'BACKUP_AGE_RECIPIENTS holds an age identity (a private key). Configure only the public recipient (age1...) here and keep the identity off this host.',
      ],
    };
  const recipients = raw
    .split(/[\s,]+/)
    .map((r) => r.trim())
    .filter(Boolean);
  const bad = recipients.filter((r) => !isAgeRecipient(r)).length;
  return {
    recipients,
    problems: bad > 0 ? [`BACKUP_AGE_RECIPIENTS: ${String(bad)} entry(ies) are not age public keys (age1...).`] : [],
  };
}

export function timestampForName(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

export function backupNames(kind: 'backup' | 'decisions', createdAt: Date, id: string) {
  const stem = `${BACKUP_PREFIX}${kind === 'decisions' ? 'decisions-' : ''}${timestampForName(createdAt)}-${id}`;
  return {
    stem,
    data: `${stem}${kind === 'decisions' ? '.json.age' : '.dump.age'}`,
    manifest: `${stem}.manifest.json`,
  };
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const backupManifest = z.object({
  kind: z.literal('coldoutbox-backup'),
  version: z.literal(1),
  id: z.string().regex(/^[0-9a-z]{8,32}$/),
  createdAt: z.string(),
  snapshotAt: z.string(),
  app: z.object({ version: z.string().max(64) }),
  database: z.object({
    name: z.string().max(63),
    serverVersion: z.string().max(64),
    owner: z.string().max(63),
    runtime: z.string().max(63),
  }),
  migrations: z.object({ applied: z.number().int().min(0), latest: z.string().nullable() }),
  format: z.literal('pg_dump-custom'),
  encryption: z.object({ tool: z.literal('age'), recipients: z.array(z.string().max(4100)).max(20) }),
  file: z.object({ name: z.string().max(200), bytes: z.number().int().min(0), sha256 }),
  tables: z.record(z.string(), z.number().int().min(0)),
  durationMs: z.number().min(0),
});
export type BackupManifest = z.infer<typeof backupManifest>;

export const decisionsManifest = z.object({
  kind: z.literal('coldoutbox-decisions'),
  version: z.literal(1),
  id: z.string().regex(/^[0-9a-z]{8,32}$/),
  createdAt: z.string(),
  counts: z.record(z.string(), z.number().int().min(0)),
  file: z.object({ name: z.string().max(200), bytes: z.number().int().min(0), sha256 }),
});
export type DecisionsManifest = z.infer<typeof decisionsManifest>;

const uuid = z.uuid();
const hash = z.string().regex(/^[0-9a-f]{64}$/);

/** The decrypted decisions file. Read from disk, so validated like any input. */
export const decisionsFile = z.object({
  kind: z.literal('coldoutbox-decisions'),
  version: z.literal(1),
  exportedAt: z.string(),
  workspaces: z.array(uuid),
  suppressions: z.array(
    z.object({
      workspaceId: uuid,
      emailHash: hash,
      reason: z.enum(['manual', 'imported_refusal', 'recipient_request', 'delivery_failure']),
      createdAt: z.string(),
    }),
  ),
  mailboxes: z.array(z.object({ workspaceId: uuid, id: uuid, status: z.string().max(40) })),
  aiCredentials: z.array(uuid),
  removedSamples: z.array(uuid),
  memberships: z.array(
    z.object({ workspaceId: uuid, userId: uuid, role: z.enum(['owner', 'operator', 'reviewer', 'viewer']) }),
  ),
  /** S10. Absent in decisions exported before S10. */
  postmasterConnections: z.array(z.object({ workspaceId: uuid, connected: z.boolean() })).optional(),
});

/**
 * Which backups to delete: keep the newest `keepMin` whatever their age, and
 * any newer than `retentionDays`; the rest go. Sorted newest first.
 */
export function selectExpired<T extends { createdAt: string }>(
  backups: readonly T[],
  options: { keepMin: number; retentionDays: number; now: Date },
): { keep: T[]; remove: T[] } {
  const sorted = [...backups].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const cutoff = options.now.getTime() - options.retentionDays * 86_400_000;
  const keep: T[] = [];
  const remove: T[] = [];
  sorted.forEach((b, index) => {
    if (index < options.keepMin || Date.parse(b.createdAt) >= cutoff) keep.push(b);
    else remove.push(b);
  });
  return { keep, remove };
}

/** Tables whose restored row count differs from the manifest. */
export function countDifferences(expected: Record<string, number>, actual: Record<string, number>): string[] {
  return Object.entries(expected)
    .filter(([table, n]) => actual[table] !== n)
    .map(([table, n]) => `${table}: expected ${String(n)}, found ${String(actual[table] ?? 'no table')}`);
}

/** Major version of a PostgreSQL server or tool version string ("18.7", "pg_dump (PostgreSQL) 18.7"). */
export function majorVersion(text: string): number | null {
  const match = /(\d+)(?:\.\d+)?/.exec(text);
  return match ? Number(match[1]) : null;
}
