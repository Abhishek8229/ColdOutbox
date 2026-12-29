/**
 * `pnpm mailbox:rotate-keys` covers every value sealed under MAILBOX_TOKEN_KEYS, in every workspace, so an old
 * key can be retired without losing any of them. Synthetic values only.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { sealingContext } from '@coldoutbox/core';
import { createKeyring } from '@coldoutbox/runtime';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test']);
const k2 = `k2:${randomBytes(32).toString('base64')}`;
let k1 = '';
let otherWorkspace = '';

beforeAll(async () => {
  await world.start('rotation');
  k1 = world.env.MAILBOX_TOKEN_KEYS ?? '';
  // A second workspace with no mailbox at all, which rotation must not miss.
  otherWorkspace = (await world.signIn('rotation-no-mailbox')).ws;
}, 180_000);

afterAll(async () => {
  await world.stop();
});

const rotate = (keys: string, ...args: string[]) =>
  promisify(execFile)(
    process.execPath,
    ['--conditions=@coldoutbox/source', 'apps/worker/src/cli/rotate-mailbox-keys.ts', ...args],
    {
      env: {
        ...process.env,
        ...world.env,
        DATABASE_URL: world.database.url,
        MAILBOX_TOKEN_KEYS: keys,
        MAILBOX_TOKEN_KEY_ID: 'k2',
        LOG_LEVEL: 'silent',
      },
    },
  );

interface Sealed {
  table: string;
  workspace: string;
  context: string;
}

describe('key rotation', () => {
  it('re-seals every store so the old key can be removed', async () => {
    const before = createKeyring(k1, 'k1');
    const ws = world.owner.ws;
    const seal = (context: string) => before.seal(`secret for ${context}`, context);
    const insert = (text: string, values: unknown[]) => world.sql(text, values);
    const stores: Sealed[] = [
      { table: 'workspace_integrations', workspace: ws, context: sealingContext.integration(ws, 'hetrixtools') },
      {
        table: 'workspace_integrations',
        workspace: otherWorkspace,
        context: sealingContext.integration(otherWorkspace, 'hetrixtools'),
      },
      { table: 'analytics_connections', workspace: ws, context: sealingContext.integration(ws, 'simple_analytics') },
      { table: 'ai_credentials', workspace: ws, context: sealingContext.aiCredential(ws, 'wiro') },
      {
        table: 'postmaster_connections',
        workspace: otherWorkspace,
        context: sealingContext.postmaster(otherWorkspace),
      },
    ];
    for (const s of stores) {
      if (s.table === 'workspace_integrations')
        await insert(
          `insert into coldoutbox.workspace_integrations (workspace_id, provider, key_id, sealed) values ($1, 'hetrixtools', 'k1', $2)`,
          [s.workspace, seal(s.context)],
        );
      else if (s.table === 'analytics_connections')
        await insert(
          `insert into coldoutbox.analytics_connections (workspace_id, provider, hostname, key_id, sealed)
           values ($1, 'simple_analytics', 'portfolio.example', 'k1', $2)`,
          [s.workspace, seal(s.context)],
        );
      else if (s.table === 'ai_credentials')
        await insert(
          `insert into coldoutbox.ai_credentials (workspace_id, provider, key_id, sealed, hint) values ($1, 'wiro', 'k1', $2, 'abcd')`,
          [s.workspace, seal(s.context)],
        );
      else
        await insert(
          `insert into coldoutbox.postmaster_connections
             (workspace_id, account_email, account_subject_hash, granted_scopes, key_id, sealed, simulated, connected_by)
           values ($1, 'owner@alpha.test', repeat('a', 64), '{}', 'k1', $2, true, $3)`,
          [s.workspace, seal(s.context), world.owner.userId],
        );
    }

    const both = `${k1},${k2}`;
    const done = await rotate(both);
    expect(done.stdout).toContain('key k1: 0 values');
    expect(done.stdout).toContain('key k2: 6 values (current)');

    // With the old key removed, every value opens under the new one.
    const after = createKeyring(k2, 'k2');
    for (const s of stores) {
      const [row] = await world.sql<{ sealed: Buffer }>(
        `select sealed from coldoutbox.${s.table} where workspace_id = $1`,
        [s.workspace],
      );
      expect(after.openText(row?.sealed ?? Buffer.alloc(0), s.context)).toBe(`secret for ${s.context}`);
    }
    const [credential] = await world.sql<{ sealed: Buffer; mailbox_id: string }>(
      `select sealed, mailbox_id from coldoutbox.mailbox_credentials where workspace_id = $1`,
      [ws],
    );
    expect(() =>
      after.openText(
        credential?.sealed ?? Buffer.alloc(0),
        sealingContext.credential(ws, credential?.mailbox_id ?? ''),
      ),
    ).not.toThrow();
    const check = await rotate(k2, '--check');
    expect(check.stdout).not.toContain('does not have');
  });
});
