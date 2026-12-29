/**
 * `pnpm mailbox:rotate-keys`: re-seal every value stored under MAILBOX_TOKEN_KEYS (mailbox authorizations,
 * message bodies, blocklist, AI, Postmaster Tools and website analytics credentials) under the current key
 * (MAILBOX_TOKEN_KEY_ID), then report how many values each key still protects. Run it after adding a new key
 * and making it current; remove an old key from MAILBOX_TOKEN_KEYS only when the report shows nothing left
 * under it. Consent screens opened before the change may need to be started again. `--check` reports without
 * changing.
 *
 * Uses the worker's configuration and the runtime database role. Reads the list of all workspaces through the
 * scheduler context, then works in each workspace's own context.
 */
import { sealingContext } from '@coldoutbox/core';
import {
  allWorkspaceIds,
  createDatabase,
  createPool,
  resealWorkspace,
  sealedKeyCounts,
  withDbContext,
  type SealedValueContext,
} from '@coldoutbox/db';
import { createLogger, mailboxSettings } from '@coldoutbox/runtime';
import { loadWorkerConfig } from '../config.ts';

const check = process.argv.includes('--check');
const config = loadWorkerConfig(process.env);
const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL, version: config.COLDOUTBOX_VERSION });
const keyring = mailboxSettings(config).keyring;
if (!keyring) {
  console.error('Mailbox connections are off (MAILBOX_PROVIDERS and MAILBOX_TOKEN_KEYS): nothing to rotate.');
  process.exit(1);
}
const pool = createPool({
  connectionString: config.DATABASE_URL,
  max: 2,
  applicationName: 'coldoutbox-rotate',
  logger,
});
const db = createDatabase(pool);
try {
  const workspaces = await withDbContext(db, { scheduler: 'on' }, (tx) => allWorkspaceIds(tx));
  let changed = 0;
  let failed = 0;
  const totals = new Map<string, number>();
  const old = keyring.ids.filter((id) => id !== keyring.currentId);
  const context = (workspaceId: string, c: SealedValueContext): string => {
    switch (c.kind) {
      case 'credential':
        return sealingContext.credential(workspaceId, c.ref);
      case 'body':
        return sealingContext.body(workspaceId, c.ref, c.providerMessageId ?? '');
      case 'integration':
      case 'analytics':
        return sealingContext.integration(workspaceId, c.ref);
      case 'ai':
        return sealingContext.aiCredential(workspaceId, c.ref);
      case 'postmaster':
        return sealingContext.postmaster(workspaceId);
    }
  };
  for (const workspaceId of workspaces) {
    if (!check) {
      const result = await withDbContext(db, { workspaceId }, (tx) =>
        resealWorkspace(tx, workspaceId, keyring.currentId, old, (sealed, c) => {
          try {
            return keyring.seal(keyring.open(sealed, context(workspaceId, c)), context(workspaceId, c));
          } catch {
            // Damaged or bound to another row: left as it is and reported.
            return null;
          }
        }),
      );
      changed += result.changed;
      failed += result.failed;
    }
    const counts = await withDbContext(db, { workspaceId }, (tx) => sealedKeyCounts(tx, workspaceId));
    for (const [key, n] of counts) totals.set(key, (totals.get(key) ?? 0) + n);
  }
  console.log(
    check
      ? `Checked ${String(workspaces.length)} workspaces.`
      : `Re-sealed ${String(changed)} values in ${String(workspaces.length)} workspaces.`,
  );
  if (failed > 0) console.log(`  ${String(failed)} values could not be opened and were left unchanged.`);
  for (const id of keyring.ids) {
    console.log(`  key ${id}: ${String(totals.get(id) ?? 0)} values${id === keyring.currentId ? ' (current)' : ''}`);
  }
  const unknown = [...totals.keys()].filter((k) => !keyring.ids.includes(k));
  if (unknown.length > 0) {
    console.log(
      `  values under keys this server does not have: ${unknown.join(', ')} (those mailboxes must reconnect)`,
    );
  }
  if (failed > 0) process.exitCode = 2;
} finally {
  await pool.end();
}
