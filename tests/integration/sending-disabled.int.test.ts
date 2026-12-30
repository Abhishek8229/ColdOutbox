/**
 * Production runs with MAILBOX_PROVIDERS=off and OUTBOUND_SENDING=off. State is prepared while sending is on
 * (local provider double), then the API and worker are rebuilt with sending off against the same database:
 * every way to submit mail or to create a send record is tried over HTTP, then the dispatcher is run over
 * queued rows forced due. Synthetic .test addresses only.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadWorkerConfig } from '../../apps/worker/src/config.ts';
import { dispatchIntent, dispatchPass, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { startWorker } from '../../apps/worker/src/worker.ts';
import { TestBrowser, apiHarness, attest, type ApiHarness } from '../support/api-harness.ts';
import { silentLogger } from '../support/db-harness.ts';
import { settingsFor } from '../support/mail-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';
import { waitFor } from '../support/processes.ts';

const ONE = 'one@alpha.test';
const TWO = 'two@alpha.test';
const THREE = 'one@beta.test';
const TEST_ADDRESS = 'inbox-check@placement.test';
const FORCED_ADDRESS = 'forced-check@placement.test';

const world = new OutreachWorld(inject('testCluster'), [ONE, TWO, THREE]);

interface OffMode {
  name: string;
  env: Record<string, string>;
  api: ApiHarness;
  browser: TestBrowser;
}
const off: OffMode[] = [];

type Method = 'GET' | 'POST' | 'PUT';

async function callOff(mode: OffMode, method: Method, path: string, payload?: unknown) {
  const res = await mode.browser.request(
    method,
    `/api/v1/workspaces/${world.owner.ws}${path}`,
    payload === undefined ? {} : { payload },
  );
  return { status: res.statusCode, body: res.json() };
}

/** Everything a send, a queued job or a used quota would leave behind, and what the provider received. */
async function snapshot() {
  const [row] = await world.sql<{ state: unknown }>(`select jsonb_build_object(
    'intents', (select jsonb_agg(jsonb_build_array(id, status, subject, body, due_at, reserved_at, attempts)
                  order by id) from coldoutbox.send_intents),
    'attempts', (select count(*) from coldoutbox.send_attempts),
    'schedule', (select jsonb_agg(jsonb_build_array(intent_id, due_at) order by intent_id)
                   from coldoutbox.send_schedule),
    'claims', (select count(*) from coldoutbox.outreach_claims),
    'confirmedComposes', (select count(*) from coldoutbox.compose_emails where intent_id is not null),
    'placementTests', (select count(*) from coldoutbox.placement_tests),
    'jobs', (select count(*) from pgboss.job)
  ) as state`);
  return { db: row?.state, submitted: world.sim.sent.length };
}

/** What must never change while sending is off, even when rows are legitimately re-planned. */
async function usage() {
  const [row] = await world.sql<{ intents: number; attempts: number; reserved: number; tried: number }>(
    `select (select count(*)::int from coldoutbox.send_intents) as intents,
            (select count(*)::int from coldoutbox.send_attempts) as attempts,
            (select count(*)::int from coldoutbox.send_intents where reserved_at is not null) as reserved,
            (select coalesce(sum(attempts), 0)::int from coldoutbox.send_intents) as tried`,
  );
  return { ...row, submitted: world.sim.sent.length };
}

/** The request is refused by each sending-off server and writes nothing. */
async function refused(method: Method, path: string, payload: unknown, code: string) {
  for (const mode of off) {
    const before = await snapshot();
    const res = await callOff(mode, method, path, payload);
    expect(res.status, `${mode.name}: ${JSON.stringify(res.body)}`).toBe(409);
    expect(res.body.error.code, mode.name).toBe(code);
    expect(res.body.error.message, mode.name).toContain('OUTBOUND_SENDING=off');
    expect(await snapshot(), mode.name).toEqual(before);
  }
}

const state = {
  approved: { base: '', revision: 0, people: 0 },
  running: { id: '', base: '', revision: 0, people: 0 },
  paused: { id: '', base: '' },
  heldFollowUp: '',
  waitingFollowUp: '',
  deletedLead: { id: '', intentIds: [] as string[] },
  conversationId: '',
  reply: { intentId: '', operationKey: 'sending-disabled-reply-1', body: 'Thank you, here is the answer.' },
  queuedCompose: { composeId: '', intentId: '', request: {} as Record<string, unknown> },
  scheduledCompose: {
    composeId: '',
    intentId: '',
    revision: 0,
    content: {} as Record<string, unknown>,
    fingerprint: '',
  },
  forcedId: '',
};

