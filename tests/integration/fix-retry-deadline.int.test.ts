/**
 * A provider's retry time is never shortened: not by re-planning an overdue mailbox, not by resuming a
 * campaign. The clock is deps.now on a fixed hour of a later day, so the test passes at any time.
 */
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'));
beforeAll(async () => {
  await world.start('fix-retry');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const HOUR = 3_600_000;

it('keeps a rate-limited initial email at or after its retry time', async () => {
  const people: { id: string; email: string }[] = [];
  for (let i = 0; i < 8; i += 1) {
    const email = `p${String(i)}@retry${String(i)}.test`;
    people.push({ email, id: await world.addLead(email, { firstName: `P${String(i)}` }) });
  }
  const c = await world.campaign({ name: 'Retry', leadIds: people.map((p) => p.id), followUps: 0 });
  await world.run(c.base);
  const [limited, overdue, ...others] = await Promise.all(people.map((p) => world.intent(c.id, p.id, 'initial')));
  if (!limited || !overdue) throw new Error('no intents');

  // 08:00 UTC two days from now: inside the sending hours, with the whole retry delay before they close.
  const start = new Date(Date.now() + 48 * HOUR).setUTCHours(8, 0, 0, 0);
  const retryAt = start + 6 * HOUR;
  const setDue = (id: string, at: number) =>
    world.arrange(
      `update coldoutbox.send_intents set due_at = '${new Date(at).toISOString()}' where id = '${id}';
       update coldoutbox.send_schedule set due_at = '${new Date(at).toISOString()}' where intent_id = '${id}'`,
    );
  const state = async (id: string) => {
    const [r] = await world.sql<{ status: string; due_at: Date; armed: Date | null }>(
      `select i.status, i.due_at, s.due_at as armed from coldoutbox.send_intents i
         left join coldoutbox.send_schedule s on s.intent_id = i.id where i.id = $1`,
      [id],
    );
    if (!r) throw new Error('no intent');
    return {
      status: r.status,
      due: new Date(r.due_at).getTime(),
      armed: r.armed ? new Date(r.armed).getTime() : null,
    };
  };
  for (const [i, o] of others.entries()) await setDue(o.id, retryAt + (i + 1) * 60_000);
  await setDue(limited.id, start);

  world.sim.fail('google', /messages\/send/, 429, 1, 6 * 3600);
  expect(await dispatchIntent({ ...world.deps, now: () => start }, world.owner.ws, limited.id)).toBe('not_submitted');
  expect((await state(limited.id)).due).toBe(retryAt);

  // Another message of the mailbox is 30 minutes overdue, so the mailbox is planned again.
  await setDue(overdue.id, start - HOUR / 2);
  await dispatchIntent({ ...world.deps, now: () => start }, world.owner.ws, overdue.id);
  const planned = await state(limited.id);
  expect(planned.due).toBeGreaterThanOrEqual(retryAt);
  expect(planned.armed).toBeGreaterThanOrEqual(retryAt);
  expect(world.submissions(people[0]?.email ?? '')).toBe(0);

  // A held message with a retry time still ahead keeps it through a pause and resume.
  await world.arrange(
    `update coldoutbox.send_intents set status = 'held', reason = 'sender_hold' where id = '${limited.id}';
     delete from coldoutbox.send_schedule where intent_id = '${limited.id}'`,
  );
  await world.ok('POST', `${c.base}/sending/pause`, {});
  await world.ok('POST', `${c.base}/sending/resume`, {});
  const resumed = await state(limited.id);
  expect(resumed.status).toBe('scheduled');
  expect(resumed.due).toBe(planned.due);
  expect(resumed.armed).toBe(planned.due);
});
