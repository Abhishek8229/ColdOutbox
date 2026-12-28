/**
 * Microsoft Graph lists carry no reply headers. A reply to a Compose email that lands in a new conversation is
 * still found by its headers, and unrelated mail from the same address stays out. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { OutreachWorld } from '../support/outreach-world.ts';

const SENDER = 'sam@team.outlook.test';
const PERSON = 'nora@person.test';
const world = new OutreachWorld(inject('testCluster'), [SENDER]);
let messageId = '';

beforeAll(async () => {
  await world.start('graph');
  const sent = await world.compose(PERSON, SENDER);
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  expect(await world.dispatchNow((sent.body as { intentId: string }).intentId)).toBe('accepted');
  await world.sync(SENDER);
  messageId = world.sentTo(PERSON)[0]?.message.messageIdHeader ?? '';
  expect(messageId).not.toBe('');
}, 120_000);

afterAll(async () => {
  await world.stop();
});

const stored = () =>
  world.sql<{ subject: string }>(
    `select subject from coldoutbox.mail_messages where direction = 'inbound' and removed_at is null order by subject`,
  );

describe('replies linked only by their headers', () => {
  it('keeps a new-conversation reply through either header, and nothing unrelated', async () => {
    const from = { address: PERSON };
    const to = [{ address: SENDER }];
    world.sim.deliver(SENDER, { from, to, subject: 'By in-reply-to', text: 'Yes', inReplyTo: messageId });
    world.sim.deliver(SENDER, { from, to, subject: 'By references', text: 'Yes', references: [messageId] });
    world.sim.deliver(SENDER, { from, to, subject: 'Unrelated plans', text: 'Lunch?' });
    await world.sync(SENDER);
    expect((await stored()).map((r) => r.subject)).toEqual(['By in-reply-to', 'By references']);
  });
});
