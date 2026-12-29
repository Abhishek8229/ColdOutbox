/**
 * A follow-up never goes before its delay after the previous email, to the millisecond: not after a
 * campaign pause and resume, not after the end date is extended, and not from an early time already on
 * record, which the worker refuses at dispatch. Real API, dispatch and sync against the local provider
 * double; synthetic .test addresses only. The worker's clock is injected and recorded times are arranged.
 * Follow-up 1 waits one day in a fixed-offset zone, so it is eligible exactly DAY after the initial email.
 */
import { claimDueIntentToken, withDbContext } from '@coldoutbox/db';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test']);
beforeAll(async () => {
  await world.start('fix-delay');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A fixed-offset zone where it is about noon now, so the hours used here are never near a window edge. */
const OFFSET = 12 - new Date().getUTCHours();
const ZONE = OFFSET === 0 ? 'UTC' : `Etc/GMT${OFFSET > 0 ? '-' : '+'}${String(Math.abs(OFFSET))}`;
const TODAY = new Date().toISOString().slice(0, 10);
/** The instant of an hour of today (or a later day) on the campaign's clock. */
const localHour = (hour: number, daysAhead = 0) =>
  Date.parse(`${TODAY}T00:00:00Z`) + daysAhead * DAY + (hour - OFFSET) * HOUR;
/** A time near now that is not on a whole second or minute. */
const offMinute = () => Math.floor(Date.now() / 60_000) * 60_000 + 37_123;

interface Options {
  window?: [string, string];
  endDate?: string;
  pacing?: boolean;
  followUps?: 1 | 2;
}

/** One person who has the initial email; their Follow-up 1 is on record. */
async function followUp(tag: string, options: Options = {}) {
  const email = `${tag}@${tag}-delay.test`;
  const leadId = await world.addLead(email, { firstName: tag });
  const c = await world.campaign({ name: `Delay ${tag}`, leadIds: [leadId], followUps: options.followUps ?? 1 });
  const d = await world.ok('GET', c.base);
  const s = structuredClone(d.settings);
  if (!options.pacing) delete s.pacing;
  if (options.followUps === 2) s.sequence.followUp2 = { subject: '', body: 'A last short note.', delayDays: 2 };
  s.schedule.timeZone = ZONE;
  s.schedule.endDate = options.endDate ?? null;
  if (options.window) [s.schedule.windowStart, s.schedule.windowEnd] = options.window;
  await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
  await world.run(c.base);
  const initial = await world.intent(c.id, leadId, 'initial');
  // With narrow hours the initial email goes on the worker's clock, at the opening.
  if (options.window)
    expect(await dispatchAt(initial.id, localHour(Number(options.window[0].slice(0, 2))))).toBe('accepted');
  else expect(await world.dispatchNow(initial.id)).toBe('accepted');
  await world.sync(world.senders[0] as string);
  const { id } = await world.intent(c.id, leadId, 'follow_up_1');
  return { base: c.base, campaignId: c.id, leadId, email, id, initialId: initial.id };
}
type Person = Awaited<ReturnType<typeof followUp>>;

/** Record that an email went at `at`. */
const sentAt = (intentId: string, at: number) => {
  const t = new Date(at).toISOString();
  return world.arrange(
    `update coldoutbox.send_intents set status = 'sent', reason = null, submitted_at = '${t}', accepted_at = '${t}',
       sent_at = '${t}' where id = '${intentId}'`,
  );
};

/** Put a follow-up on record as held, or as scheduled for `due`, as earlier versions left them. */
async function record(intentId: string, state: { held: string } | { due: number }) {
  if ('held' in state) {
    await world.arrange(
      `update coldoutbox.send_intents set status = 'held', reason = '${state.held}', due_at = now() - interval '1 minute' where id = '${intentId}';
       delete from coldoutbox.send_schedule where intent_id = '${intentId}'`,
    );
    return;
  }
  const t = new Date(state.due).toISOString();
  await world.arrange(
    `update coldoutbox.send_intents set status = 'scheduled', reason = null, due_at = '${t}' where id = '${intentId}';
     insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
       select id, workspace_id, '${t}' from coldoutbox.send_intents where id = '${intentId}'
       on conflict (intent_id) do update set due_at = excluded.due_at`,
  );
}

/** The worker takes the message when its clock reads `now`; the mailbox was read just then. */
async function dispatchAt(intentId: string, now: number) {
  const t = new Date(now).toISOString();
  await world.arrange(
    `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
     update coldoutbox.mailbox_sync_state set last_success_at = '${t}', last_attempt_at = '${t}', consecutive_failures = 0`,
  );
  return dispatchIntent({ ...world.deps, now: () => now }, world.owner.ws, intentId);
}

async function stored(intentId: string) {
  const [row] = await world.sql<{
    status: string;
    reason: string | null;
    attempts: number;
    reserved: boolean;
    due: number | null;
    scheduled: number | null;
  }>(
    `select i.status, i.reason, i.attempts, i.reserved_at is not null as reserved,
            (extract(epoch from i.due_at) * 1000)::float8 as due,
            (extract(epoch from s.due_at) * 1000)::float8 as scheduled
       from coldoutbox.send_intents i left join coldoutbox.send_schedule s on s.intent_id = i.id where i.id = $1`,
    [intentId],
  );
  if (!row) throw new Error('no intent');
  const ms = (x: number | null) => (x === null ? null : Math.round(x));
  return { ...row, due: ms(row.due), scheduled: ms(row.scheduled) };
}

const claim = (intentId: string) =>
  withDbContext(world.deps.db, { workspaceId: world.owner.ws }, (tx) =>
    claimDueIntentToken(tx, world.owner.ws, intentId, 120),
  );

async function pauseResume(base: string) {
  await world.ok('POST', `${base}/sending/pause`, {});
  await world.ok('POST', `${base}/sending/resume`, {});
}

const intentCount = async (campaignId: string) =>
  (await world.sql(`select id from coldoutbox.send_intents where campaign_id = $1`, [campaignId])).length;

/** Still only the initial email has gone, and the follow-up waits for `eligible` without a counted attempt. */
async function waitsUntil(p: Person, eligible: number) {
  expect(world.submissions(p.email)).toBe(1);
  expect(await stored(p.id)).toMatchObject({
    status: 'scheduled',
    attempts: 0,
    reserved: false,
    due: eligible,
    scheduled: eligible,
  });
}

/** The follow-up goes once; asking the worker or resuming again sends nothing more. */
async function sendsOnceAt(p: Person, now: number) {
  expect(await dispatchAt(p.id, now)).toBe('accepted');
  expect(await dispatchAt(p.id, now)).not.toBe('accepted');
  await pauseResume(p.base);
  expect(await dispatchAt(p.id, now + 1)).not.toBe('accepted');
  expect(world.submissions(p.email)).toBe(2);
  expect((await stored(p.id)).attempts).toBe(1);
}

describe('campaign pause and resume', () => {
  it('before the delay ends: keeps the follow-up for its eligible instant', async () => {
    const p = await followUp('early');
    const sent = offMinute() - HOUR;
    await sentAt(p.initialId, sent);
    await record(p.id, { held: 'sender_hold' });
    await pauseResume(p.base);
    await pauseResume(p.base);
    expect(await stored(p.id)).toMatchObject({ status: 'scheduled', due: sent + DAY, scheduled: sent + DAY });
    expect(await claim(p.id), 'not due yet').toBeNull();
    expect(await dispatchAt(p.id, Date.now())).not.toBe('accepted');
    await waitsUntil(p, sent + DAY);
    await sendsOnceAt(p, sent + DAY);
  });

  it('before the delay ends, with a sending pattern: takes a place after it', async () => {
    const p = await followUp('paced', { pacing: true });
    const sent = offMinute() - HOUR;
    await sentAt(p.initialId, sent);
    await record(p.id, { held: 'sender_hold' });
    await pauseResume(p.base);
    const after = await stored(p.id);
    expect(after.scheduled).toBeGreaterThanOrEqual(sent + DAY);
    expect(await claim(p.id)).toBeNull();
    await sendsOnceAt(p, after.due as number);
  });

  it('after the delay ended: makes it due at once and it goes once', async () => {
    const p = await followUp('expired');
    await sentAt(p.initialId, offMinute() - DAY - HOUR);
    await record(p.id, { held: 'sender_hold' });
    await pauseResume(p.base);
    const after = await stored(p.id);
    expect(after).toMatchObject({ status: 'scheduled', reason: null });
    expect(after.scheduled).toBeLessThanOrEqual(Date.now() + 1000);
    expect(await claim(p.id)).not.toBeNull();
    await sendsOnceAt(p, Date.now());
  });

  it('never moves a later time on record earlier', async () => {
    const p = await followUp('later');
    const sent = offMinute() - HOUR;
    await sentAt(p.initialId, sent);
    await record(p.id, { due: sent + 3 * DAY });
    await pauseResume(p.base);
    expect(await claim(p.id)).toBeNull();
    await waitsUntil(p, sent + 3 * DAY);
  });

  it('leaves an approval_changed hold alone until approved again, which keeps the delay too', async () => {
    const p = await followUp('approval');
    const sent = offMinute() - HOUR;
    await sentAt(p.initialId, sent);
    await record(p.id, { due: sent + DAY });
    const d = await world.ok('GET', p.base);
    const s = structuredClone(d.settings);
    s.sequence.followUp1.body = 'A changed follow-up.';
    await world.ok('PUT', p.base, { expectedRevision: d.revision, name: d.name, settings: s });
    expect(await dispatchAt(p.id, sent + DAY)).toBe('held');
    await pauseResume(p.base);
    expect(await stored(p.id)).toMatchObject({ status: 'held', reason: 'approval_changed', scheduled: null });
    expect(await dispatchAt(p.id, sent + DAY)).not.toBe('accepted');
    expect(world.submissions(p.email)).toBe(1);

    await world.acknowledgeTemplates(p.base);
    expect((await world.approvePlan(p.base)).status).toBe(200);
    const view = await world.ok('GET', `${p.base}/sending`);
    await world.ok('POST', `${p.base}/launch`, {
      expectedRevision: (await world.ok('GET', p.base)).revision,
      confirmPeople: view.readiness.ready,
      confirmPlan: view.readiness.planDigest,
    });
    await waitsUntil(p, sent + DAY);
    await sendsOnceAt(p, sent + DAY);
    expect(world.sentTo(p.email)[1]?.message.text).toContain('A changed follow-up.');
  });
});

describe('a follow-up held because the campaign ended first', () => {
  const extend = async (base: string) => {
    const d = await world.ok('GET', base);
    const s = structuredClone(d.settings);
    s.schedule.endDate = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
    await world.ok('PUT', base, { expectedRevision: d.revision, name: d.name, settings: s });
    await world.acknowledgeTemplates(base);
    expect((await world.approvePlan(base)).status).toBe(200);
  };
  const ended = async (tag: string) => {
    const p = await followUp(tag, { endDate: TODAY });
    expect(await stored(p.id)).toMatchObject({ status: 'held', reason: 'schedule_ended' });
    const sent = offMinute() - HOUR;
    await sentAt(p.initialId, sent);
    await extend(p.base);
    return { p, eligible: sent + DAY };
  };

  it('keeps its full delay when the end date is extended and the campaign resumed', async () => {
    const { p, eligible } = await ended('extresume');
    await pauseResume(p.base);
    expect(await claim(p.id)).toBeNull();
    expect(await dispatchAt(p.id, Date.now())).not.toBe('accepted');
    await waitsUntil(p, eligible);
    await sendsOnceAt(p, eligible);
  });

  it('keeps its full delay when the extension is applied', async () => {
    const { p, eligible } = await ended('extapply');
    const view = await world.ok('GET', `${p.base}/sending`);
    await world.ok('POST', `${p.base}/launch`, {
      expectedRevision: (await world.ok('GET', p.base)).revision,
      confirmPeople: view.readiness.ready,
      confirmPlan: view.readiness.planDigest,
    });
    expect(await claim(p.id)).toBeNull();
    expect(await dispatchAt(p.id, Date.now())).not.toBe('accepted');
    await waitsUntil(p, eligible);
  });
});

describe('the worker, with an early time already on record', () => {
  it('does not send one millisecond early, reschedules to the instant and then sends once', async () => {
    const p = await followUp('boundary');
    const eligible = offMinute();
    await sentAt(p.initialId, eligible - DAY);
    await record(p.id, { due: eligible - 2 * HOUR });
    const intents = await intentCount(p.campaignId);
    for (const _ of [1, 2]) {
      expect(await dispatchAt(p.id, eligible - 1)).toBe('rescheduled');
      await waitsUntil(p, eligible);
    }
    expect(await intentCount(p.campaignId)).toBe(intents);
    await sendsOnceAt(p, eligible);
  });

  it('sends exactly at the boundary, once when asked twice together', async () => {
    const p = await followUp('exact');
    const eligible = offMinute();
    await sentAt(p.initialId, eligible - DAY);
    await record(p.id, { due: eligible - 2 * HOUR });
    const outcomes = await Promise.all([dispatchAt(p.id, eligible), dispatchAt(p.id, eligible)]);
    expect(outcomes.filter((o) => o === 'accepted')).toHaveLength(1);
    expect(world.submissions(p.email)).toBe(2);
  });

  it('holds back an overdue early time of a campaign with a sending pattern', async () => {
    const p = await followUp('pattern', { pacing: true });
    const sent = offMinute() - HOUR;
    await sentAt(p.initialId, sent);
    await record(p.id, { due: Date.now() - 3 * HOUR });
    expect(await dispatchAt(p.id, Date.now())).toBe('rescheduled');
    // The pattern re-plans an overdue backlog first; the delay then applies when the worker reaches that time.
    const replanned = (await stored(p.id)).due as number;
    if (replanned < sent + DAY) expect(await dispatchAt(p.id, replanned)).toBe('rescheduled');
    expect(world.submissions(p.email)).toBe(1);
    const after = await stored(p.id);
    expect(after).toMatchObject({ status: 'scheduled', attempts: 0, reserved: false });
    expect(after.due).toBeGreaterThanOrEqual(sent + DAY);
    expect(after.scheduled).toBe(after.due);
    await sendsOnceAt(p, after.due as number);
  });

  it('counts the delay of Follow-up 2 from Follow-up 1', async () => {
    const p = await followUp('second', { followUps: 2 });
    const second = await world.intent(p.campaignId, p.leadId, 'follow_up_2');
    const sent = offMinute() - HOUR;
    await sentAt(p.initialId, sent - 5 * DAY);
    // Follow-up 1 went an hour ago, in the initial email's conversation.
    await world.arrange(
      `update coldoutbox.send_intents f set conversation_id = i.conversation_id,
         provider_thread_id = i.provider_thread_id, internet_message_id = i.internet_message_id,
         provider_message_id = i.provider_message_id, reference_ids = i.reference_ids
       from coldoutbox.send_intents i where f.id = '${p.id}' and i.id = '${p.initialId}';
       delete from coldoutbox.send_schedule where intent_id = '${p.id}'`,
    );
    await sentAt(p.id, sent);
    await record(second.id, { due: Date.now() - HOUR });
    expect(await dispatchAt(second.id, sent + 2 * DAY - 1)).toBe('rescheduled');
    expect(await stored(second.id)).toMatchObject({ status: 'scheduled', attempts: 0, due: sent + 2 * DAY });
    expect(world.submissions(p.email)).toBe(1);
    expect(await dispatchAt(second.id, sent + 2 * DAY)).toBe('accepted');
  });
});

describe('sending hours and the delay together', () => {
  // Hours that are closed now: from 14:00 to 16:00 on the campaign's clock, where it is about noon.
  const window: [string, string] = ['14:00', '16:00'];

  it('an eligible instant outside the hours waits for the next opening', async () => {
    const p = await followUp('outside', { window });
    // Eligible tomorrow at 10:00, four hours before the window opens.
    const eligible = localHour(10, 1);
    await sentAt(p.initialId, eligible - DAY);
    await record(p.id, { held: 'sender_hold' });
    await pauseResume(p.base);
    expect((await stored(p.id)).scheduled).toBeGreaterThanOrEqual(eligible);
    // Today's opening is inside the hours but before the delay ends.
    expect(await dispatchAt(p.id, localHour(14))).not.toBe('accepted');
    expect(world.submissions(p.email)).toBe(1);
    expect(await dispatchAt(p.id, eligible)).toBe('rescheduled');
    await waitsUntil(p, localHour(14, 1));
    await sendsOnceAt(p, localHour(14, 1));
  });

  it('after the delay ended, outside the hours, nothing goes until they open', async () => {
    const p = await followUp('closed', { window });
    await sentAt(p.initialId, offMinute() - DAY - HOUR);
    await record(p.id, { held: 'sender_hold' });
    await pauseResume(p.base);
    expect(await dispatchAt(p.id, Date.now())).toBe('rescheduled');
    await waitsUntil(p, localHour(14));
    await sendsOnceAt(p, localHour(14));
  });
});
