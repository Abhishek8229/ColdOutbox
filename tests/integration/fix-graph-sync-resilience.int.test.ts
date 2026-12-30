/**
 * One Microsoft message whose details cannot be read must not hold up the rest of the mailbox, and nobody is
 * followed up while it could be their reply. Throttling and outages still back the whole sync off. Simulated
 * Microsoft mailbox and synthetic .test addresses only.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { runMailboxSync } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { OutreachWorld } from '../support/outreach-world.ts';
import type { SimMessage } from '../support/mail-simulator.ts';

const SENDER = 'sam@team.outlook.test';
const world = new OutreachWorld(inject('testCluster'), [SENDER]);

const PEOPLE = {
  ada: 'ada@all.test',
  ben: 'ben@header.test',
  cy: 'cy@own.test',
  dee: 'dee@waiting.test',
  eve: 'eve@later.test',
} as const;
type Person = keyof typeof PEOPLE;

const leads = new Map<Person, string>();
let campaignId = '';
/** Ben answers from an unknown address in a new conversation: only the headers link it. */
let hidden: SimMessage;
/** Cy answers from the address written to: known from the list, its headers and text unread. */
let own: SimMessage;

const original = (person: Person): SimMessage => {
  const found = world.sentTo(PEOPLE[person])[0];
  if (!found) throw new Error(`nothing sent to ${PEOPLE[person]}`);
  return found.message;
};

