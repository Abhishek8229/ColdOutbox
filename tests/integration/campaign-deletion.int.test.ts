/**
 * Deleting a campaign, on real PostgreSQL with synthetic data: the typed
 * confirmation is required; pending steps of a sending campaign are cancelled
 * and its sending state becomes cancelled; the campaign disappears from every
 * list and lookup; leads, lists, sent history and do-not-contact entries stay;
 * another workspace cannot delete it.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { campaignDetail, campaignList } from '@coldoutbox/contracts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
type Who = { browser: TestBrowser; ws: string; userId: string };
let owner: Who;
let other: Who;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const ws = (path: string, who = owner) => `/api/v1/workspaces/${who.ws}${path}`;

async function signIn(label: string): Promise<Who> {
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url);
  owner = await signIn('delete-owner');
  other = await signIn('delete-other');
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('deleting a campaign', () => {
  it('cancels pending sends, hides the campaign and keeps leads, lists, history and opt-outs', async () => {
    const list = await call('POST', ws('/lists'), { name: 'Keep me', description: null });
    const listId = list.json<{ id: string }>().id;
    const ids: string[] = [];
    for (const email of ['ann@keep.example', 'bea@keep.example']) {
      const res = await call('POST', ws('/leads'), { email, fields: { firstName: 'X' } });
      ids.push(res.json<{ id: string }>().id);
      await call('PUT', ws(`/leads/${ids.at(-1) ?? ''}/lists/${listId}`));
    }
    expect((await call('POST', ws(`/leads/${ids[1] ?? ''}/do-not-contact`), {})).statusCode).toBe(200);
    const c = campaignDetail.parse((await call('POST', ws('/campaigns'), { name: 'To delete' })).json());
    await call('POST', ws(`/campaigns/${c.id}/audience`), { expectedRevision: c.revision, addLeadIds: [ids[0]] });
    const [box] = await admin<{ id: string }>(
      `insert into coldoutbox.mailboxes (workspace_id, provider, provider_account_id, email, domain, connected_by, simulated)
       values ($1, 'google', 'me@send.test', 'me@send.test', 'send.test', $2, true) returning id`,
      [owner.ws, owner.userId],
    );
    const [lead] = await admin<{ email_hash: string }>('select email_hash from coldoutbox.leads where id = $1', [
      ids[0],
    ]);
    // A sending campaign: one message already sent and one follow-up still scheduled.
    await admin(`update coldoutbox.campaigns set run_state = 'running', launched_at = now() where id = $1`, [c.id]);
    for (const [step, status] of [
      ['initial', 'sent'],
      ['follow_up_1', 'scheduled'],
    ] as const)
      await admin(
        `insert into coldoutbox.send_intents (workspace_id, kind, campaign_id, lead_id, step, mailbox_id, sender_email,
           sender_domain, recipient_email, email_hash, subject, body, fingerprint, status, sent_at)
         values ($1, 'campaign', $2, $3, $4, $5, 'me@send.test', 'send.test', 'ann@keep.example', $6, 'Hi', 'Hi',
           repeat('a', 64), $7, case when $7 = 'sent' then now() else null end)`,
        [owner.ws, c.id, ids[0], step, box?.id, lead?.email_hash, status],
      );
    const fresh = campaignDetail.parse((await call('GET', ws(`/campaigns/${c.id}`))).json());

    // The typed word is required, and checked on the server.
    const unconfirmed = await call('POST', ws(`/campaigns/${c.id}/delete`), {
      expectedRevision: fresh.revision,
      confirm: 'yes',
    });
    expect(unconfirmed.statusCode).toBe(422);
    // Another workspace cannot delete it.
    const foreign = await call(
      'POST',
      `/api/v1/workspaces/${other.ws}/campaigns/${c.id}/delete`,
      { expectedRevision: fresh.revision, confirm: 'delete' },
      other,
    );
    expect(foreign.statusCode).toBe(404);

    const deleted = await call('POST', ws(`/campaigns/${c.id}/delete`), {
      expectedRevision: fresh.revision,
      confirm: 'delete',
    });
    expect(deleted.statusCode, deleted.body).toBe(204);

    const intents = await admin<{ step: string; status: string; reason: string | null }>(
      'select step, status, reason from coldoutbox.send_intents where campaign_id = $1 order by step',
      [c.id],
    );
    expect(intents).toEqual([
      { step: 'follow_up_1', status: 'cancelled', reason: 'campaign_cancelled' },
      { step: 'initial', status: 'sent', reason: null },
    ]);
    const [row] = await admin<{ run_state: string; status: string; deleted: boolean }>(
      'select run_state, status, deleted_at is not null as deleted from coldoutbox.campaigns where id = $1',
      [c.id],
    );
    expect(row).toEqual({ run_state: 'cancelled', status: 'archived', deleted: true });
    expect(
      (
        await admin<{ n: number }>('select count(*)::int as n from coldoutbox.send_schedule where workspace_id = $1', [
          owner.ws,
        ])
      )[0]?.n,
    ).toBe(0);

    // Gone from lists and lookups.
    const campaigns = campaignList.parse((await call('GET', ws('/campaigns'))).json());
    expect([...campaigns.campaigns, ...campaigns.archived].map((x) => x.id)).not.toContain(c.id);
    expect((await call('GET', ws(`/campaigns/${c.id}`))).statusCode).toBe(404);
    expect(
      (await call('POST', ws(`/campaigns/${c.id}/delete`), { expectedRevision: fresh.revision, confirm: 'delete' }))
        .statusCode,
    ).toBe(404);

    // Kept: leads, list membership, the sent message and the do-not-contact entry.
    const kept = await admin<{ leads: number; members: number; sent: number; dnc: number }>(
      `select (select count(*)::int from coldoutbox.leads where workspace_id = $1) as leads,
              (select count(*)::int from coldoutbox.list_members where workspace_id = $1) as members,
              (select count(*)::int from coldoutbox.send_intents where workspace_id = $1 and status = 'sent') as sent,
              (select count(*)::int from coldoutbox.suppressions where workspace_id = $1 and withdrawn_at is null) as dnc`,
      [owner.ws],
    );
    expect(kept[0]).toEqual({ leads: 2, members: 2, sent: 1, dnc: 1 });
  });
});
