/**
 * Releasing follow-ups held after a restore from a backup: only with evidence from the mailbox that they never
 * went out, never twice, and only through the normal worker checks. Real API, dispatch, mailbox sync and the
 * restore's recovery hold against a disposable database; the provider is the local double. Synthetic .test
 * addresses only.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { applyRecoveryHold } from '@coldoutbox/db';
import { releaseRecovery } from '../../apps/worker/src/ops/admin.ts';
import { TestBrowser } from '../support/api-harness.ts';
import { silentLogger } from '../support/db-harness.ts';
import { OutreachWorld, type Member } from '../support/outreach-world.ts';

const ONE = 'one@alpha.test';
const MICROSOFT = 'two@alpha.outlook.test';
const cluster = inject('testCluster');
const world = new OutreachWorld(cluster, [ONE, MICROSOFT]);

const databaseUrl = () => {
  const url = new URL(cluster.adminUrl);
  url.pathname = `/${world.database.name}`;
  return url.toString();
};
const opsSettings = () => ({ DATABASE_MIGRATION_URL: databaseUrl() }) as Parameters<typeof releaseRecovery>[0];

/** What `ops restore` does to the data, then `ops recovery:release`; the owner signs in again and resumes. */
async function restored() {
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    await client.query('begin');
    await applyRecoveryHold(client, { backupId: 'fix-backup', snapshotAt: new Date().toISOString() });
    await client.query('commit');
  } finally {
    await client.end();
  }
  expect(await releaseRecovery(opsSettings(), silentLogger)).toBe(true);
  const [u] = await world.sql<{ subject: string; email: string; display_name: string }>(
    'select subject, email, display_name from coldoutbox.users where id = $1',
    [world.owner.userId],
  );
  if (!u) throw new Error('owner not found');
  const browser = new TestBrowser(world.h.app);
  await browser.signIn(world.h.keys, { sub: u.subject, email: u.email, name: u.display_name, givenName: 'Owner' });
  world.owner = { ...world.owner, browser };
  await world.ok('POST', '/sending/resume', { confirm: true });
}

let seq = 0;
/** A launched person whose initial email was accepted and not yet seen in Sent, so follow-ups wait. */
async function accepted(followUps: 1 | 2 = 1, sender = ONE) {
  seq += 1;
  const email = `person${String(seq)}@co${String(seq)}.test`;
  const leadId = await world.addLead(email, { firstName: 'Ann', company: `Co ${String(seq)}` });
  const c = await world.campaign({ name: `Restore ${String(seq)}`, leadIds: [leadId], mailboxes: [sender] });
  if (followUps === 2) {
    const d = await world.ok('GET', c.base);
    const settings = structuredClone(d.settings);
    settings.sequence.followUps = 2;
    settings.sequence.followUp2 = { subject: '', body: 'One last note.', delayDays: 1 };
    await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings });
  }
  await world.run(c.base);
  const initial = (await world.intent(c.id, leadId, 'initial')).id;
  expect(await world.dispatchNow(initial)).toBe('accepted');
  const first = (await world.intent(c.id, leadId, 'follow_up_1')).id;
  const second = followUps === 2 ? (await world.intent(c.id, leadId, 'follow_up_2')).id : '';
  return { ...c, leadId, email, initial, first, second, path: `${c.base}/sending/restore-release` };
}
type Launched = Awaited<ReturnType<typeof accepted>>;

async function state(intentId: string) {
  const [row] = await world.sql<{ status: string; reason: string | null; armed: number }>(
    `select status, reason,
            (select count(*)::int from coldoutbox.send_schedule s where s.intent_id = i.id) as armed
       from coldoutbox.send_intents i where id = $1`,
    [intentId],
  );
  if (!row) throw new Error('no intent');
  return row;
}
const HELD = { status: 'held', reason: 'restored_from_backup', armed: 0 };

async function reviewOf(c: Launched, intentId: string) {
  const view = await world.ok('GET', c.path);
  const step = (view.steps as { intentId: string; releasable: boolean; reasons: string[] }[]).find(
    (s) => s.intentId === intentId,
  );
  if (!step) throw new Error('the step is not in the review');
  return step;
}

const release = (c: Launched, intentIds: string[], who?: Member) =>
  world.call('POST', c.path, { intentIds, confirm: true }, who);

