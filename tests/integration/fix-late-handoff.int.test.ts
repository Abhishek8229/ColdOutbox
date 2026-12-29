/**
 * The last look before a message is handed to the provider, on real PostgreSQL with the mailbox provider
 * double: a lead deleted, an installation hold, a closed attempt or a changed placement-test address that
 * arrives while the provider session is being prepared stops the handoff, and a worker that no longer owns
 * the attempt changes nothing. Synthetic .test addresses only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { SUBMITTING_STALE_SECONDS } from '@coldoutbox/core';
import pg from 'pg';
import { createDatabase, releaseInstallationHold, setInstallationHold, withDbContext } from '@coldoutbox/db';
import { MailSendError } from '@coldoutbox/providers';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const cluster = inject('testCluster');
const world = new OutreachWorld(cluster);
const ONE = 'one@alpha.test';

beforeAll(async () => {
  await world.start('late-handoff');
}, 180_000);

afterAll(async () => {
  await world.stop();
});

/** `during` runs while the provider session is prepared: after the reservation, before submission. */
async function dispatchDuring(intentId: string, during: () => Promise<void>): Promise<string> {
  await world.arrange(
    `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
     update coldoutbox.send_intents set due_at = now() where id = '${intentId}';
     update coldoutbox.send_schedule set due_at = now() where intent_id = '${intentId}'`,
  );
  const providers = world.deps.providers;
  let ran = false;
  const late = {
    ...providers,
    openSender: (...args: Parameters<typeof providers.openSender>) => {
      const sender = providers.openSender(...args);
      return Object.assign(Object.create(sender) as typeof sender, {
        prepare: async () => {
          await sender.prepare();
          ran = true;
          await during();
        },
      });
    },
  };
  const outcome = await dispatchIntent({ ...world.deps, providers: late }, world.owner.ws, intentId);
  expect(ran, outcome).toBe(true);
  return outcome;
}

async function queueCompose(to: string): Promise<string> {
  const queued = await world.compose(to);
  expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  return String(queued.body.intentId);
}

async function state(intentId: string) {
  const [intent] = await world.sql<{ status: string; reason: string | null; reserved: boolean }>(
    `select status, reason, reserved_at is not null as reserved from coldoutbox.send_intents where id = $1`,
    [intentId],
  );
  const attempts = await world.sql<{ outcome: string | null; error_kind: string | null }>(
    `select outcome, error_kind from coldoutbox.send_attempts where intent_id = $1 order by attempt_no`,
    [intentId],
  );
  return { intent, attempts };
}

async function deleteLead(leadId: string): Promise<void> {
  const selection = { kind: 'ids', ids: [leadId] };
  const action = { type: 'delete' };
  const preview = await world.ok('POST', '/leads/bulk/preview', { selection, action });
  await world.ok('POST', '/leads/bulk', {
    selection,
    action,
    expectedMatched: preview.matched,
    selectionKey: preview.selectionKey,
  });
}

it('submits once when nothing changes during preparation', async () => {
  const to = 'quiet@handoff.test';
  const id = await queueCompose(to);
  expect(await dispatchDuring(id, async () => {})).toBe('accepted');
  expect(world.submissions(to)).toBe(1);
});

describe('a lead deleted during preparation', () => {
  it('holds the manual email', async () => {
    const to = 'manual@deleted.test';
    const leadId = await world.addLead(to);
    const id = await queueCompose(to);
    expect(await dispatchDuring(id, () => deleteLead(leadId))).toBe('held');
    expect(world.submissions(to)).toBe(0);
    expect(await state(id)).toEqual({
      intent: { status: 'held', reason: 'lead_deleted', reserved: false },
      attempts: [{ outcome: 'not_submitted', error_kind: 'lead_deleted' }],
    });
  });

  it('cancels the campaign sequence', async () => {
    const to = 'campaign@deleted.test';
    const leadId = await world.addLead(to, { firstName: 'Ann', company: 'Deleted Co' });
    const c = await world.campaign({ name: 'Deleted during preparation', leadIds: [leadId] });
    await world.run(c.base);
    const initial = await world.intent(c.id, leadId, 'initial');
    // Kept inside the sending window (00:00 to 23:59) whatever the time of day the test runs.
    const lastMinute = Date.parse(`${new Date().toISOString().slice(0, 10)}T23:58:00Z`);
    const deps = world.deps;
    world.deps = { ...deps, now: () => Math.min(Date.now(), lastMinute) };
    try {
      expect(await dispatchDuring(initial.id, () => deleteLead(leadId))).toBe('cancelled');
    } finally {
      world.deps = deps;
    }
    expect(world.submissions(to)).toBe(0);
    for (const step of ['initial', 'follow_up_1'])
      expect(await world.intent(c.id, leadId, step)).toMatchObject({ status: 'cancelled', reason: 'lead_deleted' });
  });
});