const tomorrow = () => ({
  date: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
  time: '12:00',
  timeZone: 'UTC',
});

async function person(tag: string) {
  const email = `${tag}@${tag}-co.test`;
  return { email, id: await world.addLead(email, { firstName: tag, company: `${tag} Co` }) };
}

const intentOf = async (campaignId: string, leadId: string, step: string) =>
  (await world.intent(campaignId, leadId, step)).id;

/** Draft and preview a Compose email on the sending-on server. */
async function previewed(to: string, sender: string, schedule: ReturnType<typeof tomorrow> | null) {
  const content = {
    mailboxId: world.mailbox(sender),
    recipient: to,
    subject: 'Hello',
    body: 'A short personal note.',
    signature: 'Sam',
  };
  const draft = await world.ok('POST', '/compose/drafts', { content });
  const preview = await world.ok('POST', '/compose/preview', { composeId: draft.id, content, schedule });
  const request = {
    composeId: draft.id,
    expectedRevision: draft.revision,
    content,
    schedule,
    fingerprint: preview.fingerprint,
    confirm: true,
    ...attest(preview as Parameters<typeof attest>[0]),
  };
  const sent = await world.ok('POST', '/compose/send', request);
  return { content, request, sent, fingerprint: String(preview.fingerprint) };
}

/** Put existing messages, and one inserted directly, on the dispatch schedule as due now. */
async function forceDue(ids: string[]) {
  const list = ids.map((id) => `'${id}'`).join(',');
  await world.arrange(
    `update coldoutbox.send_intents set status = 'scheduled', reason = null, due_at = now() where id in (${list});
     insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
     select id, workspace_id, now() from coldoutbox.send_intents where id in (${list})
     on conflict (intent_id) do update set due_at = now()`,
  );
}
const forced = () => [state.forcedId, state.waitingFollowUp, state.queuedCompose.intentId, state.reply.intentId];

async function forcedStatuses() {
  return world.sql<{ status: string }>(`select status from coldoutbox.send_intents where id = any($1)`, [forced()]);
}

