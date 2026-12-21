/**
 * `pnpm mailbox:rotate-keys`: re-seal stored mailbox authorizations and
 * message bodies under the current key (MAILBOX_TOKEN_KEY_ID), then report
 * how many values each key still protects. Run it after adding a new key and
 * making it current; remove an old key from MAILBOX_TOKEN_KEYS only when the
 * report shows nothing left under it. `--check` reports without changing.
 *
 * Uses the worker's configuration and the runtime database role. Reads the
 * list of workspaces with mailboxes through the scheduler context, then works
 * in each workspace's own context.
 */
import { sealingContext } from '@coldoutbox/core';
import {
  createDatabase,
  createPool,
  resealWorkspace,
  scheduledWorkspaces,
  sealedKeyCounts,
  withDbContext,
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
  const workspaces = await withDbContext(db, { scheduler: 'on' }, (tx) => scheduledWorkspaces(tx));
  let changed = 0;
  const totals = new Map<string, number>();
  for (const workspaceId of workspaces) {
    if (!check) {
      for (;;) {
        const n = await withDbContext(db, { workspaceId }, (tx) =>
          resealWorkspace(
            tx,
            workspaceId,
            keyring.currentId,
            (sealed, c) =>
              keyring.seal(
                keyring.open(
                  sealed,
                  c.kind === 'credential'
                    ? sealingContext.credential(workspaceId, c.mailboxId)
                    : sealingContext.body(workspaceId, c.mailboxId, c.providerMessageId ?? ''),
                ),
                c.kind === 'credential'
                  ? sealingContext.credential(workspaceId, c.mailboxId)
                  : sealingContext.body(workspaceId, c.mailboxId, c.providerMessageId ?? ''),
              ),
            500,
          ),
        );
        changed += n;
        if (n === 0) break;
      }
    }
    const counts = await withDbContext(db, { workspaceId }, (tx) => sealedKeyCounts(tx, workspaceId));
    for (const [key, n] of counts) totals.set(key, (totals.get(key) ?? 0) + n);
  }
  console.log(
    `${check ? 'Checked' : 'Re-sealed'} ${String(check ? 0 : changed)} values in ${String(workspaces.length)} workspaces.`,
  );
  for (const id of keyring.ids)
    console.log(`  key ${id}: ${String(totals.get(id) ?? 0)} values${id === keyring.currentId ? ' (current)' : ''}`);
  const unknown = [...totals.keys()].filter((k) => !keyring.ids.includes(k));
  if (unknown.length > 0) {
    console.log(
      `  values under keys this server does not have: ${unknown.join(', ')} (those mailboxes must reconnect)`,
    );
  }
} finally {
  await pool.end();
}
