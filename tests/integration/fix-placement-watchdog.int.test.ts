/**
 * An accepted placement test goes to an address that is not a lead, so nothing watches it: no schedule
 * entry, no repeated mailbox sync and no "not in the Sent folder" warning, including for one accepted
 * while it still had a watchdog.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'));
beforeAll(async () => {
  await world.start('fix-placement');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const ADDRESS = 'check@placement.test';

it('parks an accepted placement test and never warns about the Sent folder', async () => {
  await world.ok('POST', '/placement-tests/addresses', { address: ADDRESS });
  const queued = await world.ok('POST', '/placement-tests', {
    operationKey: `op_${randomUUID().replace(/-/g, '')}`,
    mailboxId: world.mailbox('one@alpha.test'),
    address: ADDRESS,
    subject: 'Placement check',
    body: 'A manual placement test.',
    confirm: true,
  });
  const id = String(queued.intentId);
  expect(await dispatchIntent(world.deps, world.owner.ws, id)).toBe('accepted');
  const armed = async () =>
    (await world.sql(`select 1 from coldoutbox.send_schedule where intent_id = $1`, [id])).length;
  expect(await armed()).toBe(0);

  // One accepted before this rule still carries its watchdog: a day later it is only parked.
  await world.arrange(
    `insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
     values ('${id}', '${world.owner.ws}', now())`,
  );
  const later = Date.now() + 25 * 3_600_000;
  expect(await dispatchIntent({ ...world.deps, now: () => later }, world.owner.ws, id)).toBe('skipped');
  expect(await armed()).toBe(0);
  const warnings = await world.sql(
    `select 1 from coldoutbox.notifications where workspace_id = $1 and title like '%not in the Sent folder%'`,
    [world.owner.ws],
  );
  expect(warnings).toHaveLength(0);
  expect(world.submissions(ADDRESS)).toBe(1);
});