beforeAll(async () => {
  await world.start('sending-disabled');

  // A running campaign: one reply, one waiting follow-up, one unsent, one follow-up held after a restore,
  // and one person whose outreach was cancelled by deleting and restoring the lead.
  const replier = await person('replier');
  const waiting = await person('waiting');
  const unsent = await person('unsent');
  const held = await person('held');
  const deleted = await person('deleted');
  const running = await world.campaign({
    name: 'Running',
    leadIds: [replier.id, waiting.id, unsent.id, held.id, deleted.id],
  });
  await world.run(running.base);
  await world.sendInitial(running.id, replier.id);
  await world.sendInitial(running.id, waiting.id);
  await world.sendInitial(running.id, held.id);
  world.reply(replier.email, 'Tell me more.');
  await world.sync(ONE);
  const [conversation] = await world.sql<{ id: string }>(
    `select conversation_id as id from coldoutbox.send_intents where id = $1`,
    [await intentOf(running.id, replier.id, 'initial')],
  );
  state.conversationId = conversation?.id ?? '';
  state.waitingFollowUp = await intentOf(running.id, waiting.id, 'follow_up_1');
  state.heldFollowUp = await intentOf(running.id, held.id, 'follow_up_1');
  await world.arrange(
    `update coldoutbox.send_intents set status = 'held', reason = 'restored_from_backup'
      where id = '${state.heldFollowUp}';
     delete from coldoutbox.send_schedule where intent_id = '${state.heldFollowUp}'`,
  );

  state.deletedLead.id = deleted.id;
  const selection = { kind: 'ids', ids: [deleted.id] };
  for (const type of ['delete', 'restore_deleted']) {
    const preview = await world.ok('POST', '/leads/bulk/preview', { selection, action: { type } });
    await world.ok('POST', '/leads/bulk', {
      selection,
      action: { type },
      expectedMatched: preview.matched,
      selectionKey: preview.selectionKey,
    });
  }
  state.deletedLead.intentIds = (
    await world.sql<{ id: string }>(
      `select id from coldoutbox.send_intents where lead_id = $1 and reason = 'lead_deleted'`,
      [deleted.id],
    )
  ).map((r) => r.id);
  expect(state.deletedLead.intentIds.length).toBeGreaterThan(0);

  // Someone approved after the launch: applying approvals would schedule them.
  const late = await person('late');
  let detail = await world.ok('GET', running.base);
  await world.ok('POST', `${running.base}/audience`, { expectedRevision: detail.revision, addLeadIds: [late.id] });
  expect((await world.permit(running.base)).status).toBe(200);
  expect((await world.approvePlan(running.base)).status).toBe(200);
  detail = await world.ok('GET', running.base);
  const view = await world.ok('GET', `${running.base}/sending`);
  expect(view.readiness.ready).toBeGreaterThan(0);
  state.running = { ...running, revision: detail.revision, people: view.readiness.ready };

  // Approved and never launched.
  const fresh = await person('approved');
  const approved = await world.campaign({ name: 'Approved', leadIds: [fresh.id], mailboxes: [TWO] });
  expect((await world.permit(approved.base)).status).toBe(200);
  await world.acknowledgeTemplates(approved.base);
  expect((await world.approvePlan(approved.base)).status).toBe(200);
  const approvedDetail = await world.ok('GET', approved.base);
  const approvedView = await world.ok('GET', `${approved.base}/sending`);
  expect(approvedView.readiness.ready).toBe(1);
  state.approved = { base: approved.base, revision: approvedDetail.revision, people: 1 };

  // Launched, then paused.
  const resting = await person('resting');
  state.paused = await world.campaign({ name: 'Paused', leadIds: [resting.id], mailboxes: [TWO] });
  await world.run(state.paused.base);
  await world.ok('POST', `${state.paused.base}/sending/pause`, {});

  // Queued and not yet dispatched: a reply, an immediate Compose email and a scheduled one.
  const reply = await world.ok('POST', `/inbox/conversations/${state.conversationId}/reply`, {
    operationKey: state.reply.operationKey,
    body: state.reply.body,
    confirm: true,
  });
  state.reply.intentId = reply.intentId;
  const queued = await previewed('queued@queued-co.test', TWO, null);
  state.queuedCompose = {
    composeId: queued.sent.composeId,
    intentId: queued.sent.intentId,
    request: queued.request,
  };
  const later = await previewed('later@later-co.test', TWO, tomorrow());
  const email = await world.ok('GET', `/compose/emails/${String(later.sent.composeId)}`);
  state.scheduledCompose = {
    composeId: later.sent.composeId,
    intentId: later.sent.intentId,
    revision: email.revision,
    content: later.content,
    fingerprint: later.fingerprint,
  };
  await world.ok('POST', '/placement-tests/addresses', { address: TEST_ADDRESS });
  await world.ok('POST', '/placement-tests/addresses', { address: FORCED_ADDRESS });

  // The same database, served with sending off.
  const modes: Pick<OffMode, 'name' | 'env'>[] = [
    { name: 'sending off, simulated mailboxes', env: { ...world.env, OUTBOUND_SENDING: 'off' } },
    { name: 'mailbox providers and sending off', env: { MAILBOX_PROVIDERS: 'off', OUTBOUND_SENDING: 'off' } },
  ];
  for (const mode of modes) {
    const api = await apiHarness(world.database.url, { env: mode.env, keys: world.h.keys });
    const browser = new TestBrowser(api.app);
    for (const [name, value] of world.owner.browser.cookies) browser.cookies.set(name, value);
    browser.csrfToken = world.owner.browser.csrfToken;
    off.push({ ...mode, api, browser });
  }
}, 240_000);

afterAll(async () => {
  for (const mode of off) await mode.api.close();
  await world.stop();
});

