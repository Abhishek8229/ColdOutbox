/**
 * Compose follows the sending mailbox's website switch and the current workspace website. Synthetic data only.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-unsafe-return */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { OutreachWorld } from '../support/outreach-world.ts';

const BOX = 'one@alpha.test';
const OTHER = 'two@alpha.test';
const world = new OutreachWorld(inject('testCluster'), [BOX, OTHER]);
const LINK = 'https://portfolio.example/?ref=box-one';

beforeAll(async () => {
  await world.start('links');
  await world.ok('PUT', '/website/attribution', {
    enabled: true,
    site: 'portfolio.example',
    plainText: 'as_written',
  });
  await world.ok('PUT', `/website/mailboxes/${world.mailbox(BOX)}/link`, { url: LINK });
  await world.ok('PUT', `/website/mailboxes/${world.mailbox(OTHER)}/link`, {
    url: 'https://portfolio.example/?ref=box-two',
  });
}, 120_000);

afterAll(async () => {
  await world.stop();
});

async function preview(body: string) {
  const content = { mailboxId: world.mailbox(BOX), recipient: 'kim@person.test', subject: 'Hi', body, signature: '' };
  const draft = await world.ok('POST', '/compose/drafts', { content });
  return world.ok('POST', '/compose/preview', { composeId: draft.id, content, schedule: null });
}

describe('website links in Compose', () => {
  it('uses the mailbox’s own link only while its switch is on and it matches the website', async () => {
    expect((await preview('My work: portfolio.example')).links).toEqual([LINK]);
    const foreign = await preview('See https://portfolio.example/?ref=box-two');
    expect(foreign.ok).toBe(false);
    expect(JSON.stringify(foreign.blockers)).toContain('another mailbox');

    await world.ok('DELETE', `/website/mailboxes/${world.mailbox(BOX)}/link`);
    const off = await preview('My work: portfolio.example');
    expect([off.links, off.html]).toEqual([[], false]);

    await world.ok('PUT', `/website/mailboxes/${world.mailbox(BOX)}/link`, { url: LINK });
    await world.ok('PUT', '/website/attribution', { enabled: true, site: 'moved.example', plainText: 'as_written' });
    expect((await preview('My work: moved.example and portfolio.example')).links).toEqual([]);
    const settings = await world.ok('GET', '/website');
    expect(
      (settings.codes as { outdated: boolean; url: string | null }[]).filter((c) => c.url).map((c) => c.outdated),
    ).toEqual([true, true]);
  });
});
