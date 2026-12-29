/**
 * Restoring a backup, stopping, pausing and installation maintenance must neither send a message twice nor
 * lose it. Real API, dispatch, mailbox sync and ops functions against a disposable database; the provider is
 * the local double. A crash is a send() that never returns. Synthetic .test addresses only.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';
import { applyRecoveryHold, withDbContext, claimDueIntentToken, dueIntents } from '@coldoutbox/db';
import { dispatchIntent, startDispatcher } from '../../apps/worker/src/jobs/dispatch.ts';
import { releaseRecovery, setMaintenance } from '../../apps/worker/src/ops/admin.ts';
import { TestBrowser } from '../support/api-harness.ts';
import { silentLogger } from '../support/db-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const ONE = 'one@alpha.test';
const cluster = inject('testCluster');
const world = new OutreachWorld(cluster, [ONE]);

const databaseUrl = () => {
  const url = new URL(cluster.adminUrl);
  url.pathname = `/${world.database.name}`;
  return url.toString();
};
const opsSettings = () => ({ DATABASE_MIGRATION_URL: databaseUrl() }) as Parameters<typeof setMaintenance>[0];
const maintenance = (on: boolean) => setMaintenance(opsSettings(), silentLogger, on, 'test maintenance');

/** What `ops restore` does to the data, then `ops recovery:release`; the owner signs in again. */
async function restoreAndRelease() {
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    await client.query('begin');
    await applyRecoveryHold(client, { backupId: 'fix-backup', snapshotAt: new Date().toISOString() });
    await client.query('commit');
  } finally {
    await client.end();
  }
  expect(await releaseRecovery(opsSettings(), silentLogger)).toBe(true);
  const [u] = await world.sql<{ subject: string; email: string; display_name: string }>(
    'select subject, email, display_name from coldoutbox.users where id = $1',
    [world.owner.userId],
  );
  if (!u) throw new Error('owner not found');
  const browser = new TestBrowser(world.h.app);
  await browser.signIn(world.h.keys, { sub: u.subject, email: u.email, name: u.display_name, givenName: 'Owner' });
  world.owner = { ...world.owner, browser };
}

let seq = 0;
async function launched(followUps: 1 | 2 = 1) {
  seq += 1;
  const email = `person${String(seq)}@co${String(seq)}.test`;
  const leadId = await world.addLead(email, { firstName: 'Ann', company: `Co ${String(seq)}` });
  const c = await world.campaign({ name: `Fix ${String(seq)}`, leadIds: [leadId] });
  if (followUps === 2) {
    const d = await world.ok('GET', c.base);
    const settings = structuredClone(d.settings);
    settings.sequence.followUps = 2;
    settings.sequence.followUp2 = { subject: '', body: 'One last note.', delayDays: 1 };
    await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings });
  }
  await world.run(c.base);
  const initial = await world.intent(c.id, leadId, 'initial');
  return { ...c, leadId, email, intentId: initial.id };
}

async function state(intentId: string) {
  const [row] = await world.sql<{ status: string; reason: string | null; armed: number; due: boolean | null }>(
    `select status, reason,
            (select count(*)::int from coldoutbox.send_schedule s where s.intent_id = i.id) as armed,
            (select s.due_at <= now() from coldoutbox.send_schedule s where s.intent_id = i.id) as due
       from coldoutbox.send_intents i where id = $1`,
    [intentId],
  );
  if (!row) throw new Error('no intent');
  return row;
}

/** The dispatch dependencies with one provider step replaced. */
function depsWith(step: 'prepare' | 'send', run: (original: () => Promise<unknown>) => Promise<unknown>) {
  const providers = world.deps.providers;
  return {
    ...world.deps,
    providers: {
      ...providers,
      openSender: (...args: Parameters<typeof providers.openSender>) => {
        const sender = providers.openSender(...args);
        const original = sender[step].bind(sender) as (...a: unknown[]) => Promise<unknown>;
        return Object.assign(Object.create(sender) as typeof sender, {
          [step]: (...a: unknown[]) => run(() => original(...a)),
        });
      },
    },
  };
}

const makeDue = (intentId: string) =>
  world.arrange(
    `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
     update coldoutbox.send_intents set due_at = now() where id = '${intentId}';
     update coldoutbox.send_schedule set due_at = now() where intent_id = '${intentId}'`,
  );

/** A dispatch whose submission never returns, as when the worker dies while sending. */
async function crashDuringSend(intentId: string) {
  await makeDue(intentId);
  let reached: () => void = () => undefined;
  const inSend = new Promise<void>((resolve) => (reached = resolve));
  const deps = depsWith('send', () => {
    reached();
    return new Promise(() => undefined);
  });
  void dispatchIntent(deps, world.owner.ws, intentId);
  await inSend;
  expect((await state(intentId)).status).toBe('submitting');
}

