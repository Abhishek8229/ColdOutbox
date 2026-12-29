import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { applyDecisions, exportDecisions } from '@coldoutbox/db';
import { importFile, launchWorker } from '../support/leads-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

/**
 * A refusal that stays for good replaces a weaker, removable do-not-contact
 * entry, and the one-click opt-out accepts both encodings of RFC 8058.
 */

const cluster = inject('testCluster');
const world = new OutreachWorld(cluster);

beforeAll(async () => {
  await world.start('fix-optout');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

/** Launch a two-step campaign for one person and send the first email. */
async function contacted(email: string) {
  const leadId = await world.addLead(email, { firstName: 'Ann', company: `Co ${email}` });
  const c = await world.campaign({ name: `C ${email}`, leadIds: [leadId] });
  await world.run(c.base);
  await world.sendInitial(c.id, leadId);
  const header = world.sentTo(email)[0]?.message.headers?.find((h) => h.name.toLowerCase() === 'list-unsubscribe');
  const path = new URL((header?.value ?? '').replace(/[<>]/g, '')).pathname;
  return { ...c, leadId, path };
}

async function post(path: string, contentType: string, payload: string): Promise<number> {
  const res = await world.h.app.inject({
    method: 'POST',
    url: path,
    headers: { 'content-type': contentType },
    payload,
  });
  return res.statusCode;
}
const oneClick = (path: string) => post(path, 'application/x-www-form-urlencoded', 'List-Unsubscribe=One-Click');

const manualBlock = (leadId: string) => world.ok('POST', `/leads/${leadId}/do-not-contact`, {});
const withdraw = async (leadId: string) => {
  const r = await world.call('POST', `/leads/${leadId}/do-not-contact/withdraw`, { note: 'Added by mistake' });
  return [r.status, r.body?.error?.code as string | undefined];
};

const entries = async (leadId: string) =>
  (
    await world.sql<{ reason: string; active: boolean }>(
      `select s.reason, (s.withdrawn_at is null) as active from coldoutbox.suppressions s
         join coldoutbox.leads l on l.workspace_id = s.workspace_id and l.email_hash = s.email_hash
        where l.id = $1 order by active, s.reason`,
      [leadId],
    )
  ).map((r) => `${r.reason}:${r.active ? 'active' : 'withdrawn'}`);

/** An entry as a delivery report or an import leaves it. */
const block = (leadId: string, reason: 'delivery_failure' | 'imported_refusal') =>
  world.sql(
    `insert into coldoutbox.suppressions (workspace_id, email_hash, reason)
     select workspace_id, email_hash, $2 from coldoutbox.leads where id = $1`,
    [leadId, reason],
  );

describe('one-click opt-out over an earlier entry', () => {
  it('replaces a manual block with a request that cannot be withdrawn', async () => {
    const c = await contacted('ann@manual.test');
    await manualBlock(c.leadId);
    expect(await oneClick(c.path)).toBe(200);
    expect(await entries(c.leadId)).toEqual(['manual:withdrawn', 'recipient_request:active']);
    expect(await withdraw(c.leadId)).toEqual([409, 'recipient_request']);
    // Clicking again changes nothing.
    expect(await oneClick(c.path)).toBe(200);
    expect(await entries(c.leadId)).toEqual(['manual:withdrawn', 'recipient_request:active']);
  });

  it('replaces a delivery failure block', async () => {
    const c = await contacted('bo@bounce.test');
    await block(c.leadId, 'delivery_failure');
    expect(await oneClick(c.path)).toBe(200);
    expect(await entries(c.leadId)).toEqual(['delivery_failure:withdrawn', 'recipient_request:active']);
    expect(await withdraw(c.leadId)).toEqual([409, 'recipient_request']);
  });

  it('keeps an imported refusal as it is', async () => {
    const c = await contacted('cy@imported.test');
    await block(c.leadId, 'imported_refusal');
    expect(await oneClick(c.path)).toBe(200);
    expect(await entries(c.leadId)).toEqual(['imported_refusal:active']);
  });
});

async function asAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const url = new URL(cluster.adminUrl);
  url.pathname = `/${world.database.name}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const key = async (leadId: string) => {
  const [row] = await world.sql<{ workspaceId: string; emailHash: string }>(
    `select workspace_id as "workspaceId", email_hash as "emailHash" from coldoutbox.leads where id = $1`,
    [leadId],
  );
  if (!row) throw new Error('no lead');
  return row;
};

/** Replay newer decisions, as a restore does: one transaction on the administrator's connection. */
async function replay(client: pg.Client, leadId: string, reason: string) {
  const decisions = await exportDecisions(client);
  const who = await key(leadId);
  await client.query('begin');
  const report = await applyDecisions(client, {
    ...decisions,
    suppressions: [{ ...who, reason, createdAt: decisions.exportedAt }],
  });
  await client.query('commit');
  return report.suppressionsAdded;
}

describe('decisions carried forward after a restore', () => {
  it.each([
    ['recipient_request', 'manual'],
    ['imported_refusal', 'delivery_failure'],
  ] as const)('a newer %s replaces a restored %s entry', async (newer, restored) => {
    const leadId = await world.addLead(`ed@${newer.replace('_', '-')}.test`);
    if (restored === 'manual') await manualBlock(leadId);
    else await block(leadId, restored);
    expect(await asAdmin((client) => replay(client, leadId, newer))).toBe(1);
    expect(await entries(leadId)).toEqual([`${restored}:withdrawn`, `${newer}:active`]);
    expect((await withdraw(leadId))[0]).toBe(409);
  });

  it('never weakens a permanent entry', async () => {
    const leadId = await world.addLead('fi@permanent.test');
    await world.ok('POST', `/leads/${leadId}/opt-out`, {});
    for (const reason of ['manual', 'delivery_failure', 'imported_refusal'])
      expect(await asAdmin((client) => replay(client, leadId, reason))).toBe(0);
    expect(await entries(leadId)).toEqual(['recipient_request:active']);
  });

  it('replaces a weaker entry committed while the refusal was being recorded', async () => {
    const leadId = await world.addLead('gu@race.test');
    const who = await key(leadId);
    await asAdmin(async (other) => {
      await other.query('begin');
      await other.query(
        `insert into coldoutbox.suppressions (workspace_id, email_hash, reason) values ($1, $2, 'manual')`,
        [who.workspaceId, who.emailHash],
      );
      await asAdmin(async (client) => {
        const replayed = replay(client, leadId, 'recipient_request');
        await expect
          .poll(
            async () =>
              (
                await world.sql<{ n: number }>(
                  `select count(*)::int as n from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock'`,
                )
              )[0]?.n,
            { timeout: 10_000 },
          )
          .toBeGreaterThan(0);
        await other.query('commit');
        expect(await replayed).toBe(1);
      });
    });
    expect(await entries(leadId)).toEqual(['manual:withdrawn', 'recipient_request:active']);
  });
});

