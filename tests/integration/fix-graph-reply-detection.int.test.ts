/**
 * Microsoft replies that share nothing with the outreach but the reply headers (another address, another
 * conversation, a changed subject) still stop the follow-up, and unrelated mail stays in the mailbox.
 * Simulated Microsoft mailbox and synthetic .test addresses only.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { OutreachWorld } from '../support/outreach-world.ts';
import type { SimMessage } from '../support/mail-simulator.ts';

const SENDER = 'sam@team.outlook.test';
const world = new OutreachWorld(inject('testCluster'), [SENDER]);

const PEOPLE = {
  all: 'ada@all.test',
  sender: 'ben@sender.test',
  subject: 'cy@subject.test',
  thread: 'dee@thread.test',
  quiet: 'eli@quiet.test',
  auto: 'fay@auto.test',
  refusal: 'gus@refusal.test',
  early: 'hana@early.test',
} as const;
type Person = keyof typeof PEOPLE;

const leads = new Map<Person, string>();
let campaignId = '';
let beforeOutreach: SimMessage;
const unrelated: SimMessage[] = [];

const original = (person: Person): SimMessage => {
  const found = world.sentTo(PEOPLE[person])[0];
  if (!found) throw new Error(`nothing sent to ${PEOPLE[person]}`);
  return found.message;
};

const deliver = (input: {
  from: string;
  subject: string;
  text?: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string[];
  headers?: { name: string; value: string }[];
}): SimMessage =>
  world.sim.deliver(SENDER, {
    to: [{ address: SENDER }],
    text: 'Thanks, can you tell me more?',
    date: new Date(),
    ...input,
    from: { address: input.from },
  });

/** A reply a mail program would thread: it names the message it answers. */
const answering = (person: Person) => {
  const sent = original(person);
  return { inReplyTo: sent.messageIdHeader, references: [sent.messageIdHeader] };
};

const followUp = (person: Person) => world.intent(campaignId, leads.get(person) ?? '', 'follow_up_1');

const stored = (message: SimMessage) =>
  world.sql<{ auto_kind: string | null }>(
    `select auto_kind from coldoutbox.mail_messages where provider_message_id = $1`,
    [message.id],
  );

/** What was asked of Graph about one message: the query of each request for it. */
const reads = (message: SimMessage) =>
  world.sim.requests
    .filter((r) => r.path === `/graph/me/messages/${message.id}`)
    .map((r) => decodeURIComponent(r.query ?? ''));

const replies = new Map<Person, SimMessage>();

beforeAll(async () => {
  await world.start('graph-replies');
  for (const person of Object.keys(PEOPLE) as Person[])
    leads.set(person, await world.addLead(PEOPLE[person], { firstName: person, company: `Co ${person}` }));
  const campaign = await world.campaign({ name: 'Replies', leadIds: [...leads.values()] });
  campaignId = campaign.id;
  await world.run(campaign.base);
  beforeOutreach = world.sim.deliver(SENDER, {
    from: { address: 'old@private.test' },
    subject: 'Before any outreach',
    text: 'private',
    date: new Date(Date.now() - 3_600_000),
  });
  await world.sync(SENDER);
  for (const person of Object.keys(PEOPLE) as Person[])
    if (person !== 'early') await world.sendInitial(campaignId, leads.get(person) ?? '');

  // Answered before the mailbox has synced the Sent copy, so only the Message-ID ColdOutbox chose is known.
  expect(await world.dispatchNow((await world.intent(campaignId, leads.get('early') ?? '', 'initial')).id)).toBe(
    'accepted',
  );
  replies.set('early', deliver({ from: 'hana.home@elsewhere.test', subject: 'Quick question', ...answering('early') }));

  replies.set('all', deliver({ from: 'ada.home@elsewhere.test', subject: 'A new topic', ...answering('all') }));
  replies.set(
    'sender',
    deliver({
      from: 'assistant@elsewhere.test',
      subject: `Re: ${original('sender').subject}`,
      threadId: original('sender').threadId,
      ...answering('sender'),
    }),
  );
  replies.set(
    'subject',
    deliver({
      from: PEOPLE.subject,
      subject: 'Something else entirely',
      threadId: original('subject').threadId,
      ...answering('subject'),
    }),
  );
  replies.set(
    'thread',
    deliver({ from: PEOPLE.thread, subject: `Re: ${original('thread').subject}`, ...answering('thread') }),
  );
  replies.set(
    'auto',
    deliver({
      from: 'fay.desk@elsewhere.test',
      subject: 'Automatic reply: away',
      text: 'I am out of the office until next week.',
      headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
      ...answering('auto'),
    }),
  );
  // References only, as some mail programs send it.
  replies.set(
    'refusal',
    deliver({
      from: 'gus.home@elsewhere.test',
      subject: 'Stop',
      text: 'Please remove me from your list and do not email me again.',
      references: [original('refusal').messageIdHeader],
    }),
  );
  unrelated.push(
    deliver({ from: 'stranger@other.test', subject: `Re: ${original('quiet').subject}`, text: 'private one' }),
    deliver({
      from: 'friend@private.test',
      subject: `Re: ${original('quiet').subject}`,
      text: 'private two',
      inReplyTo: '<someone-elses@private.test>',
      references: ['<someone-elses@private.test>'],
    }),
  );
  await world.sync(SENDER);
}, 240_000);

afterAll(async () => {
  await world.stop();
});

describe('a Microsoft reply linked only by its reply headers', () => {
  it.each([
    ['another address, conversation and subject', 'all'],
    ['another address', 'sender'],
    ['a changed subject', 'subject'],
    ['another conversation', 'thread'],
    ['another address, before the Sent copy was synced', 'early'],
    ['an explicit refusal from another address', 'refusal'],
  ] as const)('stops the follow-up: %s', async (_name, person) => {
    expect(await stored(replies.get(person) as SimMessage)).toEqual([{ auto_kind: null }]);
    const intent = await followUp(person);
    expect(intent).toMatchObject({ status: 'cancelled' });
    await world.dispatchNow(intent.id);
    expect(world.submissions(PEOPLE[person])).toBe(1);
  });

  it('puts a refusing address on the do-not-contact list and holds the person written to', async () => {
    expect(await world.suppressionReason('gus.home@elsewhere.test')).not.toBeNull();
    // Not provably their request, so a hold for a person to decide, not a permanent entry.
    expect(await world.ok('POST', '/do-not-contact/check', { email: PEOPLE.refusal })).toMatchObject({
      blocked: false,
      activeHolds: 1,
    });
  });

  it('keeps an automatic reply as automatic, not as an answer', async () => {
    const [row] = await stored(replies.get('auto') as SimMessage);
    expect(row?.auto_kind).toMatch(/^(out_of_office|auto_reply)$/);
    expect((await followUp('auto')).reason).not.toBe('replied');
  });
});

describe('unrelated mail', () => {
  it('is not kept, has only its headers read, and changes nothing for the person it resembles', async () => {
    for (const message of unrelated) {
      expect(await stored(message)).toEqual([]);
      expect(reads(message).length).toBeGreaterThan(0);
      for (const query of reads(message)) expect(query).toBe('?$select=internetMessageHeaders');
    }
    const intent = await followUp('quiet');
    expect(intent.status).toBe('scheduled');
    await world.delayPassed(intent.id);
    expect(await world.dispatchNow(intent.id)).toBe('accepted');
  });

  it('received before the first outreach is not opened at all', async () => {
    expect(await stored(beforeOutreach)).toEqual([]);
    expect(reads(beforeOutreach)).toEqual([]);
  });
});