const deliver = (input: {
  from: string;
  subject: string;
  folder?: string;
  answers?: Person;
  threadId?: string;
}): SimMessage => {
  const sent = input.answers ? original(input.answers) : null;
  return world.sim.deliver(SENDER, {
    from: { address: input.from },
    to: [{ address: SENDER }],
    subject: input.subject,
    text: 'Thanks, can you tell me more?',
    date: new Date(),
    ...(input.folder ? { folder: input.folder } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(sent ? { inReplyTo: sent.messageIdHeader, references: [sent.messageIdHeader] } : {}),
  });
};

/** A transient or permanent failure of every request for one message. */
const breakMessage = (message: SimMessage, status = 500) => {
  world.sim.fail('microsoft', new RegExp(`/graph/me/messages/${message.id}$`), status, 1000);
};
const breakAllMessages = (status: number, retryAfter?: number) => {
  world.sim.fail('microsoft', /\/graph\/me\/messages\//, status, 1000, retryAfter);
};

const run = () => runMailboxSync(world.deps.sync, world.owner.ws, world.mailbox(SENDER), new AbortController().signal);

const requests = (message: SimMessage) =>
  world.sim.requests.filter((r) => r.path === `/graph/me/messages/${message.id}`).length;
const allMessageRequests = () => world.sim.requests.filter((r) => r.path.startsWith('/graph/me/messages/')).length;

interface State {
  deferred: { id: string; tries: number }[] | null;
  failures: number;
  last_error: string | null;
  coverage: string;
  success: string | null;
  wait_seconds: number | null;
}
const state = async (): Promise<State> => {
  const [row] = await world.sql<State & Record<string, unknown>>(
    `select s.cursor->'deferred' as deferred, s.consecutive_failures as failures, s.last_error, s.coverage,
            s.last_success_at::text as success,
            extract(epoch from sc.next_sync_at - now())::float as wait_seconds
       from coldoutbox.mailbox_sync_state s
       join coldoutbox.mailbox_sync_schedule sc on sc.mailbox_id = s.mailbox_id`,
  );
  if (!row) throw new Error('no sync state');
  return row;
};
const deferredIds = async () => ((await state()).deferred ?? []).map((d) => d.id).sort();

/** Arrange time only: every delayed retry is due now. */
const makeDue = () =>
  world.arrange(
    `update coldoutbox.mailbox_sync_state set cursor = jsonb_set(cursor, '{deferred}',
       (select coalesce(jsonb_agg(e || '{"next": 0}'::jsonb), '[]'::jsonb)
          from jsonb_array_elements(cursor->'deferred') e))
      where jsonb_typeof(cursor->'deferred') = 'array'`,
  );

const stored = async (messages: SimMessage[]) =>
  world.sql<{ provider_message_id: string; body_state: string }>(
    `select provider_message_id, body_state from coldoutbox.mail_messages
      where provider_message_id = any($1::text[])`,
    [messages.map((m) => m.id)],
  );
const bodyState = async (message: SimMessage) => (await stored([message]))[0]?.body_state ?? null;

const inboxLink = async () => {
  const [row] = await world.sql<{ delta_link: string | null; next_link: string | null }>(
    `select delta_link, next_link from coldoutbox.mailbox_folders where well_known = 'inbox'`,
  );
  return row;
};

const followUp = (person: Person) => world.intent(campaignId, leads.get(person) ?? '', 'follow_up_1');
const dispatchFollowUp = async (person: Person) => {
  const intent = await followUp(person);
  await world.delayPassed(intent.id);
  await world.dispatchNow(intent.id);
  return followUp(person);
};

beforeAll(async () => {
  await world.start('graph-resilience');
  for (const person of Object.keys(PEOPLE) as Person[])
    leads.set(person, await world.addLead(PEOPLE[person], { firstName: person, company: `Co ${person}` }));
  const campaign = await world.campaign({ name: 'Resilience', leadIds: [...leads.values()] });
  campaignId = campaign.id;
  await world.run(campaign.base);
  for (const person of Object.keys(PEOPLE) as Person[]) await world.sendInitial(campaignId, leads.get(person) ?? '');
}, 120_000);

afterAll(async () => {
  await world.stop();
});

describe('a message that cannot be read', () => {
  it('does not stop the other messages, and nobody is followed up while it could be their reply', async () => {
    const before = { link: (await inboxLink())?.delta_link, success: (await state()).success };
    const good = deliver({ from: PEOPLE.ada, subject: 'Yes please', answers: 'ada' });
    hidden = deliver({ from: 'ben.home@elsewhere.test', subject: 'A new topic', answers: 'ben' });
    own = deliver({ from: PEOPLE.cy, subject: 'Another day', answers: 'cy' });
    const filed = deliver({ from: PEOPLE.ada, subject: 'In junk', folder: 'junkemail' });
    breakMessage(hidden);
    breakMessage(own);

    await run();

    expect(await bodyState(good)).toBe('stored');
    expect(await bodyState(filed)).toBe('stored');
    // Known by its sender: kept from the message list at once, its text still to be read.
    expect(await bodyState(own)).toBe('pending');
    // Nothing is stored about a message that may be unrelated; only its provider ID is remembered.
    expect(await bodyState(hidden)).toBeNull();
    expect(await deferredIds()).toEqual([hidden.id, own.id].sort());
    const link = await inboxLink();
    expect(link?.next_link).toBeNull();
    expect(link?.delta_link).not.toBe(before.link);
    // Not a successful refresh.
    expect(await state()).toMatchObject({
      last_error: 'partial_coverage',
      success: before.success,
      coverage: 'partial',
    });

    expect((await followUp('ada')).status).toBe('cancelled');
    expect((await followUp('cy')).status).toBe('cancelled');
    for (const person of ['ben', 'dee'] as const) {
      expect(await dispatchFollowUp(person)).toMatchObject({ status: 'scheduled', reason: 'waiting_for_sync' });
      expect(world.submissions(PEOPLE[person])).toBe(1);
    }
  });

  it('is retried a limited number of times, never before it is due, and then held for a person', async () => {
    const counts = () => [requests(hidden), requests(own)];
    expect(counts()).toEqual([1, 1]);
    await run();
    expect(counts()).toEqual([1, 1]);

    for (let i = 0; i < 8; i += 1) {
      await makeDue();
      await run();
    }
    expect(counts()).toEqual([6, 6]);
    expect((await state()).deferred?.map((d) => d.tries)).toEqual([6, 6]);
    // Still remembered; the mailbox says its history is incomplete instead of retrying forever.
    expect(await deferredIds()).toEqual([hidden.id, own.id].sort());
    expect(await state()).toMatchObject({ failures: 0, coverage: 'partial' });
    expect(await bodyState(own)).toBe('not_kept');

    expect(await dispatchFollowUp('dee')).toMatchObject({ status: 'held', reason: 'sync_incomplete' });
    expect(world.submissions(PEOPLE.dee)).toBe(1);
  });

  it('is processed once it can be read, without duplicates, and sending continues', async () => {
    world.sim.clearFaults();
    // Any change to a message brings it back in the next delta round.
    world.sim.move(SENDER, hidden.id, 'archive');
    world.sim.markRead(SENDER, own.id);
    await run();
    await run();

    expect(await stored([hidden, own])).toHaveLength(2);
    expect(await bodyState(hidden)).toBe('stored');
    expect(await bodyState(own)).toBe('stored');
    expect((await followUp('ben')).status).toBe('cancelled');
    expect(world.submissions(PEOPLE.ben)).toBe(1);
    expect(await deferredIds()).toEqual([]);
    expect(await state()).toMatchObject({ failures: 0, coverage: 'complete', last_error: null });

    expect((await dispatchFollowUp('eve')).status).not.toBe('held');
    expect(world.submissions(PEOPLE.eve)).toBe(2);
  });

  it('is forgotten only when the provider says it no longer exists', async () => {
    const gone = deliver({ from: 'someone@elsewhere.test', subject: 'Short lived' });
    breakMessage(gone);
    await run();
    expect(await deferredIds()).toEqual([gone.id]);
    world.sim.deleteMessage(SENDER, gone.id);
    world.sim.clearFaults();
    // The first run sees it removed; the next one asks for it and gets "not found".
    await run();
    await run();
    expect(await deferredIds()).toEqual([]);
    expect(await state()).toMatchObject({ failures: 0, coverage: 'complete' });
  });
});

describe('problems of the whole mailbox', () => {
  const batch = (label: string) =>
    Array.from({ length: 6 }, (_, i) => deliver({ from: PEOPLE.ada, subject: `${label} ${String(i)}` }));

  it.each([
    { label: 'Throttled', status: 429, retryAfter: 900, error: 'rate_limited', atLeast: 890, atMost: 900, requests: 4 },
    {
      label: 'Outage',
      status: 503,
      retryAfter: undefined,
      error: 'provider_unavailable',
      atLeast: 50,
      atMost: 60,
      requests: 6,
    },
  ])('$label: backs the whole sync off and reads everything once afterwards', async (c) => {
    const messages = batch(c.label);
    const link = (await inboxLink())?.delta_link;
    const asked = allMessageRequests();
    breakAllMessages(c.status, c.retryAfter);

    expect(await run()).toBe('retry_later');
    const after = await state();
    expect(after).toMatchObject({ last_error: c.error, failures: 1 });
    expect(after.wait_seconds).toBeGreaterThan(c.atLeast);
    expect(after.wait_seconds).toBeLessThanOrEqual(c.atMost);
    // Not one bad message each: nothing is set aside, nothing is saved and the position has not moved.
    expect(after.deferred ?? []).toEqual([]);
    expect(await stored(messages)).toEqual([]);
    expect((await inboxLink())?.delta_link).toBe(link);
    // Throttling stops at once (four reads may be in flight); an outage is recognised at the third failure.
    expect(allMessageRequests() - asked).toBeLessThanOrEqual(c.requests);

    world.sim.clearFaults();
    await run();
    expect((await stored(messages)).map((r) => r.body_state)).toEqual(Array(6).fill('stored'));
    expect(await state()).toMatchObject({ failures: 0, coverage: 'complete', last_error: null });
  });

  it('pages on past a failing message and saves the final position', async () => {
    const messages = Array.from({ length: 60 }, (_, i) => deliver({ from: PEOPLE.ada, subject: `Page ${String(i)}` }));
    const bad = messages[0] as SimMessage;
    const link = (await inboxLink())?.delta_link;
    breakMessage(bad, 503);
    await run();

    const rows = await stored(messages);
    expect(rows).toHaveLength(60);
    expect(rows.filter((r) => r.body_state === 'stored')).toHaveLength(59);
    expect(await bodyState(bad)).toBe('pending');
    const saved = await inboxLink();
    expect(saved?.next_link).toBeNull();
    expect(saved?.delta_link).not.toBe(link);
    expect(await deferredIds()).toEqual([bad.id]);

    world.sim.clearFaults();
    await makeDue();
    await run();
    expect((await stored(messages)).filter((r) => r.body_state === 'stored')).toHaveLength(60);
    expect(await stored(messages)).toHaveLength(60);
    expect(messages.map(requests)).toEqual([2, ...Array<number>(59).fill(1)]);
    expect(await deferredIds()).toEqual([]);
    expect(await state()).toMatchObject({ failures: 0, coverage: 'complete', last_error: null });
  });

  it('does not take a few bad messages for an outage for ever', async () => {
    const messages = batch('Stubborn').slice(0, 3);
    for (const m of messages) breakMessage(m);
    for (let i = 0; i < 3; i += 1) expect(await run()).toBe('retry_later');
    expect(await stored(messages)).toEqual([]);
    await run();
    expect((await stored(messages)).map((r) => r.body_state)).toEqual(Array(3).fill('pending'));
    expect(await deferredIds()).toEqual(messages.map((m) => m.id).sort());
    world.sim.clearFaults();
  });
});
