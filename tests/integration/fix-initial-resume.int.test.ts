/**
 * Resume never sends an initial email before the time it was planned for. A held initial email keeps a
 * planned time that is still ahead and allowed; a passed one goes at the next time the campaign's hours,
 * end date and sending pattern allow. Restoring a deleted lead's outreach keeps the planned time too.
 * Real API, dispatch and sync against the local provider double; synthetic .test addresses only.
 * Recorded times are arranged, and the dispatcher's claim says whether a message is due yet.
 */
import { claimDueIntentToken, withDbContext } from '@coldoutbox/db';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test', 'two@alpha.test']);
beforeAll(async () => {
  await world.start('fix-initial-resume');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A fixed-offset zone where it is about noon now, so the hours used here are never near a window edge. */
const OFFSET = 12 - new Date().getUTCHours();
const ZONE = OFFSET === 0 ? 'UTC' : `Etc/GMT${OFFSET > 0 ? '-' : '+'}${String(Math.abs(OFFSET))}`;
const TODAY = new Date(Date.now() + OFFSET * HOUR).toISOString().slice(0, 10);
/** The instant of an hour of today (or a later day) on the campaign's clock. */
const localHour = (hour: number, daysAhead = 0) =>
  Date.parse(`${TODAY}T00:00:00Z`) + daysAhead * DAY + (hour - OFFSET) * HOUR;
/** A time `ahead` from now that is not on a whole second or minute. */
const offMinute = (ahead: number) => Math.floor((Date.now() + ahead) / 60_000) * 60_000 + 37_123;

interface Options {
  people?: number;
  window?: [string, string];
  endDate?: string;
  pacing?: boolean;
  mailbox?: string;
}

/** A launched campaign without follow-ups; nothing has been sent yet. */
async function launched(tag: string, options: Options = {}) {
  const emails = Array.from({ length: options.people ?? 1 }, (_, i) => `${tag}${String(i)}@${tag}${String(i)}-co.test`);
  const leadIds: string[] = [];
  for (const email of emails) leadIds.push(await world.addLead(email, { firstName: tag }));
  const c = await world.campaign({
    name: `Initial ${tag}`,
    leadIds,
    followUps: 0,
    mailboxes: [options.mailbox ?? 'one@alpha.test'],
  });
  const d = await world.ok('GET', c.base);
  const s = structuredClone(d.settings);
  if (!options.pacing) delete s.pacing;
  s.schedule.timeZone = ZONE;
  s.schedule.startDate = TODAY;
  s.schedule.endDate = options.endDate ?? null;
  if (options.window) [s.schedule.windowStart, s.schedule.windowEnd] = options.window;
  await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
  await world.run(c.base);
  const ids: string[] = [];
  for (const leadId of leadIds) ids.push((await world.intent(c.id, leadId, 'initial')).id);
  return { base: c.base, campaignId: c.id, leadIds, emails, ids, id: ids[0] as string, email: emails[0] as string };
}

/** Put a message on record as held, with the time it had been planned for. */
const held = (intentId: string, due: number | null, reason = 'sender_hold') =>
  world.arrange(
    `update coldoutbox.send_intents set status = 'held', reason = '${reason}',
       due_at = ${due === null ? 'null' : `'${new Date(due).toISOString()}'`} where id = '${intentId}';
     delete from coldoutbox.send_schedule where intent_id = '${intentId}'`,
  );

async function stored(intentId: string) {
  const [row] = await world.sql<{
    status: string;
    reason: string | null;
    attempts: number;
    due: number | null;
    scheduled: number | null;
  }>(
    `select i.status, i.reason, i.attempts, (extract(epoch from i.due_at) * 1000)::float8 as due,
            (extract(epoch from s.due_at) * 1000)::float8 as scheduled
       from coldoutbox.send_intents i left join coldoutbox.send_schedule s on s.intent_id = i.id where i.id = $1`,
    [intentId],
  );
  if (!row) throw new Error('no intent');
  const ms = (x: number | null) => (x === null ? null : Math.round(x));
  return { ...row, due: ms(row.due), scheduled: ms(row.scheduled) };
}

/** What the dispatcher would take now: null while the message is not due. */
const claim = (intentId: string) =>
  withDbContext(world.deps.db, { workspaceId: world.owner.ws }, (tx) =>
    claimDueIntentToken(tx, world.owner.ws, intentId, 120),
  );

async function pauseResume(base: string) {
  await world.ok('POST', `${base}/sending/pause`, {});
  await world.ok('POST', `${base}/sending/resume`, {});
}

/** Earlier tests' sends must not hold this one back under the mailbox gap. */
const clearSpacing = () =>
  world.arrange(
    `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null`,
  );

const intentCount = async (campaignId: string) =>
  (await world.sql(`select id from coldoutbox.send_intents where campaign_id = $1`, [campaignId])).length;

/** Scheduled for exactly `at`, not due yet, and nothing has gone. */
async function waitsUntil(intentId: string, email: string, at: number) {
  expect(await stored(intentId)).toMatchObject({ status: 'scheduled', attempts: 0, due: at, scheduled: at });
  expect(await claim(intentId), 'not due yet').toBeNull();
  expect(world.submissions(email)).toBe(0);
}

/** The message is due now (give or take the request's own time). */
async function dueNow(intentId: string, since: number) {
  const row = await stored(intentId);
  expect(row).toMatchObject({ status: 'scheduled', reason: null });
  expect(row.scheduled).toBeGreaterThanOrEqual(since - 1000);
  expect(row.scheduled).toBeLessThanOrEqual(Date.now() + 1000);
}

describe('resume and a held initial email', () => {
  it('before the planned time: keeps that exact time', async () => {
    const c = await launched('before');
    const planned = offMinute(3 * HOUR);
    await held(c.id, planned);
    await pauseResume(c.base);
    await waitsUntil(c.id, c.email, planned);
  });

  it('after the planned time: goes at once, one time', async () => {
    const c = await launched('after');
    await held(c.id, offMinute(-3 * HOUR));
    const since = Date.now();
    await pauseResume(c.base);
    await dueNow(c.id, since);
    await clearSpacing();
    const token = await claim(c.id);
    expect(token).not.toBeNull();
    expect(await dispatchIntent(world.deps, world.owner.ws, c.id, token as string)).toBe('accepted');
    expect(world.submissions(c.email)).toBe(1);
  });

  it('outside the sending window: waits for the next opening, and keeps an allowed later time', async () => {
    // Hours that are closed now: from 14:00 to 16:00 on the campaign's clock, where it is about noon.
    const c = await launched('window', { people: 3, window: ['14:00', '16:00'] });
    const [passed, evening, allowed] = c.ids as [string, string, string];
    const later = localHour(15, 1) + 37_123;
    await held(passed, offMinute(-HOUR));
    await held(evening, localHour(18));
    await held(allowed, later);
    await pauseResume(c.base);
    await waitsUntil(passed, c.emails[0] as string, localHour(14));
    await waitsUntil(evening, c.emails[1] as string, localHour(14, 1));
    await waitsUntil(allowed, c.emails[2] as string, later);
  });

  it('end date: stays held past it, and keeps the planned time once the campaign is extended', async () => {
    const c = await launched('ended', { people: 2, endDate: TODAY });
    const [planned, never] = c.ids as [string, string];
    const tomorrow = localHour(12, 1) + 37_123;
    await held(planned, tomorrow, 'schedule_ended');
    await held(never, null, 'schedule_ended');
    await pauseResume(c.base);
    expect(await stored(planned)).toMatchObject({
      status: 'held',
      reason: 'schedule_ended',
      due: tomorrow,
      scheduled: null,
    });

    const d = await world.ok('GET', c.base);
    const s = structuredClone(d.settings);
    s.schedule.endDate = new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10);
    await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
    await world.acknowledgeTemplates(c.base);
    expect((await world.approvePlan(c.base)).status).toBe(200);
    const since = Date.now();
    await pauseResume(c.base);
    await waitsUntil(planned, c.emails[0] as string, tomorrow);
    await dueNow(never, since);
  });

  it('repeated pause and resume never moves the planned time or adds a message', async () => {
    const c = await launched('repeat');
    const planned = offMinute(2 * HOUR);
    const count = await intentCount(c.campaignId);
    await held(c.id, planned);
    for (const again of [false, true, false, true]) {
      if (again) await held(c.id, planned);
      await pauseResume(c.base);
      await waitsUntil(c.id, c.email, planned);
    }
    expect(await intentCount(c.campaignId)).toBe(count);
  });

  it('cannot send twice: two workers, then another pause and resume', async () => {
    const c = await launched('once');
    await held(c.id, offMinute(-HOUR));
    await pauseResume(c.base);
    await clearSpacing();
    const token = (await claim(c.id)) as string;
    const outcomes = await Promise.all([
      dispatchIntent(world.deps, world.owner.ws, c.id, token),
      dispatchIntent(world.deps, world.owner.ws, c.id, token),
    ]);
    expect(outcomes.filter((o) => o === 'accepted')).toHaveLength(1);
    await pauseResume(c.base);
    expect(await dispatchIntent(world.deps, world.owner.ws, c.id)).not.toBe('accepted');
    expect(world.submissions(c.email)).toBe(1);
    expect((await stored(c.id)).attempts).toBe(1);
    expect(await intentCount(c.campaignId)).toBe(1);
  });

  it('with a sending pattern, passed messages are spread out around a kept later one', async () => {
    const c = await launched('paced', { people: 4, pacing: true, mailbox: 'two@alpha.test' });
    const kept = offMinute(HOUR);
    const passed = c.ids.slice(0, 3);
    for (const id of passed) await held(id, offMinute(-HOUR));
    await held(c.ids[3] as string, kept);
    const since = Date.now();
    await pauseResume(c.base);
    expect(await stored(c.ids[3] as string)).toMatchObject({ status: 'scheduled', due: kept, scheduled: kept });
    const times: number[] = [];
    for (const id of c.ids) times.push((await stored(id)).scheduled as number);
    times.sort((a, b) => a - b);
    expect(times[0]).toBeGreaterThanOrEqual(since - 1000);
    // The mailbox's shared minimum gap, which a release of all of them at once would break.
    for (let i = 1; i < times.length; i += 1)
      expect((times[i] as number) - (times[i - 1] as number)).toBeGreaterThanOrEqual(120_000);
  });
});

describe('resuming a restored lead', () => {
  async function bulk(leadId: string, type: 'delete' | 'restore_deleted') {
    const selection = { kind: 'ids', ids: [leadId] };
    const preview = await world.ok('POST', '/leads/bulk/preview', { selection, action: { type } });
    await world.ok('POST', '/leads/bulk', {
      selection,
      action: { type },
      expectedMatched: preview.matched,
      selectionKey: preview.selectionKey,
    });
  }

  it('does not plan the initial email before the time it had been planned for', async () => {
    // Two people: the second keeps the campaign running while the first is in the Recycle Bin.
    const c = await launched('restored', { people: 2 });
    const leadId = c.leadIds[0] as string;
    const planned = offMinute(2 * DAY);
    await world.arrange(
      `update coldoutbox.send_intents set due_at = '${new Date(planned).toISOString()}' where id = '${c.id}'`,
    );
    await bulk(leadId, 'delete');
    await bulk(leadId, 'restore_deleted');
    const path = `/leads/${leadId}/outreach-resume`;
    const view = await world.ok('GET', path);
    expect(Date.parse(view.campaigns[0].steps[0].earliestAt as string)).toBe(planned);
    const result = await world.ok('POST', path, { intentIds: [c.id] });
    await waitsUntil(result.resumed[0].replacementId as string, c.email, planned);
  });
});