it('submits nothing when an installation maintenance hold starts during preparation', async () => {
  const to = 'maintenance@hold.test';
  const id = await queueCompose(to);
  const url = new URL(cluster.adminUrl);
  url.pathname = `/${world.database.name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  const owner = createDatabase(pool);
  try {
    const outcome = await dispatchDuring(id, async () => {
      await withDbContext(owner, {}, (tx) => setInstallationHold(tx, 'maintenance', 'test'));
    });
    expect(outcome).toBe('parked');
    expect(world.submissions(to)).toBe(0);
    expect(await state(id)).toEqual({
      intent: { status: 'scheduled', reason: null, reserved: false },
      attempts: [{ outcome: 'not_submitted', error_kind: 'stopped_before_submit' }],
    });
  } finally {
    await withDbContext(owner, {}, (tx) => releaseInstallationHold(tx, 'maintenance'));
    await pool.end();
  }
});

describe('a worker whose attempt was closed while it prepared', () => {
  /** Another worker's watchdog finds the attempt stale and marks the message uncertain. */
  const watchdog = async (id: string) => {
    const later = Date.now() + (SUBMITTING_STALE_SECONDS + 60) * 1000;
    const other = { ...world.deps, workerId: randomUUID(), now: () => later };
    expect(await dispatchIntent(other, world.owner.ws, id)).toBe('uncertain');
  };
  const uncertain = {
    intent: { status: 'unknown', reason: 'no_outcome_recorded', reserved: true },
    attempts: [{ outcome: 'unknown', error_kind: 'no_outcome_recorded' }],
  };

  it('never submits a message a person resolved as not sent', async () => {
    const to = 'resolved@stale.test';
    const id = await queueCompose(to);
    let resolved: Awaited<ReturnType<typeof state>> | undefined;
    const outcome = await dispatchDuring(id, async () => {
      await watchdog(id);
      await world.ok('POST', `/sending/intents/${id}/resolve`, { outcome: 'not_sent', note: 'Checked' });
      resolved = await state(id);
    });
    expect(outcome).toBe('skipped');
    expect(world.submissions(to)).toBe(0);
    expect(resolved?.intent?.status).toBe('cancelled');
    expect(await state(id)).toEqual(resolved);
  });

  it.each([
    ['a temporary failure', 'temporary@stale.test', 'network'],
    ['lost authorization', 'revoked@stale.test', 'auth_revoked'],
  ] as const)('changes nothing when preparing then ends in %s', async (_label, to, kind) => {
    const id = await queueCompose(to);
    const outcome = await dispatchDuring(id, async () => {
      await watchdog(id);
      throw new MailSendError(kind, 'before_submit');
    });
    expect(outcome).toBe('skipped');
    expect(world.submissions(to)).toBe(0);
    expect(await state(id)).toEqual(uncertain);
    const [mailbox] = await world.sql<{ status: string }>('select status from coldoutbox.mailboxes where id = $1', [
      world.mailbox(world.senders[1] as string),
    ]);
    expect(mailbox?.status).toBe('connected');
  });

  it('leaves a newer attempt alone', async () => {
    const to = 'newer@stale.test';
    const id = await queueCompose(to);
    const outcome = await dispatchDuring(id, async () => {
      await world.arrange(
        `update coldoutbox.send_attempts set outcome = 'not_submitted', finished_at = now() where intent_id = '${id}';
         insert into coldoutbox.send_attempts (workspace_id, intent_id, attempt_no, stop_version)
           select workspace_id, id, 2, 0 from coldoutbox.send_intents where id = '${id}'`,
      );
      throw new MailSendError('network', 'before_submit');
    });
    expect(outcome).toBe('skipped');
    const after = await state(id);
    expect(after.intent).toMatchObject({ status: 'submitting', reserved: true });
    expect(after.attempts.map((a) => a.outcome)).toEqual(['not_submitted', null]);
  });
});

describe('a confirmed message whose permission changed during preparation', () => {
  it('is held when the sender lost access to the mailbox', async () => {
    const to = 'access@changed.test';
    const id = await queueCompose(to);
    const mailboxId = world.mailbox(world.senders[1] as string);
    const outcome = await dispatchDuring(id, async () => {
      await world.sql('delete from coldoutbox.mailbox_access where mailbox_id = $1 and user_id = $2', [
        mailboxId,
        world.owner.userId,
      ]);
    });
    expect(outcome).toBe('held');
    expect(world.submissions(to)).toBe(0);
    expect((await state(id)).intent).toMatchObject({ status: 'held', reason: 'not_authorized' });
  });
});

describe('a placement test whose address changed during preparation', () => {
  async function queuePlacement(address: string) {
    const view = await world.ok('POST', '/placement-tests/addresses', { address });
    const entry = (view.addresses as { id: string; address: string }[]).find((a) => a.address === address);
    const queued = await world.ok('POST', '/placement-tests', {
      operationKey: `op_${randomUUID().replace(/-/g, '')}`,
      mailboxId: world.mailbox(ONE),
      address,
      subject: 'Placement check',
      body: 'A manual placement test.',
      confirm: true,
    });
    return { id: String(queued.intentId), addressId: String(entry?.id) };
  }

  const refused = async (id: string, address: string) => {
    expect(world.submissions(address)).toBe(0);
    expect((await state(id)).intent).toEqual({ status: 'held', reason: 'test_address_not_allowed', reserved: false });
  };

  it('gets nothing once the address is removed', async () => {
    const address = 'removed@seed.test';
    const { id, addressId } = await queuePlacement(address);
    const outcome = await dispatchDuring(id, async () => {
      await world.ok('DELETE', `/placement-tests/addresses/${addressId}`);
    });
    expect(outcome).toBe('held');
    await refused(id, address);
  });

  it('gets nothing once the address is a lead', async () => {
    const address = 'now-a-lead@seed.test';
    const { id } = await queuePlacement(address);
    const outcome = await dispatchDuring(id, async () => {
      await world.addLead(address);
    });
    expect(outcome).toBe('held');
    await refused(id, address);
  });
});
