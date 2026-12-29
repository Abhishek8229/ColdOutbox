/**
 * A queued AI request sends only what the person reviewed, and a request already at the provider is always
 * settled. Real API and AI task handler on a disposable database; simulated AI providers and mailboxes and
 * synthetic .test addresses only.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-unsafe-return */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { AiTaskJobData, Job } from '@coldoutbox/db';
import { simulatedAi, type AiTextProvider } from '@coldoutbox/providers';
import { HOSTED_OFF, type AiSettings } from '@coldoutbox/runtime';
import { createAiTaskHandler, requeueOpenAiTasks } from '../../apps/worker/src/jobs/ai-task.ts';
import { silentLogger } from '../support/db-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';

const NETWORK_KEY = randomBytes(32).toString('base64');
const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test'], {
  AI_DRAFTS: 'simulated',
  HOSTED_AI: 'simulated',
  HOSTED_AI_MAX_COST_USD: '0.02',
  HOSTED_AI_TOTAL_LIMIT_USD: '1.00',
  HOSTED_AI_DAILY_LIMIT_USD: '1.00',
  TRIAL_GRANTS: 'on',
  TRIAL_ALLOWANCE_USD: '0.40',
  TRIAL_NETWORK_KEY: NETWORK_KEY,
});
const AI: AiSettings = {
  mode: 'simulated',
  model: null,
  apiBase: 'https://api.wiro.ai',
  keyring: null,
  externalMailboxContent: false,
  research: 'off',
  hosted: {
    ...HOSTED_OFF,
    mode: 'simulated',
    maxCostMicros: 20_000,
    totalLimitMicros: 1_000_000,
    dailyLimitMicros: 1_000_000,
    concurrency: 50,
    trial: {
      enabled: true,
      allowanceMicros: 400_000,
      networkKey: Buffer.from(NETWORK_KEY, 'base64'),
      retentionDays: 90,
    },
  },
};

let seq = 0;

beforeAll(async () => {
  await world.start('fix-ai');
  await world.ok('POST', '/credits/trial', { confirm: true });
}, 300_000);

afterAll(async () => {
  await world.stop();
});

/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
async function saveSettings(campaign: string, change: (settings: any) => void): Promise<void> {
  const d = await world.ok('GET', campaign);
  const settings = structuredClone(d.settings);
  change(settings);
  await world.ok('PUT', campaign, { expectedRevision: d.revision, name: d.name, settings });
}

/** A campaign with AI on for first name and company only. */
async function campaignFor(people = 1) {
  const leadIds: string[] = [];
  for (let i = 0; i < people; i += 1) {
    seq += 1;
    leadIds.push(
      await world.addLead(`ai${String(seq)}@people.test`, {
        firstName: 'Jordan',
        company: `Alpha Works ${String(seq)}`,
        title: 'Zzq Secret Title',
      }),
    );
  }
  const created = await world.ok('POST', '/campaigns', { name: `ai ${String(seq)}` });
  const campaign = `/campaigns/${String(created.id)}`;
  const d = await world.ok('GET', campaign);
  await world.ok('POST', `${campaign}/audience`, { expectedRevision: d.revision, addLeadIds: leadIds });
  await saveSettings(campaign, (s) => {
    s.purpose = 'Offer a scheduling review';
    s.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
    s.sequence.signature = 'Sam';
    s.ai = { allowedFields: ['first_name', 'company'], sampleIds: [], brief: 'I help clinics plan rotas.' };
  });
  const leadId = leadIds[0] as string;
  return { campaign, leadId, leadIds, url: `${campaign}/drafts/${leadId}/initial` };
}
type Draft = Awaited<ReturnType<typeof campaignFor>>;

async function request(draft: Draft, payer: 'simulated' | 'hosted_trial' = 'hosted_trial') {
  const preview = await world.ok('GET', `${draft.url}/ai`);
  expect(preview.available, String(preview.reason)).toBe(true);
  const task = await world.ok('POST', `${draft.url}/generate`, {
    payer,
    fingerprint: preview.fingerprint,
    operationKey: `op_fix_${randomUUID()}`,
    confirm: true,
  });
  return String(task.id);
}

function run(taskId: string, provider: AiTextProvider, o: { ai?: AiSettings; pollBudgetMs?: number } = {}) {
  const job = { id: randomUUID(), data: { workspaceId: world.owner.ws, taskId }, signal: new AbortController().signal };
  return createAiTaskHandler({
    db: world.h.db,
    boss: world.h.boss,
    ai: o.ai ?? AI,
    mailKeyring: world.deps.settings.keyring,
    logger: silentLogger,
    providerFor: () => provider,
    pollBudgetMs: o.pollBudgetMs ?? 50,
  })([job as unknown as Job<AiTaskJobData>]);
}