describe('a refusal recorded in an imported file', () => {
  it('replaces a manual entry, so it outlasts the lead history', async () => {
    const leadId = await world.addLead('hu@late.test');
    await manualBlock(leadId);
    const worker = await launchWorker(world.database.url);
    try {
      const done = await importFile(world.owner.browser, world.owner.ws, 'Email,Not Interested\nhu@late.test,yes\n');
      expect(done).toMatchObject({ status: 'completed', summary: { suppressionsAdded: 1 } });
    } finally {
      await worker.stop(5_000);
    }
    expect(await entries(leadId)).toEqual(['manual:withdrawn', 'imported_refusal:active']);
    expect(await withdraw(leadId)).toEqual([409, 'imported_refusal']);
  });
});

describe('the multipart one-click request (RFC 8058)', () => {
  const boundary = '---FormBoundaryjWmhtjORrn';
  const type = `multipart/form-data; boundary=${boundary}`;
  const body = (name: string, value: string, mark = boundary) =>
    `--${mark}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n--${mark}--\r\n`;

  it('unsubscribes and stops the follow-up', async () => {
    const c = await contacted('iv@multipart.test');
    const followUp = await world.intent(c.id, c.leadId, 'follow_up_1');
    expect(await post(c.path, type, body('List-Unsubscribe', 'One-Click'))).toBe(200);
    expect(await world.suppressionReason('iv@multipart.test')).toBe('recipient_request');
    await world.dispatchNow(followUp.id);
    expect(world.submissions('iv@multipart.test')).toBe(1);
  });

  it('accepts a quoted boundary', async () => {
    const c = await contacted('jo@quoted.test');
    const quoted = 'multipart/form-data; charset=utf-8; boundary="a b:c"';
    expect(await post(c.path, quoted, body('List-Unsubscribe', 'One-Click', 'a b:c'))).toBe(200);
    expect(await world.suppressionReason('jo@quoted.test')).toBe('recipient_request');
  });

  it('changes nothing on a GET, a malformed body or an oversized body', async () => {
    const c = await contacted('ka@malformed.test');
    expect((await world.h.app.inject({ method: 'GET', url: c.path })).statusCode).toBe(200);
    expect(await post(c.path, type, 'List-Unsubscribe=One-Click')).toBe(400);
    expect(await post(c.path, type, body('List-Unsubscribe', 'no'))).toBe(400);
    expect(await post(c.path, type, body('List-Unsubscribe', 'One-Click').replace(`--${boundary}--`, ''))).toBe(400);
    expect(await post(c.path, 'text/plain', 'List-Unsubscribe=One-Click')).toBe(400);
    expect(await post(c.path, type, body('List-Unsubscribe', 'One-Click') + 'x'.repeat(4096))).toBe(413);
    expect(await world.suppressionReason('ka@malformed.test')).toBeNull();
  });
});
