/**
 * A reviewed resume of a safety pause lets legitimate sending continue: the reviewed failures stay on record
 * and keep their recipients blocked, and a new permanent failure pauses the campaign again.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'));
beforeAll(async () => {
  await world.start('fix-safety-resume');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

interface Person {
  id: string;
  email: string;
}

/** Launch `total` people, send the first `contacted` initials, then report permanent bounces for two of them. */
async function pausedBySafety(tag: string, sender: string, total: number, contacted: number) {
  const people: Person[] = [];
  for (let i = 0; i < total; i += 1) {
    const email = `p${String(i)}@${tag}${String(i)}.test`;
    people.push({ email, id: await world.addLead(email, { firstName: `P${String(i)}` }) });
  }
  const c = await world.campaign({
    name: `Safety ${tag}`,
    leadIds: people.map((p) => p.id),
    mailboxes: [sender],
    followUps: 0,
  });
  await world.run(c.base);
  for (const p of people.slice(0, contacted)) await world.sendInitial(c.id, p.id, sender);
  for (const p of people.slice(0, 2)) world.sim.bounce(sender, p.email);
  await world.sync(sender);
  expect(await view(c.base)).toEqual({ runState: 'paused', pauseReason: 'safety' });
  return { c, people, rest: people.slice(contacted) };
}

async function view(base: string) {
  const v = await world.ok('GET', `${base}/sending`);
  return { runState: String(v.runState), pauseReason: v.pauseReason as string | null };
}

const resume = async (base: string) => {
  await world.ok('POST', `${base}/sending/resume`, { note: 'Checked the list and removed the bad addresses.' });
};

const send = async (campaignId: string, person: Person | undefined) =>
  world.dispatchNow((await world.intent(campaignId, person?.id ?? '', 'initial')).id);

const campaignRow = async (id: string) =>
  (
    await world.sql<{ frozen: boolean; acknowledged: string[] | null }>(
      `select gradual_frozen_at is not null as frozen, safety_evidence->'acknowledged' as acknowledged
         from coldoutbox.campaigns where id = $1`,
      [id],
    )
  )[0];

const failures = async () =>
  (
    await world.sql<{ n: number }>(`select count(*)::int as n from coldoutbox.recipient_events
      where kind = 'delivery_failure'`)
  )[0]?.n ?? 0;

describe('a reviewed safety pause', () => {
  it('continues through dispatch and sync, keeps the evidence, and pauses again on a new failure', async () => {
    const sender = 'one@alpha.test';
    const { c, people, rest } = await pausedBySafety('again', sender, 8, 4);
    const before = await failures();
    await resume(c.base);

    expect(await send(c.id, rest[0])).toBe('accepted');
    await world.sync(sender);
    expect(await view(c.base)).toEqual({ runState: 'running', pauseReason: null });
    expect(await send(c.id, rest[1])).toBe('accepted');
    await world.sync(sender);

    // The reviewed reports are all still there, and they no longer keep gradual sending frozen.
    expect(await failures()).toBe(before);
    const reviewed = await campaignRow(c.id);
    expect(reviewed?.frozen).toBe(false);
    expect(reviewed?.acknowledged).toHaveLength(2);
    // A recipient whose address failed stays blocked for new mail.
    const composed = await world.compose(people[0]?.email ?? '');
    expect(composed.status).toBeGreaterThanOrEqual(400);

    // One new permanent failure after a two-failure review pauses the campaign again.
    world.sim.bounce(sender, rest[0]?.email ?? '');
    await world.sync(sender);
    expect(await view(c.base)).toEqual({ runState: 'paused', pauseReason: 'safety' });
    const paused = await world.ok('GET', `${c.base}/sending`);
    expect(paused.safety.failures).toBe(3);
    expect((await campaignRow(c.id))?.acknowledged).toHaveLength(2);
    expect(await send(c.id, rest[2])).not.toBe('accepted');
    expect(world.submissions(rest[2]?.email ?? '')).toBe(0);

    // A second review covers the new one too; a manual pause and resume keeps what was reviewed.
    await resume(c.base);
    await world.ok('POST', `${c.base}/sending/pause`, {});
    await resume(c.base);
    expect((await campaignRow(c.id))?.acknowledged).toHaveLength(3);
    expect(await send(c.id, rest[2])).toBe('accepted');
    expect((await view(c.base)).runState).toBe('running');
  });

  it('reviews the failures in the window when the pause recorded no list of them', async () => {
    const sender = 'one@beta.test';
    const { c, rest } = await pausedBySafety('legacy', sender, 6, 4);
    await world.arrange(
      `update coldoutbox.campaigns set safety_evidence = safety_evidence - 'failed' - 'acknowledged'
        where id = '${c.id}'`,
    );
    await resume(c.base);
    await world.sync(sender);
    expect(await view(c.base)).toEqual({ runState: 'running', pauseReason: null });
    expect(await send(c.id, rest[0])).toBe('accepted');
  });
});
