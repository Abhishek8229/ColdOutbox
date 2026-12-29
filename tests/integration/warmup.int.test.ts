/**
 * Warm-up on real PostgreSQL with the mailbox provider double: per-mailbox ramps across campaigns,
 * scheduled delivery tests to consenting recipients, and warm-up replies kept out of outreach. All
 * addresses are synthetic; the personal Gmail address exists only inside the simulator.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { conversationPage, warmupOverview } from '@coldoutbox/contracts';
import { dispatchIntent, queueScheduledTests } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld, type Member } from '../support/outreach-world.ts';

const ONE = 'one@alpha.test';
const TWO = 'two@alpha.test';
const FRIEND = 'warmup.friend@gmail.com';
const WORK = 'colleague@seed-recipient.test';

const w = new OutreachWorld(inject('testCluster'), [ONE, TWO]);
let other: Member;

const today = () => new Date().toISOString().slice(0, 10);
const everyDay = { sendDays: [1, 2, 3, 4, 5, 6, 7], windowStart: 0, windowEnd: 1440, timeZone: 'UTC' };
const overview = async (who = w.owner) => warmupOverview.parse(await w.ok('GET', '/warmup', undefined, who));
const boxView = async (email: string) => (await overview()).mailboxes.find((m) => m.email === email);
const schedule = (mailboxIds: string[]) => ({
  mailboxIds,
  testsPerMailbox: 2,
  recipientGapDays: 7,
  subject: 'Delivery check',
  body: 'This is a delivery test you agreed to.',
  ...everyDay,
});
const testIntents = () =>
  w.sql<{ id: string; status: string; reason: string | null; recipient_email: string; mailbox_id: string }>(
    `select id, status, reason, recipient_email, mailbox_id from coldoutbox.send_intents
      where kind = 'placement_test' order by recipient_email, created_at`,
  );
const activate = async () => {
  const revision = (await overview()).schedule?.revision ?? 0;
  return w.call('POST', '/warmup/schedule/activate', { revision, confirm: true });
};
/** Make one intent due now and dispatch it, leaving every reservation where it is. */
const dispatchDue = async (id: string) => {
  await w.arrange(
    `update coldoutbox.send_intents set due_at = now() where id = '${id}';
     update coldoutbox.send_schedule set due_at = now() where intent_id = '${id}'`,
  );
  return dispatchIntent(w.deps, w.owner.ws, id);
};
const conversations = async (query = '') =>
  conversationPage.parse(await w.ok('GET', `/inbox/conversations${query}`)).conversations;

beforeAll(async () => {
  await w.start('warmup');
  other = await w.signIn('warmup-other');
});
afterAll(async () => {
  await w.stop();
});

