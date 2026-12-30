/**
 * A backlog waiting on a sending domain with neither SPF nor DKIM must not keep other mail waiting, neither
 * while the domain keeps failing nor when it recovers. Real launch, dispatch and domain health job against the
 * local provider double and a scripted DNS resolver; synthetic .test addresses only. Sizes in the thousands:
 * tests/bench/backlog-fairness.bench.int.ts.
 */
import { randomUUID } from 'node:crypto';
import { deferDueMailboxMessages, withDbContext } from '@coldoutbox/db';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { BacklogWorld, type PassResult } from '../support/backlog-world.ts';

const HEALTHY = 'one@alpha.test';
const BLOCKED = 'one@beta.test';
const world = new BacklogWorld(inject('testCluster'), [HEALTHY, BLOCKED]);
/** Eight dispatcher passes of 25, decided one by one. */
const BACKLOG = [150, 50] as const;

let healthy: string;
let first: string;
let second: string;

beforeAll(async () => {
  await world.startLive('fix-backlog');
  await world.checkDomains();
  // One person a day at a company, which only the last test gives two people.
  healthy = await world.backlog('healthy', HEALTHY, 8, 1);
  first = await world.backlog('first', BLOCKED, BACKLOG[0]);
  second = await world.backlog('second', BLOCKED, BACKLOG[1]);
  // Every synthetic person is at their own company, so the company limit stays out of the other tests.
  await world.arrange(`update coldoutbox.send_intents set company_key = id::text where campaign_id = '${healthy}'`);
  await world.due([healthy, first, second], -3600);
}, 180_000);

afterAll(async () => {
  await world.stop();
});

const rows = (campaignId: string) =>
  world.sql<{ id: string; reason: string | null; wait: number; armed: boolean }>(
    `select i.id, i.reason, extract(epoch from i.due_at - now())::float8 as wait,
            s.due_at is not distinct from i.due_at as armed
       from coldoutbox.send_intents i left join coldoutbox.send_schedule s on s.intent_id = i.id
      where i.campaign_id = $1 and i.status = 'scheduled' order by i.due_at, i.id`,
    [campaignId],
  );

/** Arrange time only: make one message due. */
const dueOne = (id: string, secondsAgo: number) =>
  world.arrange(
    `update coldoutbox.send_intents set due_at = now() - interval '${String(secondsAgo)} seconds' where id = '${id}';
     update coldoutbox.send_schedule set due_at = now() - interval '${String(secondsAgo)} seconds' where intent_id = '${id}'`,
  );

const decisions = (passes: PassResult[]) =>
  passes.reduce((n, p) => n + Object.values(p.outcomes).reduce((a, b) => a + b, 0), 0);

/** Arrange time only: all of `first` due before all of `second`, so a pass meets one campaign's backlog at a time. */
const dueBacklog = async () => {
  await world.due([first], 121);
  await world.due([second], 120);
};

/** No address is ever written to twice. */
const noDuplicates = () => {
  const to = world.sim.sent.map((m) => m.to);
  expect(new Set(to).size).toBe(to.length);
};

