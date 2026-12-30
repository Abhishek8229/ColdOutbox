/**
 * A follow-up time stored too early (as resume left them before the delay was enforced there) is never shown
 * as its send time: every read shows the earliest eligible instant instead, marked as such, and writes
 * nothing. Correct times are shown as stored. Real API, dispatch and sync against the local provider
 * double; synthetic .test addresses only. Recorded times are arranged.
 */
import { followUpDueAt, normalizeSettings, todayIn } from '@coldoutbox/core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test']);
beforeAll(async () => {
  await world.start('fix-display');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A fixed-offset zone where it is about noon now, so no time used here is near a window edge. */
const OFFSET = 12 - new Date().getUTCHours();
const ZONE = OFFSET === 0 ? 'UTC' : `Etc/GMT${OFFSET > 0 ? '-' : '+'}${String(Math.abs(OFFSET))}`;
/** Today on the campaign's clock. */
const TODAY = new Date(Date.now() + OFFSET * HOUR).toISOString().slice(0, 10);
const iso = (at: number) => new Date(at).toISOString();
/** A time just now that is not on a whole second or minute. */
const justNow = () => Math.floor(Date.now() / 60_000) * 60_000 - 60_000 + 37_123;

interface Options {
  zone?: string;
  endDate?: string;
  pacing?: boolean;
}

/** One person who has the initial email; their Follow-up 1 is on record. */
async function followUp(tag: string, options: Options = {}) {
  const email = `${tag}@${tag}-display.test`;
  const leadId = await world.addLead(email, { firstName: tag });
  const c = await world.campaign({ name: `Display ${tag}`, leadIds: [leadId] });
  const d = await world.ok('GET', c.base);
  const s = structuredClone(d.settings);
  if (!options.pacing) delete s.pacing;
  s.schedule.timeZone = options.zone ?? ZONE;
  // Today in that zone: a zone ahead of UTC can already be on the next date, and a past start date cannot launch.
  s.schedule.startDate = todayIn(options.zone ?? ZONE, Date.now());
  s.schedule.endDate = options.endDate ?? null;
  await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
  await world.run(c.base);
  const initial = await world.intent(c.id, leadId, 'initial');
  expect(await world.dispatchNow(initial.id)).toBe('accepted');
  await world.sync(world.senders[0] as string);
  const { id } = await world.intent(c.id, leadId, 'follow_up_1');
  return { base: c.base, campaignId: c.id, leadId, email, id, initialId: initial.id, settings: s };
}
type Person = Awaited<ReturnType<typeof followUp>>;

/** Record that the initial email went at `at`. */
const sentAt = (intentId: string, at: number) =>
  world.arrange(
    `update coldoutbox.send_intents set status = 'sent', reason = null, submitted_at = '${iso(at)}',
       accepted_at = '${iso(at)}', sent_at = '${iso(at)}' where id = '${intentId}'`,
  );

/** Put a follow-up on record as scheduled for `due`, or as held with an old time, as earlier versions left them. */
const record = (intentId: string, due: number, held = false) =>
  world.arrange(
    `update coldoutbox.send_intents set status = '${held ? 'held' : 'scheduled'}',
       reason = ${held ? `'sync_incomplete'` : 'null'}, due_at = '${iso(due)}' where id = '${intentId}';
     delete from coldoutbox.send_schedule where intent_id = '${intentId}';
     ${
       held
         ? ''
         : `insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
       select id, workspace_id, '${iso(due)}' from coldoutbox.send_intents where id = '${intentId}'`
     }`,
  );

/** The person's follow-up as it was stored, to show that reading writes nothing. */
const storedRows = (p: Person) =>
  world.sql(
    `select i.status, i.reason, i.due_at::text as due_at, i.updated_at::text as updated_at, s.due_at::text as armed
       from coldoutbox.send_intents i left join coldoutbox.send_schedule s on s.intent_id = i.id where i.id = $1`,
    [p.id],
  );

/** What the campaign's Sending page reads. */
async function shown(p: Person) {
  const page = await world.ok('GET', `${p.base}/sending/messages?status=all`);
  const row = (page.rows as { id: string; dueAt: string | null; dueEstimated: boolean }[]).find((r) => r.id === p.id);
  const view = await world.ok('GET', `${p.base}/sending?readiness=none`);
  return {
    dueAt: row?.dueAt ?? null,
    estimated: row?.dueEstimated,
    nextDueAt: view.nextDueAt as string | null,
    nextEstimated: view.nextDueEstimated as boolean,
  };
}

/** The Sending Activity records scheduled on a day (the reporting zone is UTC). */
async function records(p: Person, date: string) {
  const res = await world.ok(
    'GET',
    `/sending/activity/records?from=${date}&to=${date}&status=scheduled&campaign=${p.campaignId}`,
  );
  return (res.rows as { at: string; atEstimated: boolean }[]).map((r) => ({ at: r.at, estimated: r.atEstimated }));
}

type Planned = { at: string | null; atEstimated: boolean; status: string }[];
/** Planned outreach to the person, as the Compose recipient check reports it. */
const planned = async (p: Person): Promise<Planned> => {
  const check = (await world.ok('POST', '/compose/recipient', { recipient: p.email })) as { planned: Planned };
  return check.planned;
};

/** A follow-up stored for one minute after the initial email, which waits a day. */
async function premature(tag: string, options: Options = {}) {
  const p = await followUp(tag, options);
  const sent = justNow();
  await sentAt(p.initialId, sent);
  await record(p.id, sent + 60_000);
  return { p, sent, eligible: sent + DAY, storedDue: sent + 60_000 };
}

describe('a follow-up stored before its delay has passed', () => {
  it('is shown at its earliest eligible instant everywhere, and nothing is written', async () => {
    const { p, eligible, storedDue } = await premature('early');
    const before = await storedRows(p);
    expect(await shown(p)).toEqual({
      dueAt: iso(eligible),
      estimated: true,
      nextDueAt: iso(eligible),
      nextEstimated: true,
    });

    const day = iso(eligible).slice(0, 10);
    expect(await records(p, day)).toEqual([{ at: iso(eligible), estimated: true }]);
    if (iso(storedDue).slice(0, 10) !== day) expect(await records(p, iso(storedDue).slice(0, 10))).toEqual([]);

    const upcoming = await world.ok('GET', `/sending/activity/upcoming?from=${day}&to=${day}&campaign=${p.campaignId}`);
    expect(upcoming.days).toMatchObject([{ date: day, total: 1, byType: { follow_up_1: 1 } }]);

    const today = await world.ok('GET', `/sending/activity/today?campaign=${p.campaignId}`);
    expect(today.summary.remainingScheduled).toBe(0);
    expect(today.domains[0].mailboxes[0]).toMatchObject({
      nextPlannedAt: iso(eligible),
      nextPlannedEstimated: true,
    });

    expect(await planned(p)).toMatchObject([{ at: iso(eligible), atEstimated: true, status: 'scheduled' }]);
    expect(await storedRows(p)).toEqual(before);
  });

  it('shows the instant the worker then corrects the row to, and nothing is sent early', async () => {
    const { p, eligible } = await premature('worker');
    const before = await shown(p);
    expect(before.dueAt).toBe(iso(eligible));
    await world.arrange(`update coldoutbox.send_intents set reserved_at = now() - interval '3 days'
      where reserved_at is not null`);
    expect(await dispatchIntent(world.deps, world.owner.ws, p.id)).toBe('rescheduled');
    expect(world.submissions(p.email)).toBe(1);
    const [row] = await storedRows(p);
    expect(new Date(String(row?.due_at)).toISOString()).toBe(before.dueAt);
    expect(await shown(p)).toEqual({ ...before, estimated: false, nextEstimated: false });
  });

  it('with a sending pattern, shows no later than the place the worker gives it', async () => {
    const { p } = await premature('pattern', { pacing: true });
    const before = await shown(p);
    expect(before.estimated).toBe(true);
    await world.arrange(`update coldoutbox.send_intents set reserved_at = now() - interval '3 days'
      where reserved_at is not null`);
    expect(await dispatchIntent(world.deps, world.owner.ws, p.id)).toBe('rescheduled');
    const after = await shown(p);
    expect(after.estimated).toBe(false);
    expect(Date.parse(after.dueAt ?? '')).toBeGreaterThanOrEqual(Date.parse(before.dueAt ?? ''));
  });

  it('is still shown at the eligible instant after the campaign is paused and resumed', async () => {
    const { p, eligible } = await premature('resume');
    await world.ok('POST', `${p.base}/sending/pause`, {});
    await world.ok('POST', `${p.base}/sending/resume`, {});
    expect(await shown(p)).toMatchObject({ dueAt: iso(eligible), estimated: true });
  });
});

describe('times that are shown as they are stored', () => {
  it('keeps a time at or after the delay, future or not', async () => {
    const { p, eligible } = await premature('correct');
    for (const due of [eligible, eligible + 3 * HOUR + 123]) {
      await record(p.id, due);
      expect(await shown(p)).toEqual({ dueAt: iso(due), estimated: false, nextDueAt: iso(due), nextEstimated: false });
      expect(await records(p, iso(due).slice(0, 10))).toEqual([{ at: iso(due), estimated: false }]);
      expect(await planned(p)).toMatchObject([{ at: iso(due), atEstimated: false }]);
    }
  });
});

describe('no time to promise', () => {
  it('shows none for a held follow-up', async () => {
    const { p, storedDue } = await premature('held');
    await record(p.id, storedDue, true);
    expect(await shown(p)).toEqual({ dueAt: null, estimated: false, nextDueAt: null, nextEstimated: false });
    expect(await planned(p)).toMatchObject([{ at: null, atEstimated: false, status: 'held' }]);
  });

  it('shows none while the previous email is not confirmed as sent', async () => {
    const { p } = await premature('unconfirmed');
    await world.arrange(
      `update coldoutbox.send_intents set status = 'accepted', sent_at = null where id = '${p.initialId}'`,
    );
    expect(await shown(p)).toEqual({ dueAt: null, estimated: false, nextDueAt: null, nextEstimated: false });
  });

  it('shows none when the schedule ends before the delay does', async () => {
    const { p } = await premature('ended', { endDate: TODAY });
    expect(await shown(p)).toEqual({ dueAt: null, estimated: false, nextDueAt: null, nextEstimated: false });
    expect(await planned(p)).toMatchObject([{ at: null }]);
  });
});

describe('time zone boundaries', () => {
  it('counts the delay on the campaign clock across midnight', async () => {
    const p = await followUp('midnight', { zone: 'Asia/Kolkata' });
    // 23:59:59.500 on 10 June in Kolkata. A day later is past the window's 23:59 close, so it opens on 12 June.
    const sent = Date.parse('2027-06-10T18:29:59.500Z');
    await sentAt(p.initialId, sent);
    await record(p.id, sent + 60_000);
    expect(await shown(p)).toMatchObject({ dueAt: '2027-06-11T18:30:00.000Z', estimated: true });
  });

  it('agrees with the scheduling rule over a daylight-saving change', async () => {
    const p = await followUp('dst', { zone: 'America/New_York' });
    const sent = Date.parse('2027-03-14T04:30:00.000Z');
    await sentAt(p.initialId, sent);
    await record(p.id, sent + 60_000);
    const expected = followUpDueAt(normalizeSettings(p.settings), 'follow_up_1', sent) ?? 0;
    expect(await shown(p)).toMatchObject({ dueAt: iso(expected), estimated: true });
  });
});