/** The review refuses it with this reason, a release writes nothing and nothing more is submitted. */
async function staysHeld(c: Launched, intentId: string, reason: RegExp) {
  const before = world.submissions(c.email);
  const step = await reviewOf(c, intentId);
  expect(step.releasable).toBe(false);
  expect(step.reasons.join(' ')).toMatch(reason);
  const refused = await release(c, [intentId]);
  expect(refused.status, JSON.stringify(refused.body)).toBe(409);
  expect(await state(intentId)).toMatchObject(HELD);
  await world.dispatchNow(intentId);
  expect(world.submissions(c.email)).toBe(before);
}

/**
 * The database as it was at a backup: run `later` (what the server did afterwards, including real submissions to
 * the provider), then put the campaign's messages, the synced mail and the sync position back.
 */
async function backupThen(c: Launched, later: () => Promise<void>) {
  const [snap] = await world.sql<{
    intents: unknown;
    attempts: string[];
    messages: string[];
    sync: unknown;
    folders: unknown;
  }>(
    `select (select jsonb_agg(to_jsonb(i)) from coldoutbox.send_intents i where campaign_id = $1) as intents,
            (select coalesce(array_agg(id::text), '{}') from coldoutbox.send_attempts) as attempts,
            (select coalesce(array_agg(id::text), '{}') from coldoutbox.mail_messages) as messages,
            (select jsonb_agg(to_jsonb(s)) from coldoutbox.mailbox_sync_state s) as sync,
            (select jsonb_agg(to_jsonb(f)) from coldoutbox.mailbox_folders f) as folders`,
    [c.id],
  );
  if (!snap) throw new Error('no snapshot');
  await later();
  const quoted = (v: unknown) => `'${JSON.stringify(v).replaceAll("'", "''")}'`;
  const list = (v: string[]) => `'{${v.join(',')}}'::uuid[]`;
  await world.arrange(
    `delete from coldoutbox.send_schedule where intent_id in
       (select id from coldoutbox.send_intents where campaign_id = '${c.id}');
     delete from coldoutbox.send_intents where campaign_id = '${c.id}';
     insert into coldoutbox.send_intents
       select * from jsonb_populate_recordset(null::coldoutbox.send_intents, ${quoted(snap.intents)});
     delete from coldoutbox.send_attempts where not (id = any(${list(snap.attempts)}));
     delete from coldoutbox.mail_messages where not (id = any(${list(snap.messages)}));
     delete from coldoutbox.mailbox_sync_state;
     insert into coldoutbox.mailbox_sync_state
       select * from jsonb_populate_recordset(null::coldoutbox.mailbox_sync_state, ${quoted(snap.sync)});
     delete from coldoutbox.mailbox_folders;
     insert into coldoutbox.mailbox_folders
       select * from jsonb_populate_recordset(null::coldoutbox.mailbox_folders, ${quoted(snap.folders)})`,
  );
}