/** Records every prompt; answers at once. */
function capture() {
  const prompts: string[] = [];
  const provider: AiTextProvider = {
    ...simulatedAi(),
    submit: (r, signal) => {
      prompts.push(r.prompt);
      return simulatedAi().submit(r, signal);
    },
  };
  return { prompts, provider };
}

/** Accepts the request now and has the answer ready at the first later read. */
function slow() {
  let answer = '';
  const seen = { submits: 0, polls: 0 };
  const provider: AiTextProvider = {
    ...simulatedAi(),
    submit: async (r) => {
      seen.submits += 1;
      const made = await simulatedAi().submit(r);
      answer = made.kind === 'completed' ? made.text : '';
      return { kind: 'submitted', providerTaskId: `task_${randomUUID().slice(0, 8)}` };
    },
    poll: () => {
      seen.polls += 1;
      return Promise.resolve({ kind: 'completed', text: answer, costUsd: '0.01' });
    },
  };
  return { provider, seen };
}

const taskRow = async (id: string) =>
  (
    await world.sql<{ status: string; error_code: string | null }>(
      'select status, error_code from coldoutbox.ai_tasks where id = $1',
      [id],
    )
  )[0];
/** Credit entries of one task, as `kind` names. */
const entries = async (id: string) =>
  (
    await world.sql<{ kind: string }>(
      'select kind from coldoutbox.credit_entries where ai_task_id = $1 order by kind',
      [id],
    )
  ).map((r) => r.kind);
const reservation = async (id: string) =>
  (
    await world.sql<{ state: string }>('select state from coldoutbox.ai_budget_reservations where task_id = $1', [id])
  )[0]?.state;
const inFlight = async () =>
  (await world.sql<{ in_flight: number }>('select in_flight from coldoutbox.ai_budget_totals'))[0]?.in_flight ?? 0;
const taskCount = async () =>
  (await world.sql<{ n: number }>('select count(*)::int as n from coldoutbox.ai_tasks'))[0]?.n;

