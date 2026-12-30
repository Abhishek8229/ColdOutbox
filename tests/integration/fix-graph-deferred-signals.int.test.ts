/**
 * A Microsoft message whose details could not be read at first must end with the same protection as one read at
 * once: its absence with the return date, or its permanent bounce. Simulated mailbox, synthetic .test addresses.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { runMailboxSync } from '../../apps/worker/src/jobs/mailbox-sync.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const SENDER = 'sam@team.outlook.test';
const world = new OutreachWorld(inject('testCluster'), [SENDER]);
const PEOPLE = { ben: 'ben@header.test', cy: 'cy@own.test' } as const;
type Person = keyof typeof PEOPLE;
const leads = new Map<Person, string>();
let campaignId = '';

const run = () => runMailboxSync(world.deps.sync, world.owner.ws, world.mailbox(SENDER), new AbortController().signal);
/** Arrange time only: every delayed retry is due now. */
const makeDue = () =>
  world.arrange(
    `update coldoutbox.mailbox_sync_state set cursor = jsonb_set(cursor, '{deferred}',
       (select coalesce(jsonb_agg(e || '{"next": 0}'::jsonb), '[]'::jsonb)
          from jsonb_array_elements(cursor->'deferred') e))
      where jsonb_typeof(cursor->'deferred') = 'array'`,
  );
/** One failed detail read, then a successful retry. */
const readOneRetryLater = async (id: string) => {
  world.sim.fail('microsoft', new RegExp(`/graph/me/messages/${id}$`), 500, 1);
  await run();
  await makeDue();
  await run();
  await run();
};
const sentTo = (person: Person) => {
  const found = world.sentTo(PEOPLE[person])[0];
  if (!found) throw new Error(`nothing sent to ${PEOPLE[person]}`);
  return found.message;
};

beforeAll(async () => {
  await world.start('graph-deferred-signals');
  for (const person of Object.keys(PEOPLE) as Person[])
    leads.set(person, await world.addLead(PEOPLE[person], { firstName: person, company: `Co ${person}` }));
  const campaign = await world.campaign({ name: 'Deferred signals', leadIds: [...leads.values()] });
  campaignId = campaign.id;
  await world.run(campaign.base);
  for (const person of Object.keys(PEOPLE) as Person[]) await world.sendInitial(campaignId, leads.get(person) ?? '');
}, 120_000);
afterAll(async () => {
  await world.stop();
});

describe('a signal in a message read on retry', () => {
  it('holds the person until the return date of their automatic reply, so nothing is sent', async () => {
    const sent = sentTo('ben');
    const back = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
    const reply = world.sim.deliver(SENDER, {
      from: { address: PEOPLE.ben },
      to: [{ address: SENDER }],
      subject: `Automatic reply: ${sent.subject}`,
      text: `I am out of office. I will be back on ${back}.`,
      date: new Date(),
      inReplyTo: sent.messageIdHeader,
      references: [sent.messageIdHeader],
      headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
    });
    await readOneRetryLater(reply.id);

    const holds = await world.sql<{ until_on: string | null }>(
      `select until_on::text from coldoutbox.protection_holds where reason = 'out_of_office' and released_at is null`,
    );
    expect(holds).toEqual([{ until_on: back }]);
    const intent = await world.intent(campaignId, leads.get('ben') ?? '', 'follow_up_1');
    await world.delayPassed(intent.id);
    await world.dispatchNow(intent.id);
    expect(world.submissions(PEOPLE.ben)).toBe(1);
  });

  it('puts a permanently bounced address on the do-not-contact list', async () => {
    const sent = sentTo('cy');
    const report = world.sim.deliver(SENDER, {
      from: { address: 'postmaster@own.test' },
      to: [{ address: SENDER }],
      subject: `Undeliverable: ${sent.subject}`,
      text: `Delivery has failed to these recipients:\n${PEOPLE.cy}\n550 5.1.1 user unknown`,
      date: new Date(),
      threadId: sent.threadId,
      inReplyTo: sent.messageIdHeader,
      references: [sent.messageIdHeader],
      headers: [{ name: 'Content-Type', value: 'multipart/report; report-type=delivery-status' }],
    });
    await readOneRetryLater(report.id);

    const listed = await world.sql<{ reason: string }>(`select reason from coldoutbox.suppressions`);
    expect(listed.map((s) => s.reason)).toEqual(['delivery_failure']);
  });
});