describe('a large backlog on a failing sending domain', () => {
  it('leaves an ordinary queue paced by the mailbox gap, in its earlier order', async () => {
    const before = (await rows(healthy)).slice(0, 4).map((r) => r.id);
    for (const [i, id] of before.entries()) await dueOne(id, 60 - i);
    // One is sent; one decision moves the other three to the end of the gap.
    expect((await world.pass()).outcomes).toEqual({ accepted: 1, rescheduled: 1 });
    const waiting = (await rows(healthy)).filter((r) => r.reason === 'spacing');
    expect(waiting.map((r) => r.id)).toEqual(before.slice(1));
    for (const r of waiting) {
      expect(r.armed).toBe(true);
      expect(r.wait).toBeGreaterThan(60);
    }
    noDuplicates();
    await world.due([healthy], -3600);
  });

  it('lets a healthy message pass the backlog, at the first failure and on each retry', async () => {
    world.broken.add('beta.test');
    await world.checkDomains();
    for (const round of [1, 2]) {
      await world.restCapacity();
      await dueBacklog();
      await world.due([healthy], 60, 1);
      const passes = await world.passesUntilSent(HEALTHY);
      expect(passes.length, `round ${String(round)}`).toBe(1);
      // One decision for each campaign's backlog, and the healthy one.
      expect(decisions(passes)).toBe(3);
      for (const campaign of [first, second]) {
        const waiting = await rows(campaign);
        expect(waiting.length).toBe(campaign === first ? BACKLOG[0] : BACKLOG[1]);
        for (const r of waiting) {
          expect(r).toMatchObject({ reason: 'domain_unauthenticated', armed: true });
          // The retry interval holds for every message, not only the one looked at.
          expect(r.wait).toBeGreaterThan(14 * 60);
        }
      }
      expect((await world.pass()).fetched).toBe(0);
    }
    expect(await world.submittedBy(BLOCKED)).toBe(0);
  });

  it('moves only so many at once, the earliest first', async () => {
    await world.due([second], 60);
    const [target] = await world.sql<{ mailbox_id: string }>(
      `select mailbox_id from coldoutbox.send_intents where campaign_id = $1 limit 1`,
      [second],
    );
    const earliest = (await rows(second)).slice(0, 3).map((r) => r.id);
    const until = new Date(Date.now() + 15 * 60_000);
    const moved = await withDbContext(world.live.db, { workspaceId: world.owner.ws }, (tx) =>
      deferDueMailboxMessages(tx, {
        workspaceId: world.owner.ws,
        campaignId: second,
        mailboxId: target?.mailbox_id ?? '',
        simulated: false,
        now: new Date(),
        until,
        reason: 'domain_unauthenticated',
        replanBefore: null,
        limit: 3,
      }),
    );
    expect(moved).toBe(3);
    const later = (await rows(second)).filter((r) => r.wait > 0);
    expect(later.map((r) => r.id)).toEqual(earliest);
    await world.due([second], -3600);
  });

  it('never submits twice with several workers on one backlog', async () => {
    await world.restCapacity();
    await world.due([first, second], 120);
    await world.due([healthy], 60, 1);
    const before = await world.submittedBy(HEALTHY);
    const workers = [1, 2, 3].map(() => ({ ...world.live, workerId: randomUUID() }));
    for (let i = 0; i < 3; i += 1) await Promise.all(workers.map((w) => world.pass(w)));
    expect(await world.submittedBy(HEALTHY)).toBe(before + 1);
    expect(await world.submittedBy(BLOCKED)).toBe(0);
    noDuplicates();
    await world.due([healthy, first, second], -3600);
  });

  it('keeps a healthy message moving when the domain recovers and the backlog comes due', async () => {
    world.broken.clear();
    await world.checkDomains();
    await world.restCapacity();
    await dueBacklog();
    await world.due([healthy], 60, 1);
    const workers = [1, 2].map(() => ({ ...world.live, workerId: randomUUID() }));
    const before = await world.submittedBy(HEALTHY);
    for (let i = 0; i < 2; i += 1) await Promise.all(workers.map((w) => world.pass(w)));
    expect(await world.submittedBy(HEALTHY)).toBe(before + 1);
    // The mailbox gap still holds: one message from the recovered mailbox, the rest wait behind it.
    expect(await world.submittedBy(BLOCKED)).toBe(1);
    expect(await world.count(`sender_email = '${BLOCKED}' and status = 'scheduled' and reason = 'spacing'`)).toBe(
      BACKLOG[0] + BACKLOG[1] - 1,
    );
    noDuplicates();
  });

  it('keeps a company limit to the recipients it concerns', async () => {
    await world.restCapacity();
    const [a, b, c] = (await rows(healthy)).map((r) => r.id) as [string, string, string];
    await world.arrange(`update coldoutbox.send_intents set company_key = 'co' where id in ('${a}', '${b}')`);
    await dueOne(a, 60);
    expect((await world.pass()).outcomes).toEqual({ accepted: 1 });
    // Past the mailbox gap, still inside the company's day.
    await world.arrange(
      `update coldoutbox.send_intents set reserved_at = now() - interval '1 hour' where reserved_at > now() - interval '1 hour'`,
    );
    await dueOne(b, 60);
    await dueOne(c, 30);
    expect((await world.pass()).outcomes).toEqual({ rescheduled: 1, accepted: 1 });
    expect(await world.count(`id = '${b}' and reason = 'limit_company'`)).toBe(1);
    expect(await world.count(`id = '${c}' and submitted_at is not null`)).toBe(1);
    noDuplicates();
  });
});