describe('sending off: the API creates no send and submits nothing', () => {
  it('refuses to launch an approved campaign', async () => {
    const { base, revision, people } = state.approved;
    await refused('POST', `${base}/launch`, { expectedRevision: revision, confirmPeople: people }, 'sending_off');
  });

  it('refuses to apply new approvals to a running campaign', async () => {
    const { base, revision, people } = state.running;
    await refused('POST', `${base}/launch`, { expectedRevision: revision, confirmPeople: people }, 'sending_off');
  });

  it('refuses to release a follow-up held after a restore', async () => {
    await refused(
      'POST',
      `${state.running.base}/sending/restore-release`,
      { intentIds: [state.heldFollowUp], confirm: true },
      'sending_off',
    );
  });

  it('refuses to resume the outreach of a restored lead', async () => {
    await refused(
      'POST',
      `/leads/${state.deletedLead.id}/outreach-resume`,
      { intentIds: state.deletedLead.intentIds },
      'sending_off',
    );
  });

  it('refuses a Compose send, while drafting and preview still work', async () => {
    for (const mode of off) {
      const content = {
        mailboxId: world.mailbox(TWO),
        recipient: 'new@new-co.test',
        subject: 'Hello',
        body: 'A short personal note.',
        signature: 'Sam',
      };
      const draft = await callOff(mode, 'POST', '/compose/drafts', { content });
      expect(draft.status, JSON.stringify(draft.body)).toBeLessThan(300);
      const preview = await callOff(mode, 'POST', '/compose/preview', {
        composeId: draft.body.id,
        content,
        schedule: null,
      });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body.ok, mode.name).toBe(false);
      for (const schedule of [null, tomorrow()]) {
        await refused(
          'POST',
          '/compose/send',
          {
            composeId: draft.body.id,
            expectedRevision: draft.body.revision,
            content,
            schedule,
            fingerprint: preview.body.fingerprint ?? 'x'.repeat(32),
            confirm: true,
            permission: { basis: 'requested', reference: 'Synthetic test evidence' },
          },
          'cannot_send',
        );
      }
    }
  });

  it('refuses to edit or reschedule a scheduled Compose email', async () => {
    const { composeId, revision, content, fingerprint } = state.scheduledCompose;
    await refused(
      'PUT',
      `/compose/emails/${composeId}`,
      { expectedRevision: revision, content, schedule: null, fingerprint, confirm: true },
      'cannot_send',
    );
    await refused(
      'POST',
      `/compose/emails/${composeId}/reschedule`,
      { expectedRevision: revision, schedule: tomorrow(), confirm: true },
      'cannot_send',
    );
  });

  it('refuses a new inbox reply', async () => {
    const path = `/inbox/conversations/${state.conversationId}`;
    for (const mode of off) {
      const view = await callOff(mode, 'GET', `${path}/outbound`);
      expect(view.status, JSON.stringify(view.body)).toBe(200);
      expect(view.body.canReply, mode.name).toBe(false);
    }
    await refused(
      'POST',
      `${path}/reply`,
      { operationKey: 'sending-disabled-reply-2', body: 'Another answer.', confirm: true },
      'cannot_reply',
    );
  });

  it('refuses a placement test', async () => {
    await refused(
      'POST',
      '/placement-tests',
      {
        operationKey: 'sending-disabled-test-1',
        mailboxId: world.mailbox(THREE),
        address: TEST_ADDRESS,
        subject: 'Placement check',
        body: 'Placement check.',
        confirm: true,
      },
      'sending_off',
    );
  });

  it('answers a repeated confirmation from before with the existing record and writes nothing', async () => {
    for (const mode of off) {
      const before = await snapshot();
      const compose = await callOff(mode, 'POST', '/compose/send', state.queuedCompose.request);
      expect(compose.status, JSON.stringify(compose.body)).toBe(200);
      expect(compose.body).toMatchObject({ repeated: true, intentId: state.queuedCompose.intentId });
      const reply = await callOff(mode, 'POST', `/inbox/conversations/${state.conversationId}/reply`, {
        operationKey: state.reply.operationKey,
        body: state.reply.body,
        confirm: true,
      });
      expect(reply.status, JSON.stringify(reply.body)).toBe(202);
      expect(reply.body).toMatchObject({ repeated: true, intentId: state.reply.intentId });
      expect(await snapshot(), mode.name).toEqual(before);
    }
  });

  // These two resume routes have no sending-off check. They only re-arm messages that already exist.
  it('lets a campaign and the workspace resume without creating a send or using quota', async () => {
    for (const mode of off) {
      const before = await usage();
      const resumed = await callOff(mode, 'POST', `${state.paused.base}/sending/resume`, {});
      expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
      expect((await callOff(mode, 'POST', '/sending/stop', {})).status).toBe(200);
      const all = await callOff(mode, 'POST', '/sending/resume', { confirm: true });
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(await usage(), mode.name).toEqual(before);
      expect((await callOff(mode, 'POST', `${state.paused.base}/sending/pause`, {})).status).toBe(200);
    }
    // A campaign that was never launched has nothing to resume.
    for (const mode of off) {
      const before = await snapshot();
      const res = await callOff(mode, 'POST', `${state.approved.base}/sending/resume`, {});
      expect(res.status, mode.name).toBe(409);
      expect(res.body.error.code).toBe('not_paused');
      expect(await snapshot(), mode.name).toEqual(before);
    }
  });
});