describe('per-mailbox ramp', () => {
  it('caps a mailbox across campaigns, holds on a warning, and pauses, resumes and stops', async () => {
    const ids = [w.mailbox(ONE)];
    const put = await w.call('PUT', '/warmup/ramps', {
      mailboxIds: ids,
      startDaily: 1,
      targetDaily: 5,
      durationDays: 5,
      startDate: today(),
      ...everyDay,
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(await boxView(ONE)).toMatchObject({ ramp: { status: 'ramping', day: 1, allowance: 1 } });
    expect((await boxView(TWO))?.ramp).toBeNull();

    const first = await w.addLead('nina@ramp-one.test', { firstName: 'Nina' });
    const second = await w.addLead('omar@ramp-two.test', { firstName: 'Omar' });
    const a = await w.campaign({ name: 'Ramp A', leadIds: [first], followUps: 0 });
    const b = await w.campaign({ name: 'Ramp B', leadIds: [second], followUps: 0 });
    await w.run(a.base);
    await w.run(b.base);
    expect(await dispatchDue((await w.intent(a.id, first, 'initial')).id)).toBe('accepted');
    const waiting = await w.intent(b.id, second, 'initial');
    expect(await dispatchDue(waiting.id)).toBe('rescheduled');
    expect((await w.intent(b.id, second, 'initial')).reason).toBe('limit_mailbox');
    expect((await boxView(ONE))?.sent24h).toBe(1);

    // A hold on the mailbox stops the increase until a person resumes after it is gone.
    await w.sql(
      `insert into coldoutbox.protection_holds (workspace_id, scope, target_key, reason, source)
       values ($1, 'mailbox', $2, 'provider_restriction', 'mail')`,
      [w.owner.ws, ONE],
    );
    expect((await boxView(ONE))?.ramp?.status).toBe('held');
    await w.sql(
      `update coldoutbox.protection_holds set released_at = now(), released_by = $2, release_note = 'checked' where workspace_id = $1`,
      [w.owner.ws, w.owner.userId],
    );
    const actions = (action: string, who = w.owner) =>
      w.call('POST', '/warmup/ramps/actions', { mailboxIds: ids, action }, who);
    expect((await actions('resume')).status).toBe(200);
    expect((await boxView(ONE))?.ramp).toMatchObject({ status: 'ramping', day: 1, allowance: 1 });

    const operator = await w.invite('operator', 'warmup-operator');
    expect((await actions('pause', operator)).status).toBe(200);
    expect((await boxView(ONE))?.ramp?.status).toBe('paused');
    expect((await actions('resume', operator)).status).toBe(403);
    expect((await actions('stop', operator)).status).toBe(403);
    expect((await actions('stop')).status).toBe(200);
    expect((await boxView(ONE))?.ramp).toBeNull();
    // Clean up the campaign message still waiting.
    await w.ok('POST', `${b.base}/sending/cancel`, {});
  });
});

describe('scheduled delivery tests', () => {
  it('accepts consenting personal addresses only here, and keeps lead addresses out', async () => {
    const add = (address: string, extra: object = { consent: true }) =>
      w.call('POST', '/warmup/recipients', { address, ...extra });
    expect((await add(FRIEND, {})).status).toBeGreaterThanOrEqual(400);
    expect((await add('nina@ramp-one.test')).status).toBe(422);
    expect((await add(FRIEND)).status).toBe(200);
    expect((await add(WORK)).status).toBe(200);
    // The one-off authorization without consent still refuses personal Gmail.
    expect((await w.call('POST', '/placement-tests/addresses', { address: 'someone@gmail.com' })).status).toBe(422);
  });

  it('sends nothing until activation, then once per due recipient, however often it runs', async () => {
    const config = schedule([w.mailbox(ONE), w.mailbox(TWO)]);
    expect((await w.call('PUT', '/warmup/schedule', config)).status).toBe(200);
    expect(await queueScheduledTests(w.deps)).toBe(0);
    expect((await w.call('POST', '/warmup/schedule/activate', { revision: 999, confirm: true })).status).toBe(409);
    expect((await activate()).status).toBe(200);

    const [x, y] = await Promise.all([queueScheduledTests(w.deps), queueScheduledTests(w.deps)]);
    expect(x + y).toBe(2);
    expect(await queueScheduledTests(w.deps)).toBe(0);
    const queued = await testIntents();
    expect(queued.map((i) => i.recipient_email)).toEqual([WORK, FRIEND]);

    for (const i of queued) {
      await w.arrange(`update coldoutbox.send_intents set reserved_at = now() - interval '1 hour'
        where reserved_at is not null`);
      expect(await dispatchDue(i.id)).toBe('accepted');
    }
    const [sent] = w.sentTo(FRIEND);
    expect(sent?.message.text).toContain('This is a delivery test you agreed to.');
    expect(sent?.message.text).toContain('reply "stop"');
    // The gap holds: nobody is due again, so nothing is sent to use up capacity.
    expect(await queueScheduledTests(w.deps)).toBe(0);
  });

  it('keeps replies in the Warm-up Inbox and out of the main inbox, without classifying by address', async () => {
    const lead = await w.addLead('lena@reply-lead.test', { firstName: 'Lena' });
    const c = await w.campaign({ name: 'Real outreach', leadIds: [lead], mailboxes: [ONE], followUps: 0 });
    await w.run(c.base);
    expect(await dispatchDue((await w.intent(c.id, lead, 'initial')).id)).toBe('accepted');
    // A separate, ordinary conversation with the same person who receives tests.
    const composed = await w.compose(FRIEND, ONE);
    expect(composed.status, JSON.stringify(composed.body)).toBeLessThan(300);
    const [manual] = await w.sql<{ id: string }>(`select id from coldoutbox.send_intents where kind = 'manual'`);
    await w.arrange(`update coldoutbox.send_intents set reserved_at = now() - interval '2 days'
      where reserved_at is not null`);
    expect(await dispatchDue(manual?.id ?? '')).toBe('accepted');
    await w.sync(ONE);
    await w.sync(TWO);

    const testSender = w.sentTo(FRIEND)[0];
    expect(testSender).toBeDefined();
    const mine = testSender?.from ?? ONE;
    w.reply(FRIEND, 'Real conversation answer.'); // answers the latest message: the ordinary one
    w.sim.deliver(mine, {
      from: { address: FRIEND },
      to: [testSender!.message.from],
      subject: `Re: ${testSender!.message.subject}`,
      text: 'Arrived in my inbox.',
      threadId: testSender!.message.threadId,
      inReplyTo: testSender!.message.messageIdHeader,
      references: [testSender!.message.messageIdHeader],
      date: new Date(),
    });
    w.reply('lena@reply-lead.test', 'Interested, tell me more.');
    await w.sync(ONE);
    await w.sync(TWO);

    const main = await conversations();
    const warm = await conversations('?warmup=1');
    const subjects = (list: typeof main) => list.map((x) => x.subject.replace(/^Re: /, '')).sort();
    expect(subjects(warm)).toEqual(['Delivery check', 'Delivery check']);
    expect(subjects(main)).not.toContain('Delivery check');
    expect(subjects(main)).toContain('Hello');
    expect(subjects(main)).toContain('Hello Lena');
    expect((await overview()).unreadReplies).toBeGreaterThanOrEqual(1);

    const replyNotes = await w.sql<{ n: number }>(
      `select count(*)::int as n from coldoutbox.notifications x
        join coldoutbox.mail_messages m on x.dedupe_key = 'reply:' || m.id::text
        join coldoutbox.mail_conversations c on c.id = m.conversation_id and c.warmup`,
    );
    expect(replyNotes[0]?.n).toBe(0);

    // A person can answer by hand from the Warm-up Inbox; nothing is answered automatically.
    const thread = warm.find((t) => t.unreadCount > 0);
    const reply = await w.call('POST', `/inbox/conversations/${thread?.id ?? ''}/reply`, {
      operationKey: 'op_warmup_reply_1',
      body: 'Thanks for checking.',
      confirm: true,
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    const results = await w.ok('GET', '/results');
    expect(JSON.stringify(results)).not.toContain('Delivery check');
  });

  it('records Promotions and Pending per mailbox', async () => {
    const before = (await overview()).mailboxes.reduce((n, m) => n + m.results.pending, 0);
    expect(before).toBe(2);
    const tests = await w.ok('GET', '/placement-tests');
    const saved = await w.call('POST', `/placement-tests/${String(tests.tests[0].id)}/observation`, {
      folder: 'promotions',
      testProvider: 'google_workspace',
      observedOn: today(),
      spf: 'not_checked',
      dkim: 'not_checked',
      dmarc: 'not_checked',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const after = (await overview()).mailboxes;
    expect(after.reduce((n, m) => n + m.results.promotions, 0)).toBe(1);
    expect(after.reduce((n, m) => n + m.results.pending, 0)).toBe(1);
  });

  it('cancels queued tests on pause, emergency stop and a passed window, and honours a withdrawal', async () => {
    await w.arrange(`update coldoutbox.send_intents set submitted_at = now() - interval '30 days',
      reserved_at = now() - interval '30 days', due_at = now() - interval '30 days',
      created_at = now() - interval '30 days', operation_key = operation_key || '-old' where kind = 'placement_test'`);
    // The recipient asks to stop: they are never written to again.
    const testSender = w.sentTo(FRIEND)[0];
    w.sim.deliver(testSender!.from, {
      from: { address: FRIEND },
      to: [testSender!.message.from],
      subject: `Re: ${testSender!.message.subject}`,
      text: 'stop',
      threadId: testSender!.message.threadId,
      inReplyTo: testSender!.message.messageIdHeader,
      references: [testSender!.message.messageIdHeader],
      date: new Date(),
    });
    await w.sync(testSender!.from);
    expect((await overview()).recipients.find((r) => r.address === FRIEND)?.blocked).toBe(true);
    expect(await queueScheduledTests(w.deps)).toBe(1);

    expect((await w.call('POST', '/warmup/schedule/pause')).status).toBe(200);
    const paused = (await testIntents()).filter((i) => i.status === 'scheduled');
    expect(paused).toHaveLength(0);
    expect(await queueScheduledTests(w.deps)).toBe(0);

    // Yesterday's test is cancelled, not sent late.
    expect((await activate()).status).toBe(200);
    await w.arrange(`update coldoutbox.send_intents set operation_key = operation_key || '-p'
      where kind = 'placement_test' and status = 'cancelled'`);
    expect(await queueScheduledTests(w.deps)).toBe(1);
    const late = (await testIntents()).find((i) => i.status === 'scheduled');
    await w.arrange(`update coldoutbox.send_intents set due_at = now() - interval '1 day' where id = '${late?.id}'`);
    expect(await dispatchIntent(w.deps, w.owner.ws, late?.id ?? '')).toBe('cancelled');
    expect((await testIntents()).find((i) => i.id === late?.id)?.reason).toBe('test_window_passed');

    await w.ok('POST', '/sending/stop', {});
    await w.arrange(`update coldoutbox.send_intents set operation_key = operation_key || '-s'
      where kind = 'placement_test' and status = 'cancelled'`);
    expect(await queueScheduledTests(w.deps)).toBe(0);
  });

  it('keeps another workspace out', async () => {
    const theirs = await overview(other);
    expect(theirs.recipients).toEqual([]);
    expect(theirs.schedule).toBeNull();
    const base = `/api/v1/workspaces/${w.owner.ws}`;
    expect((await w.call('GET', `${base}/warmup`, undefined, other)).status).toBe(404);
    expect((await w.call('POST', `${base}/warmup/schedule/stop`, undefined, other)).status).toBe(404);
    const foreign = await w.call('PUT', '/warmup/schedule', schedule([w.mailbox(ONE)]), other);
    expect(foreign.status).toBe(404);
  });
});