const tenMinutesPass = () =>
  world.arrange(
    `update coldoutbox.send_intents set submitted_at = submitted_at - interval '10 minutes'
      where status = 'submitting';
     update coldoutbox.send_schedule set due_at = due_at - interval '10 minutes'`,
  );

/** One pass of the dispatcher over its schedule. */
async function runSchedule() {
  const due = await withDbContext(world.deps.db, { scheduler: 'on' }, (tx) => dueIntents(tx, 100));
  for (const d of due) {
    const claim = await withDbContext(world.deps.db, { workspaceId: d.workspaceId }, (tx) =>
      claimDueIntentToken(tx, d.workspaceId, d.intentId, 120),
    );
    if (claim !== null) await dispatchIntent(world.deps, d.workspaceId, d.intentId, claim);
  }
}

beforeAll(async () => {
  await world.start('fixrecovery');
}, 180_000);
afterAll(async () => {
  await world.stop();
});
afterEach(async () => {
  await maintenance(false);
});

describe('steps held by a restore', () => {
  it('stay held through Sent confirmation, campaign and workspace resume and Apply approvals', async () => {
    const c = await launched(2);
    expect(await world.dispatchNow(c.intentId)).toBe('accepted');
    const first = await world.intent(c.id, c.leadId, 'follow_up_1');
    const second = await world.intent(c.id, c.leadId, 'follow_up_2');
    // Already held for something else when the backup was taken: it may have been released and sent since.
    await world.arrange(
      `update coldoutbox.send_intents set status = 'held', reason = 'sender_hold' where id = '${second.id}'`,
    );

    await restoreAndRelease();
    // The accepted initial keeps its watchdog, so its Sent copy is still asked for.
    expect((await state(c.intentId)).armed).toBe(1);
    const expectHeld = async (when: string) => {
      for (const id of [first.id, second.id])
        expect(await state(id), when).toMatchObject({ status: 'held', reason: 'restored_from_backup', armed: 0 });
    };
    await expectHeld('after the restore');

    await world.sync(ONE);
    expect((await state(c.intentId)).status).toBe('sent');
    await expectHeld('after the initial was confirmed in the Sent folder');

    await world.ok('POST', '/sending/resume', { confirm: true });
    await expectHeld('after the workspace resumed');
    await world.ok('POST', `${c.base}/sending/pause`, {});
    await world.ok('POST', `${c.base}/sending/resume`, {});
    await expectHeld('after the campaign resumed');
    await world.launch(c.base);
    await expectHeld('after Apply approvals');

    await world.dispatchNow(first.id);
    await world.dispatchNow(second.id);
    expect(world.submissions(c.email)).toBe(1);

    // Deleting the lead ends the steps without making them look safe to resume from the Recycle Bin.
    const action = { type: 'delete' };
    const selection = { kind: 'ids', ids: [c.leadId] };
    const preview = await world.ok('POST', '/leads/bulk/preview', { selection, action });
    await world.ok('POST', '/leads/bulk', {
      selection,
      action,
      expectedMatched: preview.matched,
      selectionKey: preview.selectionKey,
    });
    for (const id of [first.id, second.id])
      expect(await state(id)).toMatchObject({ status: 'cancelled', reason: 'restored_from_backup' });
  });
});