describe('a queued request sends only what was reviewed', () => {
  it.each([
    [
      'a field was added to the selection',
      (d: Draft) => saveSettings(d.campaign, (s) => (s.ai.allowedFields = ['first_name', 'company', 'title'])),
    ],
    ['the brief changed', (d: Draft) => saveSettings(d.campaign, (s) => (s.ai.brief = 'Zzq Secret Title brief'))],
    [
      'the recipient changed',
      async (d: Draft) =>
        world.ok('PATCH', `/leads/${d.leadId}`, {
          version: (await world.ok('GET', `/leads/${d.leadId}`)).version,
          fields: { firstName: 'Jamie' },
        }),
    ],
  ])('submits nothing and returns the unit once after %s', async (_name, change) => {
    const draft = await campaignFor();
    const taskId = await request(draft);
    await change(draft);
    const { prompts, provider } = capture();
    await run(taskId, provider);
    await run(taskId, provider);
    expect(prompts).toEqual([]);
    expect(await taskRow(taskId)).toEqual({ status: 'failed', error_code: 'input_changed' });
    expect(await entries(taskId)).toEqual(['release', 'reserve']);
    expect(await reservation(taskId)).toBe('released');
    expect((await world.ok('GET', `/ai/tasks/${taskId}`)).errorText).toContain('no longer matches what you reviewed');
  });

  it('never sends a task queued before digests were kept', async () => {
    const draft = await campaignFor();
    const taskId = await request(draft, 'simulated');
    await world.sql('update coldoutbox.ai_tasks set input_summary = null where id = $1', [taskId]);
    // Its job may be gone: it is queued again, to be released rather than sent.
    const queued: unknown[] = [];
    const boss = {
      send: (_name: string, data: unknown) => {
        queued.push(data);
        return Promise.resolve(randomUUID());
      },
    } as unknown as typeof world.h.boss;
    await requeueOpenAiTasks({ db: world.h.db, boss }, 0);
    expect(queued).toContainEqual({ workspaceId: world.owner.ws, taskId });
    const { prompts, provider } = capture();
    await run(taskId, provider);
    expect(prompts).toEqual([]);
    expect(await taskRow(taskId)).toEqual({ status: 'failed', error_code: 'input_changed' });
  });

  it('keeps the record of a very large input within its column and still settles the request', async () => {
    const draft = await campaignFor();
    const columns = Array.from({ length: 40 }, (_, i) => `Fact ${String(i)}`);
    await world.sql('update coldoutbox.leads set custom_fields = $2::jsonb where id = $1', [
      draft.leadId,
      JSON.stringify(Object.fromEntries(columns.map((c) => [c, `清${'清'.repeat(900)}`]))),
    ]);
    await saveSettings(draft.campaign, (s) => (s.ai.extraFields = columns));
    const taskId = await request(draft);
    const { prompts, provider } = capture();
    await run(taskId, provider);
    expect(prompts).toHaveLength(1);
    expect((await taskRow(taskId))?.status).toBe('succeeded');
    expect(await entries(taskId)).toEqual(['consume', 'reserve']);
  });

  it('never sends to a model other than the confirmed one', async () => {
    const draft = await campaignFor();
    const taskId = await request(draft);
    await world.sql(`update coldoutbox.ai_tasks set model = 'confirmed/model' where id = $1`, [taskId]);
    const { prompts, provider } = capture();
    await run(taskId, { ...provider, external: true });
    expect(prompts).toEqual([]);
    expect(await taskRow(taskId)).toEqual({ status: 'failed', error_code: 'input_changed' });
    expect(await entries(taskId)).toEqual(['release', 'reserve']);
  });

  it('refuses a request when what would be sent changed after the preview, and stores the reviewed digest', async () => {
    const draft = await campaignFor();
    const preview = await world.ok('GET', `${draft.url}/ai`);
    await saveSettings(draft.campaign, (s) => (s.ai.allowedFields = ['first_name', 'company', 'title']));
    const before = await taskCount();
    const refused = await world.call('POST', `${draft.url}/generate`, {
      payer: 'hosted_trial',
      fingerprint: preview.fingerprint,
      operationKey: `op_fix_${randomUUID()}`,
      confirm: true,
    });
    expect(refused.status).toBe(409);
    expect(await taskCount()).toBe(before);

    // Reviewed again, the same request is submitted and keeps the digest of what was sent.
    const taskId = await request(draft);
    const stored = () =>
      world.sql<{ digest: string }>(
        `select input_summary->>'inputDigest' as digest from coldoutbox.ai_tasks where id = $1`,
        [taskId],
      );
    const [queued] = await stored();
    expect((await world.ok('GET', `/ai/tasks/${taskId}`)).inputs).toBeNull();
    const { prompts, provider } = capture();
    await run(taskId, provider);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Zzq Secret Title');
    expect((await stored())[0]).toEqual(queued);
    expect((await taskRow(taskId))?.status).toBe('succeeded');
  });

  it('binds a batch to its preview, for every person in it', async () => {
    const draft = await campaignFor(2);
    const url = `${draft.campaign}/ai-batch`;
    const shown = await world.ok('GET', `${url}?step=initial`);
    const body = {
      step: 'initial',
      payer: 'hosted_trial',
      expectedCount: 2,
      fingerprint: shown.fingerprint,
      operationKey: `op_fix_${randomUUID()}`,
      confirm: true,
    };
    await saveSettings(draft.campaign, (s) => (s.ai.brief = 'A different brief.'));
    const before = await taskCount();
    expect((await world.call('POST', url, body)).status).toBe(409);
    expect(await taskCount()).toBe(before);

    const fresh = await world.ok('GET', `${url}?step=initial`);
    const started = await world.ok('POST', url, { ...body, fingerprint: fresh.fingerprint });
    const [first, second] = started.taskIds as [string, string];
    const sent = capture();
    await run(first, sent.provider);
    expect((await taskRow(first))?.status).toBe('succeeded');
    await saveSettings(draft.campaign, (s) => (s.ai.allowedFields = ['first_name', 'company', 'title']));
    await run(second, sent.provider);
    expect(sent.prompts).toHaveLength(1);
    expect(await taskRow(second)).toEqual({ status: 'failed', error_code: 'input_changed' });
    expect(await entries(second)).toEqual(['release', 'reserve']);
  });

  it('sends a reply for a label suggestion only as it was when asked', async () => {
    const leadId = await world.addLead('label@people.test', { firstName: 'Lena' });
    const c = await world.campaign({ name: 'ai label', leadIds: [leadId] });
    await world.run(c.base);
    await world.sendInitial(c.id, leadId);
    const person = { email: 'label@people.test' };
    world.reply(person.email, 'Sounds good, send more details.');
    await world.sync('one@alpha.test');
    const [message] = await world.sql<{ id: string }>(
      `select id from coldoutbox.mail_messages where direction = 'inbound' and from_address = $1`,
      [person.email],
    );
    await world.ok('PUT', '/ai/settings', { replySuggestions: true });
    const ask = () =>
      world.ok('POST', `/inbox/messages/${message?.id ?? ''}/suggest`, {
        payer: 'simulated',
        operationKey: `op_fix_${randomUUID()}`,
        confirm: true,
      });
    const changed = String((await ask()).id);
    await world.sql(`update coldoutbox.mail_messages set subject = subject || ' (edited)' where id = $1`, [
      message?.id,
    ]);
    const sent = capture();
    await run(changed, sent.provider);
    expect(sent.prompts).toEqual([]);
    expect(await taskRow(changed)).toEqual({ status: 'failed', error_code: 'input_changed' });

    const unchanged = String((await ask()).id);
    await run(unchanged, sent.provider);
    expect(sent.prompts).toHaveLength(1);
    expect((await taskRow(unchanged))?.status).toBe('succeeded');
  });
});

