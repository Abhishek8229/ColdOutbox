/**
 * The worker does not send a follow-up before its full delay when the campaign zone's clocks change in
 * between. Real API, dispatch and sync against the local provider double; synthetic .test addresses only.
 * The worker's clock is injected and the recorded times are arranged around a past transition: on
 * 28 March 2026 Nuuk skipped from 23:00 to 00:00, so "the same time tomorrow" did not exist.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test']);
beforeAll(async () => {
  await world.start('fix-dst');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const HOUR = 3_600_000;
/** 23:00 on 27 March 2026 in Nuuk (UTC-2). */
const SENT = Date.parse('2026-03-28T01:00:00.000Z');

/** The worker takes the message when its clock reads `now`; the mailbox was read just then. */
async function dispatchAt(intentId: string, now: number) {
  const t = new Date(now).toISOString();
  await world.arrange(
    `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
     update coldoutbox.mailbox_sync_state set last_success_at = '${t}', last_attempt_at = '${t}', consecutive_failures = 0`,
  );
  return dispatchIntent({ ...world.deps, now: () => now }, world.owner.ws, intentId);
}

describe('a follow-up over a clock change', () => {
  it('is refused until 24 hours have passed, then goes once', async () => {
    const email = 'nuuk@nuuk-dst.test';
    const leadId = await world.addLead(email, { firstName: 'nuuk' });
    const c = await world.campaign({ name: 'DST Nuuk', leadIds: [leadId] });
    await world.run(c.base);
    const initial = await world.intent(c.id, leadId, 'initial');
    expect(await world.dispatchNow(initial.id)).toBe('accepted');
    await world.sync(world.senders[0] as string);

    // A running campaign may keep a start date in the past; move it before the transition.
    const d = await world.ok('GET', c.base);
    const s = structuredClone(d.settings);
    delete s.pacing;
    s.schedule.timeZone = 'America/Nuuk';
    s.schedule.startDate = '2026-03-01';
    await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
    await world.acknowledgeTemplates(c.base);
    expect((await world.approvePlan(c.base)).status).toBe(200);
    const { id } = await world.intent(c.id, leadId, 'follow_up_1');
    const t = new Date(SENT).toISOString();
    await world.arrange(
      `update coldoutbox.send_intents set status = 'sent', reason = null, submitted_at = '${t}', accepted_at = '${t}',
         sent_at = '${t}' where id = '${initial.id}';
       update coldoutbox.send_intents set status = 'scheduled', reason = null,
         due_at = '${new Date(SENT + 20 * HOUR).toISOString()}' where id = '${id}';
       insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
         select id, workspace_id, due_at from coldoutbox.send_intents where id = '${id}'
         on conflict (intent_id) do update set due_at = excluded.due_at`,
    );

    for (const early of [SENT + 22 * HOUR, SENT + 24 * HOUR - 1]) {
      expect(await dispatchAt(id, early)).toBe('rescheduled');
      expect(world.submissions(email)).toBe(1);
      const [row] = await world.sql<{ status: string; due: number }>(
        `select status, (extract(epoch from due_at) * 1000)::float8 as due from coldoutbox.send_intents where id = $1`,
        [id],
      );
      expect(row?.status).toBe('scheduled');
      expect(Math.round(row?.due ?? 0)).toBe(SENT + 24 * HOUR);
    }
    expect(await dispatchAt(id, SENT + 24 * HOUR)).toBe('accepted');
    expect(await dispatchAt(id, SENT + 24 * HOUR)).not.toBe('accepted');
    expect(world.submissions(email)).toBe(2);
  });
});