describe('watchdogs of messages already handed over', () => {
  const interruptions: [string, (base: string) => Promise<void>][] = [
    [
      'the emergency stop',
      async () => {
        await world.ok('POST', '/sending/stop', {});
      },
    ],
    [
      'a campaign pause',
      async (base) => {
        await world.ok('POST', `${base}/sending/pause`, {});
      },
    ],
  ];

  it.each(interruptions)('survive %s, so a crashed send becomes uncertain', async (_name, interrupt) => {
    const c = await launched();
    await crashDuringSend(c.intentId);
    await interrupt(c.base);
    expect((await state(c.intentId)).armed).toBe(1);
    await tenMinutesPass();
    await runSchedule();
    expect(await state(c.intentId)).toMatchObject({ status: 'unknown', armed: 0 });
    expect(world.submissions(c.email)).toBe(0);
    if ((await world.ok('GET', '/sending/resume-preview')).stopped)
      await world.ok('POST', '/sending/resume', { confirm: true });
  });

  it('are put back when lost: by the next mailbox sync and by resuming', async () => {
    const c = await launched();
    await crashDuringSend(c.intentId);
    const lose = () => world.arrange(`delete from coldoutbox.send_schedule where intent_id = '${c.intentId}'`);

    await lose();
    await world.ok('POST', '/sending/stop', {});
    await world.ok('POST', '/sending/resume', { confirm: true });
    expect((await state(c.intentId)).armed).toBe(1);

    await lose();
    await tenMinutesPass();
    await world.sync(ONE);
    expect((await state(c.intentId)).armed).toBe(1);
    await runSchedule();
    expect((await state(c.intentId)).status).toBe('unknown');
  });

  it('run during installation maintenance, while due messages wait', async () => {
    const crashed = await launched();
    await crashDuringSend(crashed.intentId);
    const waiting = await launched();
    await maintenance(true);
    await tenMinutesPass();
    await makeDue(waiting.intentId);
    const dispatcher = startDispatcher(world.deps, 1);
    try {
      await expect.poll(async () => (await state(crashed.intentId)).status, { timeout: 15_000 }).toBe('unknown');
    } finally {
      await dispatcher.stop();
    }
    expect(await state(waiting.intentId)).toMatchObject({ status: 'scheduled', armed: 1 });
    expect(world.submissions(waiting.email)).toBe(0);
  });
});

describe('a stop or pause that is over before preparation finishes', () => {
  async function duringPrepare(change: (base: string) => Promise<void>) {
    const c = await launched();
    await makeDue(c.intentId);
    const deps = depsWith('prepare', async (prepare) => {
      await prepare();
      await change(c.base);
    });
    await dispatchIntent(deps, world.owner.ws, c.intentId);
    expect(world.submissions(c.email)).toBe(0);
    return c;
  }

  /** On the schedule and due, and sent once. */
  async function goesOutOnce(c: { intentId: string; email: string }) {
    expect(await state(c.intentId)).toMatchObject({ status: 'scheduled', armed: 1, due: true });
    expect(await world.dispatchNow(c.intentId)).toBe('accepted');
    expect(world.submissions(c.email)).toBe(1);
  }

  it('leaves the message armed after a workspace stop and resume', async () => {
    const c = await duringPrepare(async () => {
      await world.ok('POST', '/sending/stop', {});
      await world.ok('POST', '/sending/resume', { confirm: true });
    });
    await goesOutOnce(c);
  });

  it('parks the message while the stop lasts, and resuming arms it', async () => {
    const c = await duringPrepare(async () => {
      await world.ok('POST', '/sending/stop', {});
    });
    expect(await state(c.intentId)).toMatchObject({ status: 'scheduled', armed: 0 });
    await world.ok('POST', '/sending/resume', { confirm: true });
    await goesOutOnce(c);
  });

  it('parks the message while the campaign is paused, and resuming arms it', async () => {
    let base = '';
    const c = await duringPrepare(async (b) => {
      base = b;
      await world.ok('POST', `${b}/sending/pause`, {});
    });
    expect(await state(c.intentId)).toMatchObject({ status: 'scheduled', armed: 0 });
    await world.ok('POST', `${base}/sending/resume`, {});
    await goesOutOnce(c);
  });

  it('ends the sequence when the campaign was cancelled meanwhile', async () => {
    const c = await duringPrepare(async (base) => {
      await world.ok('POST', `${base}/sending/cancel`, {});
    });
    expect(await state(c.intentId)).toMatchObject({ status: 'cancelled', armed: 0 });
  });
});

describe('installation maintenance', () => {
  async function sendsAfterRelease(c: { intentId: string; email: string }) {
    expect(await state(c.intentId)).toMatchObject({ status: 'scheduled', armed: 1 });
    expect(world.submissions(c.email)).toBe(0);
    await maintenance(false);
    expect(await world.dispatchNow(c.intentId)).toBe('accepted');
    expect(world.submissions(c.email)).toBe(1);
  }

  it('keeps a message it met at dispatch on the schedule', async () => {
    const c = await launched();
    await maintenance(true);
    await makeDue(c.intentId);
    expect(await dispatchIntent(world.deps, world.owner.ws, c.intentId)).toBe('parked');
    await sendsAfterRelease(c);
  });

  it('keeps a message reverted while it lasts on the schedule', async () => {
    const c = await launched();
    await makeDue(c.intentId);
    const deps = depsWith('prepare', async (prepare) => {
      await prepare();
      await maintenance(true);
      // The final look reverts for a changed stop version, with no new due time.
      await world.arrange(`update coldoutbox.workspace_sending set stop_version = stop_version + 1`);
    });
    await dispatchIntent(deps, world.owner.ws, c.intentId);
    await sendsAfterRelease(c);
  });
});