beforeAll(async () => {
  await world.start('restorerelease');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

describe('release of follow-ups held after a restore', () => {
  it('releases a confirmed unsent follow-up once, after its delay, through the worker checks', async () => {
    const c = await accepted();
    await restored();
    expect(await state(c.first)).toMatchObject(HELD);
    await world.sync(ONE);
    expect((await state(c.initial)).status).toBe('sent');
    expect(await state(c.first)).toMatchObject(HELD);
    expect(await reviewOf(c, c.first)).toMatchObject({ releasable: true, reasons: [] });

    const viewer = await world.invite('viewer', 'restore-viewer');
    expect((await release(c, [c.first], viewer)).status).toBe(403);
    expect((await world.call('GET', c.path, undefined, viewer)).status).toBe(403);
    expect((await world.call('POST', c.path, { intentIds: [c.first] })).status).toBe(422);

    const done = await release(c, [c.first]);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ released: [{ intentId: c.first, status: 'scheduled' }], already: [] });
    expect(await state(c.first)).toMatchObject({ status: 'scheduled', reason: null, armed: 1 });
    const [delay] = await world.sql<{ kept: boolean }>(
      `select f.due_at >= i.sent_at + interval '1 day' as kept
         from coldoutbox.send_intents f, coldoutbox.send_intents i where f.id = $1 and i.id = $2`,
      [c.first, c.initial],
    );
    expect(delay?.kept).toBe(true);

    expect((await release(c, [c.first])).body).toEqual({ released: [], already: [c.first] });
    const [events] = await world.sql<{ n: number }>(
      `select count(*)::int as n from coldoutbox.activity_events
        where action = 'campaign.restore_released' and subject_id = $1 and actor_user_id = $2`,
      [c.id, world.owner.userId],
    );
    expect(events?.n).toBe(1);

    await world.delayPassed(c.first);
    expect(await world.dispatchNow(c.first)).toBe('accepted');
    await world.dispatchNow(c.first);
    expect((await release(c, [c.first])).body).toEqual({ released: [], already: [c.first] });
    expect(world.submissions(c.email)).toBe(2);
  });

  it('covers a follow-up the backup had already scheduled, on the same evidence', async () => {
    const unsent = await accepted();
    await world.sync(ONE);
    expect((await state(unsent.first)).status).toBe('scheduled');
    const gone = await accepted();
    await world.sync(ONE);
    await backupThen(gone, async () => {
      await world.delayPassed(gone.first);
      expect(await world.dispatchNow(gone.first)).toBe('accepted');
    });
    await restored();
    await world.sync(ONE);
    const uncertain = { status: 'unknown', reason: 'restored_from_backup', armed: 0 };

    // Sent after the backup: the Sent copy keeps it where the restore put it.
    expect(await state(gone.first)).toMatchObject(uncertain);
    expect((await reviewOf(gone, gone.first)).reasons.join(' ')).toMatch(/may be this follow-up/);
    expect((await release(gone, [gone.first])).status).toBe(409);
    await world.dispatchNow(gone.first);
    expect(world.submissions(gone.email)).toBe(2);

    expect(await state(unsent.first)).toMatchObject(uncertain);
    await world.dispatchNow(unsent.first);
    expect(world.submissions(unsent.email)).toBe(1);
    expect(await reviewOf(unsent, unsent.first)).toMatchObject({ releasable: true, reasons: [] });
    expect((await release(unsent, [unsent.first])).status).toBe(200);
    expect(await state(unsent.first)).toMatchObject({ status: 'scheduled', reason: null, armed: 1 });
    await world.delayPassed(unsent.first);
    expect(await world.dispatchNow(unsent.first)).toBe('accepted');
    expect(world.submissions(unsent.email)).toBe(2);
  });

  it('keeps a follow-up that went out after the backup held', async () => {
    const c = await accepted();
    await backupThen(c, async () => {
      await world.sync(ONE);
      await world.delayPassed(c.first);
      expect(await world.dispatchNow(c.first)).toBe('accepted');
    });
    expect((await state(c.first)).status).toBe('waiting');
    await restored();
    await world.sync(ONE);
    expect((await state(c.initial)).status).toBe('sent');
    await staysHeld(c, c.first, /may be this follow-up/);
    expect(world.submissions(c.email)).toBe(2);
  });

  it('reads Sent again after a restore that interrupted a Microsoft folder round', async () => {
    const c = await accepted(1, MICROSOFT);
    // The backup was taken with a Sent Items round open, started after the initial email and before the follow-up.
    const [folder] = await world.sql<{ delta_link: string }>(
      `select delta_link from coldoutbox.mailbox_folders where mailbox_id = $1 and well_known = 'sentitems'`,
      [world.mailbox(MICROSOFT)],
    );
    const link = new URL(folder?.delta_link ?? '');
    const token = JSON.parse(Buffer.from(link.searchParams.get('$deltatoken') ?? '', 'base64url').toString()) as {
      startSeq: number;
    };
    const round = { ...token, since: token.startSeq, startSeq: world.sim.mailbox(MICROSOFT).seq, offset: 0 };
    const open = `${link.origin}${link.pathname}?$skiptoken=${Buffer.from(JSON.stringify(round)).toString('base64url')}`;
    await world.arrange(
      `update coldoutbox.mailbox_folders set next_link = '${open}'
        where mailbox_id = '${world.mailbox(MICROSOFT)}' and well_known = 'sentitems'`,
    );
    await backupThen(c, async () => {
      await world.sync(MICROSOFT);
      await world.delayPassed(c.first);
      expect(await world.dispatchNow(c.first)).toBe('accepted');
    });
    expect((await state(c.first)).status).toBe('waiting');
    await restored();
    await world.sync(MICROSOFT);
    expect((await state(c.initial)).status).toBe('sent');
    await staysHeld(c, c.first, /may be this follow-up/);
    expect(world.submissions(c.email)).toBe(2);
  });

  it('keeps it held while the mailbox history cannot prove it unsent', async () => {
    const c = await accepted();
    await restored();
    await staysHeld(c, c.first, /refreshed|not confirmed|Sent folder/);
    await world.sync(ONE);
    await world.arrange(`update coldoutbox.mailbox_sync_state set coverage = 'partial'`);
    await staysHeld(c, c.first, /history is incomplete/);
    await world.arrange(
      `update coldoutbox.mailbox_sync_state set coverage = 'complete', last_success_at = now() - interval '1 hour',
              last_attempt_at = now() - interval '1 hour'`,
    );
    await staysHeld(c, c.first, /refreshed/);
    await world.arrange(
      `update coldoutbox.mailbox_sync_state set last_success_at = now(), last_attempt_at = now();
       update coldoutbox.send_intents set sent_at = now() - interval '400 days' where id = '${c.initial}'`,
    );
    await staysHeld(c, c.first, /older than/);
    await world.arrange(
      `update coldoutbox.send_intents set sent_at = now() where id = '${c.initial}';
       insert into coldoutbox.send_attempts (workspace_id, intent_id, attempt_no, stop_version, outcome, finished_at)
       select workspace_id, id, 1, 0, 'unknown', now() from coldoutbox.send_intents where id = '${c.first}'`,
    );
    await staysHeld(c, c.first, /may already have taken it/);
  });

  it('keeps refused and unsubscribed recipients from being released', async () => {
    const c = await accepted();
    await restored();
    await world.sync(ONE);
    // On the list, with the step still held: the review itself refuses it.
    await world.arrange(
      `insert into coldoutbox.suppressions (workspace_id, email_hash, reason)
       select workspace_id, email_hash, 'recipient_request' from coldoutbox.send_intents where id = '${c.first}'`,
    );
    await staysHeld(c, c.first, /do.not.contact/i);
    // A reply after the restore ends the sequence: nothing is left to release.
    const replied = await accepted();
    await restored();
    await world.sync(ONE);
    world.reply(replied.email, 'Please stop writing to me.');
    await world.sync(ONE);
    expect((await state(replied.first)).status).toBe('cancelled');
    expect((await release(replied, [replied.first])).body).toEqual({ released: [], already: [replied.first] });
    await world.dispatchNow(replied.first);
    expect(world.submissions(replied.email)).toBe(1);
  });

  it('sends once when releases and the worker run at the same time', async () => {
    const c = await accepted();
    await restored();
    await world.sync(ONE);
    await world.delayPassed(c.first);
    const [a, b] = await Promise.all([release(c, [c.first]), release(c, [c.first]), world.dispatchNow(c.first)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((a.body.released as unknown[]).length + (b.body.released as unknown[]).length).toBe(1);
    await Promise.all([world.dispatchNow(c.first), world.dispatchNow(c.first), release(c, [c.first])]);
    expect((await state(c.first)).status).toBe('accepted');
    expect(world.submissions(c.email)).toBe(2);
  });

  it('releases Follow-up 2 only with Follow-up 1, and never a held initial email', async () => {
    const c = await accepted(2);
    await restored();
    await world.sync(ONE);
    const alone = await release(c, [c.second]);
    expect(alone.status).toBe(409);
    expect(JSON.stringify(alone.body)).toContain('Release the step before it too');
    expect(await state(c.second)).toMatchObject(HELD);
    const both = await release(c, [c.second, c.first]);
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(await state(c.first)).toMatchObject({ status: 'scheduled', armed: 1 });
    expect(await state(c.second)).toMatchObject({ status: 'waiting', armed: 0 });
    await world.delayPassed(c.first);
    expect(await world.dispatchNow(c.first)).toBe('accepted');
    await world.sync(ONE);
    expect(await state(c.second)).toMatchObject({ status: 'scheduled', armed: 1 });

    const unsent = await accepted();
    await world.arrange(
      `update coldoutbox.send_intents set status = 'held', reason = 'sender_hold', submitted_at = null,
              accepted_at = null, provider_message_id = null where id = '${unsent.initial}';
       delete from coldoutbox.send_attempts where intent_id = '${unsent.initial}'`,
    );
    await restored();
    await world.sync(ONE);
    await staysHeld(unsent, unsent.initial, /no conversation to check/);
    await staysHeld(unsent, unsent.first, /previous step|No earlier step/i);
  });
});
