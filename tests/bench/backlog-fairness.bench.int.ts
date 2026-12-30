/**
 * How long a healthy message waits behind a backlog whose sending domain has neither SPF nor DKIM, and after that
 * domain recovers. Dispatcher passes, decisions and seconds; a pass starts every DISPATCH_SECONDS (5) at the
 * earliest and claims 25 due messages. Run by hand: pnpm test:bench backlog. BACKLOG sets the size (5,000).
 * Synthetic .test addresses and local provider doubles only.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { BacklogWorld } from '../support/backlog-world.ts';

const BACKLOG = Number(process.env.BACKLOG ?? 5000);
/** 'first' stops after the first measurement, which is enough for a large backlog on slow code. */
const PHASES = process.env.BACKLOG_PHASES ?? 'all';
const HEALTHY = 'one@alpha.test';
const BLOCKED = 'one@beta.test';
const world = new BacklogWorld(inject('testCluster'), [HEALTHY, BLOCKED]);
const report: Record<string, unknown> = { backlog: BACKLOG };

beforeAll(async () => {
  await world.startLive('backlog-bench');
  await world.checkDomains();
}, 300_000);

afterAll(async () => {
  console.log(`BACKLOG_REPORT ${JSON.stringify(report)}`);
  await world.stop();
});

/** Passes until one more message from the healthy mailbox is accepted. */
async function untilHealthy(name: string): Promise<void> {
  const began = performance.now();
  const passes = await world.passesUntilSent(HEALTHY);
  const outcomes: Record<string, number> = {};
  for (const r of passes) for (const [k, v] of Object.entries(r.outcomes)) outcomes[k] = (outcomes[k] ?? 0) + v;
  report[name] = {
    passes: passes.length,
    outcomes,
    processingSeconds: Math.round((performance.now() - began) / 100) / 10,
    secondsAtFiveSecondInterval: Math.round(passes.reduce((s, r) => s + Math.max(5, r.seconds ?? 0), 0)),
  };
}
describe('backlog of an unauthenticated sending domain', () => {
  it('measures the wait of a healthy message', async () => {
    let began = performance.now();
    const healthy = await world.backlog('healthy', HEALTHY, 10);
    const blocked = await world.backlog('blocked', BLOCKED, BACKLOG);
    report.seedSeconds = Math.round((performance.now() - began) / 1000);
    world.broken.add('beta.test');
    await world.checkDomains();
    const park = () =>
      world.arrange(`update coldoutbox.send_intents set due_at = now() + interval '1 hour'
        where campaign_id = '${healthy}' and status = 'scheduled';
      update coldoutbox.send_schedule s set due_at = i.due_at from coldoutbox.send_intents i
        where i.id = s.intent_id and i.campaign_id = '${healthy}'`);

    await park();
    await world.due([blocked], 120);
    await world.due([healthy], 60, 1);
    await untilHealthy('firstFailure');
    if (PHASES === 'first') return;

    // Fifteen minutes later: everything that waited is due again, with another healthy message behind it.
    await world.restCapacity();
    began = performance.now();
    while ((await world.pass()).fetched > 0 && performance.now() - began < 600_000);
    await world.due([blocked], 120);
    await world.due([healthy], 60, 1);
    await untilHealthy('retryCycle');
    expect(await world.count(`sender_email = '${BLOCKED}' and submitted_at is not null`)).toBe(0);

    // The domain is fixed; the whole backlog comes due and a healthy message stands behind it.
    await world.restCapacity();
    while ((await world.pass()).fetched > 0);
    world.broken.clear();
    await world.checkDomains();
    await world.due([blocked], 120);
    await world.due([healthy], 60, 1);
    await untilHealthy('afterRecovery');
  }, 1_700_000);
});