describe('sending off: the worker submits nothing from rows already in the database', () => {
  beforeAll(async () => {
    // A row no endpoint created: copied from a queued message straight into the table.
    const [row] = await world.sql<{ id: string }>(
      `insert into coldoutbox.send_intents
       select (jsonb_populate_record(i, jsonb_build_object(
         'id', gen_random_uuid(), 'kind', 'placement_test', 'operation_key', 'forced-row-1', 'fingerprint', null,
         'mailbox_id', $2::text, 'sender_email', $3::text, 'sender_domain', 'beta.test',
         'recipient_email', $4::text, 'email_hash', encode(sha256(convert_to($4::text, 'UTF8')), 'hex'),
         'status', 'scheduled', 'due_at', now(), 'reserved_at', null, 'attempts', 0))).*
         from coldoutbox.send_intents i where i.id = $1
       returning id`,
      [state.queuedCompose.intentId, world.mailbox(THREE), THREE, FORCED_ADDRESS],
    );
    state.forcedId = row?.id ?? '';
  });

  it('dispatcher passes and direct dispatch with sending off only park the forced rows', async () => {
    // The real providers stay wired in, so only the sending switch stands between these rows and a submission.
    const deps: DispatchDeps = { ...world.deps, settings: settingsFor({ ...world.env, OUTBOUND_SENDING: 'off' }) };
    const noProviders: DispatchDeps = { ...world.deps, settings: settingsFor({}) };
    for (const d of [deps, noProviders]) {
      await forceDue(forced());
      const before = await usage();
      const pass = await dispatchPass(d);
      expect(pass.fetched).toBeGreaterThanOrEqual(forced().length);
      expect(Object.keys(pass.outcomes).filter((o) => !['parked', 'skipped', 'rescheduled'].includes(o))).toEqual([]);
      for (const id of forced()) expect(await dispatchIntent(d, world.owner.ws, id)).toBe('parked');
      expect(await usage()).toEqual(before);
      expect(await forcedStatuses()).toEqual(forced().map(() => ({ status: 'scheduled' })));
    }
  });

  const workerFor = (env: Record<string, string>) =>
    startWorker(
      loadWorkerConfig({
        ...env,
        APP_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: world.database.url,
        WORKER_POLL_INTERVAL_SECONDS: '0.5',
        DISPATCH_SECONDS: '1',
      }),
      silentLogger,
    );

  it('a worker started with sending off leaves due rows alone', async () => {
    for (const mode of off) {
      await forceDue(forced());
      const before = await usage();
      const worker = await workerFor(mode.env);
      try {
        // A dispatcher would run its first pass at once and then every second.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      } finally {
        await worker.stop(5_000);
      }
      expect(await usage(), mode.name).toEqual(before);
      expect(await forcedStatuses(), mode.name).toEqual(forced().map(() => ({ status: 'scheduled' })));
    }
  });

  // Control: without this, the tests above would also pass if the forced rows could never be sent.
  it('control: a worker with simulated sending on does submit the same forced row', async () => {
    await forceDue(forced());
    const before = world.submissions(FORCED_ADDRESS);
    const worker = await workerFor(world.env);
    try {
      await waitFor(
        () => Promise.resolve(world.submissions(FORCED_ADDRESS) > before),
        20_000,
        'the forced row to be sent',
      );
    } finally {
      await worker.stop(5_000);
    }
    expect(world.submissions(FORCED_ADDRESS)).toBe(before + 1);
  });
});