describe('a request already at the provider is always settled', () => {
  async function submitted() {
    const draft = await campaignFor();
    const taskId = await request(draft);
    const provider = slow();
    await run(taskId, provider.provider, { pollBudgetMs: 0 });
    expect((await taskRow(taskId))?.status).toBe('submitted');
    return { draft, taskId, ...provider };
  }

  it.each([
    ['the person is blocked', (d: Draft) => world.ok('POST', `/leads/${d.leadId}/do-not-contact`, {})],
    [
      'the person is removed from the campaign',
      async (d: Draft) =>
        world.ok('POST', `${d.campaign}/audience`, {
          expectedRevision: (await world.ok('GET', d.campaign)).revision,
          removeLeadIds: [d.leadId],
        }),
    ],
    [
      'the campaign is archived',
      async (d: Draft) =>
        world.ok('POST', `${d.campaign}/archive`, {
          expectedRevision: (await world.ok('GET', d.campaign)).revision,
        }),
    ],
    ['AI is turned off for the campaign', (d: Draft) => saveSettings(d.campaign, (s) => (s.ai = null))],
  ])('withholds the draft, returns the unit once and frees the slot when %s', async (_name, change) => {
    const slots = await inFlight();
    const t = await submitted();
    await change(t.draft);
    await run(t.taskId, t.provider);
    await run(t.taskId, t.provider);
    expect(await taskRow(t.taskId)).toEqual({ status: 'failed', error_code: 'not_eligible' });
    expect(t.seen).toEqual({ submits: 1, polls: 1 });
    expect(await entries(t.taskId)).toEqual(['release', 'reserve']);
    expect(await reservation(t.taskId)).toBe('released');
    expect(await inFlight()).toBe(slots);
    const [edits] = await world.sql<{ n: number }>(
      'select count(*)::int as n from coldoutbox.campaign_draft_edits where ai_task_id = $1',
      [t.taskId],
    );
    expect(edits?.n).toBe(0);
  });

  it('holds the unit and frees the slot when the server has AI turned off', async () => {
    const slots = await inFlight();
    const t = await submitted();
    await run(t.taskId, t.provider, { ai: { ...AI, mode: 'off', hosted: HOSTED_OFF } });
    expect(await taskRow(t.taskId)).toEqual({ status: 'unknown', error_code: 'ai_off' });
    expect(await reservation(t.taskId)).toBe('held');
    expect(await inFlight()).toBe(slots);
    expect((await world.ok('GET', `/ai/tasks/${t.taskId}`)).resolvable).toBe(true);
    await world.ok('POST', `/ai/tasks/${t.taskId}/resolve`);
    expect(await entries(t.taskId)).toEqual(['release', 'reserve']);
  });

  it('queues a task whose job is gone, and the run settles it without submitting again', async () => {
    const t = await submitted();
    await world.ok('POST', `/leads/${t.draft.leadId}/do-not-contact`, {});
    const queued: unknown[] = [];
    const boss = {
      send: (_name: string, data: unknown) => {
        queued.push(data);
        return Promise.resolve(randomUUID());
      },
    } as unknown as typeof world.h.boss;
    // Recent tasks are left to their own job on the hourly pass; the startup pass takes them all.
    await requeueOpenAiTasks({ db: world.h.db, boss }, 2 * 60 * 60);
    expect(queued).toEqual([]);
    await requeueOpenAiTasks({ db: world.h.db, boss }, 0);
    expect(queued).toContainEqual({ workspaceId: world.owner.ws, taskId: t.taskId });
    await run(t.taskId, t.provider);
    expect((await taskRow(t.taskId))?.status).toBe('failed');
    expect(t.seen.submits).toBe(1);
  });
});
