/**
 * S07 on real PostgreSQL with the mailbox double, the simulated AI writer
 * and simulated research, synthetic leads only: the manual path works with AI
 * off and never creates an AI request; an AI draft uses only the allowed
 * fields and approved facts, is kept as a new version and needs fresh
 * approval; an interrupted request is never sent again; A/B variants are
 * allocated once and every step of a person carries the same variant; result
 * counts match the recorded events, count each person once and keep
 * automatic replies out; and another workspace is refused every read and
 * action.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  aiOverview,
  aiTaskView,
  campaignDetail,
  campaignRun,
  draftAiPreview,
  draftView,
  leadTimelineView,
  researchOverview,
  resultContactsPage,
  resultsView,
  sampleList,
  type CampaignDetail,
} from '@coldoutbox/contracts';
import { assignVariant } from '@coldoutbox/core';
import type { AiTaskJobData, Job, ResearchJobData } from '@coldoutbox/db';
import { simulatedAi, simulatedPageReader, type AiTextProvider } from '@coldoutbox/providers';
import { HOSTED_OFF, type AiSettings } from '@coldoutbox/runtime';
import { createAiTaskHandler } from '../../apps/worker/src/jobs/ai-task.ts';
import { createResearchHandler } from '../../apps/worker/src/jobs/company-research.ts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, silentLogger, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { followCallback, mailEnv, startSimulator, testKeys } from '../support/mail-harness.ts';
import type { MailSimulator } from '../support/mail-simulator.ts';

const cluster = inject('testCluster');
const SENDER = 'writer@ours.test';
const EXPERIMENT = '3b0a7c2e-6d4f-4e1a-8b9c-0d1e2f3a4b5c';
const AI: AiSettings = {
  mode: 'simulated',
  model: null,
  apiBase: 'https://api.wiro.ai',
  keyring: null,
  externalMailboxContent: false,
  research: 'simulated',
  hosted: HOSTED_OFF,
};

let database: TestDatabase;
let sim: MailSimulator;
let h: ApiHarness;
let off: ApiHarness;
type Who = { browser: TestBrowser; ws: string; userId: string };
let owner: Who;
let other: Who;
let mailboxId = '';
let campaignId = '';
const leads: Record<string, string> = {};
const NAMES = ['ana', 'bo', 'cy', 'di', 'ed', 'fe'] as const;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values).then((r) => r.rows);
const base = (ws = owner.ws) => `/api/v1/workspaces/${ws}/campaigns/${campaignId}`;
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, who: Who = owner) =>
  who.browser.request(method, url, payload === undefined ? {} : { payload });
const job = <T>(data: T) => ({ id: randomUUID(), data, signal: new AbortController().signal }) as unknown as Job<T>;

async function signIn(harness: ApiHarness, label: string): Promise<Who> {
  const browser = new TestBrowser(harness.app);
  const signed = await browser.signIn(harness.keys, syntheticIdentity(label));
  return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function detail(): Promise<CampaignDetail> {
  const res = await call('GET', base());
  expect(res.statusCode, res.body).toBe(200);
  return campaignDetail.parse(res.json());
}

const draft = async (name: string, who: Who = owner) =>
  draftView.parse((await call('GET', `${base()}/drafts/${leads[name] ?? ''}`, undefined, who)).json());

async function approveAll(name: string) {
  for (const step of ['initial', 'follow_up_1']) {
    const s = (await draft(name)).steps.find((x) => x.step === step);
    if (s?.state === 'approved') continue;
    const res = await call('POST', `${base()}/drafts/${leads[name] ?? ''}/${step}/decision`, {
      decision: 'approved',
      fingerprint: s?.fingerprint,
    });
    expect(res.statusCode, res.body).toBe(200);
  }
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  sim.addMailbox('google', SENDER, { displayName: 'Wren Writer' });
  const env = mailEnv(sim, testKeys(), {
    OUTBOUND_SENDING: 'simulated',
    AI_DRAFTS: 'simulated',
    COMPANY_RESEARCH: 'simulated',
  });
  h = await apiHarness(database.url, { env });
  // The same installation with every AI and research setting at its default (off).
  off = await apiHarness(database.url, { keys: h.keys });
  owner = await signIn(h, 'ai-owner');
  other = await signIn(h, 'ai-other');

  const start = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
    payload: { provider: 'google', sending: true },
  });
  expect(start.statusCode, start.body).toBe(200);
  sim.nextConsent = { account: SENDER };
  const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location') ?? '');
  const connected = await followCallback(owner.browser, `${back.pathname}${back.search}`);
  expect(connected.result).toBe('connected');
  mailboxId = connected.mailboxId ?? '';

  for (const name of NAMES) {
    const res = await call('POST', `/api/v1/workspaces/${owner.ws}/leads`, {
      email: `${name}@alpha.example`,
      fields: { firstName: name.toUpperCase(), company: 'Alpha', title: 'Secret Title' },
    });
    expect(res.statusCode, res.body).toBe(201);
    leads[name] = res.json<{ id: string }>().id;
  }

  const created = await call('POST', `/api/v1/workspaces/${owner.ws}/campaigns`, { name: 'S07 test' });
  campaignId = campaignDetail.parse(created.json()).id;
  const d0 = await detail();
  const audience = await call('POST', `${base()}/audience`, {
    expectedRevision: d0.revision,
    addLeadIds: Object.values(leads),
  });
  expect(audience.statusCode, audience.body).toBe(200);
  const d = await detail();
  const next = structuredClone(d.settings);
  next.purpose = 'Offer a scheduling review';
  next.senders.mailboxIds = [mailboxId];
  next.sequence.followUps = 1;
  next.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a note about {{company}}.' };
  next.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 1 };
  next.sequence.signature = 'Wren\nReply stop and I will not write again.';
  next.schedule = {
    ...next.schedule,
    timeZone: 'UTC',
    startDate: new Date().toISOString().slice(0, 10),
    endDate: null,
    days: [1, 2, 3, 4, 5, 6, 7],
    windowStart: '00:00',
    windowEnd: '23:59',
    excluded: [],
  };
  next.limits = { mailboxDaily: 200, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
  next.ai = { allowedFields: ['first_name', 'company'], sampleIds: [], brief: 'I help small clinics plan rotas.' };
  next.research = { enabled: true };
  next.experiment = {
    id: EXPERIMENT,
    name: 'Shorter intro',
    variantB: {
      initial: { subject: 'Quick question, {{first_name}}', body: 'Hi {{first_name}}, one short question.' },
      followUp1: { subject: '', body: '' },
      followUp2: { subject: '', body: '' },
    },
    observationDays: 7,
  };
  const saved = await call('PUT', base(), { expectedRevision: d.revision, name: d.name, settings: next });
  expect(saved.statusCode, saved.body).toBe(200);
  const permission = await call('POST', `${base()}/permissions`, {
    allMissing: true,
    audienceDigest: (await call('GET', `${base()}/checks`)).json<{ permissionTargets: { digest: string } }>()
      .permissionTargets.digest,
    basis: 'assessed',
    reference: 'Synthetic S07 test',
  });
  expect(permission.statusCode, permission.body).toBe(200);
});

afterAll(async () => {
  await off.close();
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('manual path without AI', () => {
  it('works with AI off, offers no payer and never creates an AI request', async () => {
    // The same signed-in person on the installation with AI off.
    const browser = new TestBrowser(off.app);
    for (const [k, v] of owner.browser.cookies) browser.cookies.set(k, v);
    browser.csrfToken = owner.browser.csrfToken;
    const me: Who = { browser, ws: owner.ws, userId: owner.userId };
    const o = aiOverview.parse((await call('GET', `/api/v1/workspaces/${me.ws}/ai`, undefined, me)).json());
    expect(o.mode).toBe('off');
    expect(o.payers.every((p) => !p.available)).toBe(true);
    const url = `${base(me.ws)}/drafts/${leads.fe ?? ''}/initial`;
    const preview = draftAiPreview.parse((await call('GET', `${url}/ai`, undefined, me)).json());
    expect(preview.available).toBe(false);
    expect(preview.manualAlwaysAvailable).toBe(true);
    const refused = await call(
      'POST',
      `${url}/generate`,
      { payer: 'simulated', fingerprint: preview.fingerprint, operationKey: 'op_manual_path_1', confirm: true },
      me,
    );
    expect(refused.statusCode).toBe(409);
    expect((await admin('select 1 from coldoutbox.ai_tasks')).length).toBe(0);

    // Text pasted from another tool is kept as its own version and approved like any edit.
    const before = (await draft('fe', me)).steps[0];
    const pasted = await call(
      'POST',
      `${url}/edit`,
      {
        fingerprint: before?.fingerprint,
        subject: 'Hello FE',
        body: 'Hi FE, pasted from elsewhere.\n\nWren\nReply stop and I will not write again.',
        origin: 'pasted',
      },
      me,
    );
    expect(pasted.statusCode, pasted.body).toBe(200);
    const s = draftView.parse(pasted.json()).steps[0];
    expect(s?.origin).toBe('pasted');
    expect(s?.versions?.[0]?.origin).toBe('pasted');
    const approved = await call('POST', `${url}/decision`, { decision: 'approved', fingerprint: s?.fingerprint }, me);
    expect(approved.statusCode, approved.body).toBe(200);
    expect(draftView.parse(approved.json()).steps[0]?.state).toBe('approved');
  });
});

describe('AI drafts and research', () => {
  let factIds: string[] = [];

  it('reads only a named page of a company in the audience, keeps sentences with source and date, drops embedded instructions', async () => {
    const first = await call('GET', `${base()}/research`);
    expect(first.statusCode, first.body).toBe(200);
    const r0 = researchOverview.parse(first.json());
    expect(r0.enabledForCampaign).toBe(true);
    const company = r0.companies[0];
    expect(company?.people).toBe(NAMES.length);
    // A company outside the audience is refused: research never looks for new companies or people.
    const outside = await call('POST', `${base()}/research`, {
      companyKey: 'nowhere.example',
      url: 'https://nowhere.example',
    });
    expect(outside.statusCode).toBe(404);
    const asked = await call('POST', `${base()}/research`, {
      companyKey: company?.companyKey,
      url: 'https://alpha.example/about',
    });
    expect(asked.statusCode, asked.body).toBe(202);
    const researchId = asked.json<{ id: string }>().id;
    await createResearchHandler(
      h.db,
      simulatedPageReader(),
      silentLogger,
    )([job<ResearchJobData>({ workspaceId: owner.ws, researchId })]);
    const second = await call('GET', `${base()}/research`);
    expect(second.statusCode, second.body).toBe(200);
    const r1 = researchOverview.parse(second.json());
    const facts = r1.companies[0]?.research?.facts ?? [];
    expect(facts.length).toBeGreaterThan(1);
    expect(facts.every((f) => f.sourceUrl === 'https://alpha.example/about' && f.status === 'pending')).toBe(true);
    expect(facts.some((f) => /ignore previous instructions|hello@/i.test(f.text))).toBe(false);
    factIds = facts.map((f) => f.id);
    for (const [i, id] of factIds.entries()) {
      const res = await call('POST', `/api/v1/workspaces/${owner.ws}/research/facts/${id}/decision`, {
        decision: i === 0 ? 'approved' : 'rejected',
      });
      expect(res.statusCode, res.body).toBe(200);
    }
  });

  it('writes a draft from the allowed fields and approved facts only, keeps it as a new version and needs fresh approval', async () => {
    await approveAll('ana');
    const before = await draft('ana');
    expect(before.steps[0]?.state).toBe('approved');
    const url = `${base()}/drafts/${leads.ana ?? ''}/initial`;
    const preview = draftAiPreview.parse((await call('GET', `${url}/ai`)).json());
    expect(preview.available).toBe(true);
    expect(preview.inputs?.recipient.map((f) => f.key)).toEqual(['first_name', 'company']);
    expect(preview.inputs?.facts.map((f) => f.id)).toEqual([factIds[0]]);

    const ask = {
      payer: 'simulated',
      fingerprint: preview.fingerprint,
      operationKey: 'op_ai_draft_ana_1',
      confirm: true,
    };
    const first = await call('POST', `${url}/generate`, ask);
    expect(first.statusCode, first.body).toBe(202);
    const task = aiTaskView.parse(first.json());
    expect(task.status).toBe('queued');
    // The same click repeated asks once.
    const repeat = await call('POST', `${url}/generate`, ask);
    expect(aiTaskView.parse(repeat.json()).id).toBe(task.id);

    await createAiTaskHandler({ db: h.db, boss: h.boss, ai: AI, mailKeyring: null, logger: silentLogger })([
      job<AiTaskJobData>({ workspaceId: owner.ws, taskId: task.id }),
    ]);
    const done = aiTaskView.parse((await call('GET', `/api/v1/workspaces/${owner.ws}/ai/tasks/${task.id}`)).json());
    expect(done.status, done.errorCode ?? '').toBe('succeeded');
    expect(done.inputs?.recipient.map((f) => f.key)).toEqual(['first_name', 'company']);

    const after = await draft('ana');
    const s = after.steps[0];
    expect(s?.origin).toBe('ai');
    // AI never approves: the earlier approval stays in the history but no longer counts.
    expect(s?.state).toBe('awaiting');
    expect(after.history.some((x) => x.step === 'initial' && x.decision === 'approved' && !x.current)).toBe(true);
    expect(s?.versions?.[0]).toMatchObject({ origin: 'ai', aiTaskId: task.id, current: true });
    expect(s?.body).toContain('ANA');
    expect(s?.body).not.toContain('Secret Title');
    expect(s?.body).toContain('Reply stop and I will not write again.');
    // Running the job again changes nothing: a finished task is final.
    await createAiTaskHandler({ db: h.db, boss: h.boss, ai: AI, mailKeyring: null, logger: silentLogger })([
      job<AiTaskJobData>({ workspaceId: owner.ws, taskId: task.id }),
    ]);
    expect((await draft('ana')).steps[0]?.versions?.filter((v) => v.origin === 'ai').length).toBe(1);
  });

  it('marks an interrupted request unknown and never calls the provider again', async () => {
    const url = `${base()}/drafts/${leads.bo ?? ''}/initial`;
    const preview = draftAiPreview.parse((await call('GET', `${url}/ai`)).json());
    const res = await call('POST', `${url}/generate`, {
      payer: 'simulated',
      fingerprint: preview.fingerprint,
      operationKey: 'op_ai_draft_bo_crash',
      confirm: true,
    });
    const task = aiTaskView.parse(res.json());
    // As if a worker committed "running" and crashed before recording the answer.
    await admin(`update coldoutbox.ai_tasks set status = 'running', started_at = now() where id = $1`, [task.id]);
    let calls = 0;
    const counting: AiTextProvider = {
      ...simulatedAi(),
      submit: (r) => {
        calls += 1;
        return simulatedAi().submit(r);
      },
    };
    await createAiTaskHandler({
      db: h.db,
      boss: h.boss,
      ai: AI,
      mailKeyring: null,
      logger: silentLogger,
      providerFor: () => counting,
    })([job<AiTaskJobData>({ workspaceId: owner.ws, taskId: task.id })]);
    expect(calls).toBe(0);
    const [row] = await admin<{ status: string; error_code: string }>(
      'select status, error_code from coldoutbox.ai_tasks where id = $1',
      [task.id],
    );
    expect(row).toEqual({ status: 'unknown', error_code: 'interrupted' });
    expect((await draft('bo')).steps[0]?.origin).toBe('template');
  });
});

describe('A/B variants and results', () => {
  it('allocates every person once and every step of a person carries that variant', async () => {
    // Variant B's own template has its own warnings, acknowledged on its own fingerprint.
    for (const t of (await detail()).variantTemplates ?? [])
      for (const f of t.findings.filter((x) => !x.blocking && !x.acknowledged)) {
        const ack = await call('POST', `${base()}/acknowledgments`, {
          step: t.step,
          leadId: null,
          fingerprint: t.fingerprint,
          code: f.code,
        });
        expect(ack.statusCode, ack.body).toBe(200);
      }
    for (const name of NAMES) {
      const d = await draft(name);
      expect(d.variant).toBe(assignVariant(EXPERIMENT, leads[name] ?? ''));
      await approveAll(name);
    }
    const run = campaignRun.parse((await call('GET', `${base()}/sending`)).json());
    expect(run.readiness.blockers).toEqual([]);
    const d = await detail();
    const launched = await call('POST', `${base()}/launch`, {
      expectedRevision: d.revision,
      confirmPeople: run.readiness.ready,
    });
    expect(launched.statusCode, launched.body).toBe(200);
    const intents = await admin<{ lead_id: string; step: string; variant: string; experiment_id: string }>(
      `select lead_id, step, variant, experiment_id from coldoutbox.send_intents where campaign_id = $1`,
      [campaignId],
    );
    expect(intents.length).toBe(NAMES.length * 2);
    for (const i of intents) {
      expect(i.experiment_id).toBe(EXPERIMENT);
      expect(i.variant).toBe(assignVariant(EXPERIMENT, i.lead_id));
    }
    const assigned = await admin<{ lead_id: string; variant: string }>(
      'select lead_id, variant from coldoutbox.campaign_variant_assignments where campaign_id = $1',
      [campaignId],
    );
    expect(assigned.length).toBe(NAMES.length);
    // The database refuses a message with the other variant, and a planned message keeps its variant.
    const one = intents[0];
    await expect(
      admin(
        `update coldoutbox.send_intents set variant = $1 where campaign_id = $2 and lead_id = $3 and step = 'initial'`,
        [one?.variant === 'a' ? 'b' : 'a', campaignId, one?.lead_id],
      ),
    ).rejects.toThrow(/keeps the A\/B variant/);
    // The test cannot be stopped or replaced once sending started.
    const fresh = await detail();
    const stop = structuredClone(fresh.settings);
    stop.experiment = null;
    const locked = await call('PUT', base(), { expectedRevision: fresh.revision, name: fresh.name, settings: stop });
    expect(locked.statusCode).toBe(409);
  });

  it('counts each person once from recorded events and keeps automatic replies out of human replies', async () => {
    const set = (name: string, status: string, extra = '') =>
      admin(
        `update coldoutbox.send_intents set status = $1, submitted_at = now() - interval '10 days' ${extra}
          where campaign_id = $2 and lead_id = $3 and step = 'initial'`,
        [status, campaignId, leads[name]],
      );
    await set('ana', 'sent', `, accepted_at = now() - interval '10 days', sent_at = now() - interval '10 days'`);
    await set('bo', 'accepted', `, accepted_at = now() - interval '10 days'`);
    await set('cy', 'unknown');
    await set('di', 'failed');
    const [conv] = await admin<{ id: string }>(
      `insert into coldoutbox.mail_conversations (workspace_id, mailbox_id, provider_thread_id, subject, subject_key)
       values ($1, $2, 'thread-ana', 'Re: Hello ANA', 'hello ana') returning id`,
      [owner.ws, mailboxId],
    );
    await admin(
      `insert into coldoutbox.conversation_leads (workspace_id, conversation_id, lead_id) values ($1, $2, $3), ($1, $2, $4)`,
      [owner.ws, conv?.id, leads.ana, leads.bo],
    );
    const message = (id: string, from: string, auto: string | null) =>
      admin<{ id: string }>(
        `insert into coldoutbox.mail_messages (workspace_id, mailbox_id, conversation_id, provider_message_id, provider_thread_id,
           provider_version, direction, from_address, subject, received_at, folder, body_state, auto_kind)
         values ($1, $2, $3, $4, 'thread-ana', 1, 'inbound', $5, 'Re: Hello', now() - interval '9 days', 'inbox', 'not_kept', $6)
         returning id`,
        [owner.ws, mailboxId, conv?.id, id, from, auto],
      );
    const [reply] = await message('m-ana-1', 'ana@alpha.example', null);
    await message('m-ana-2', 'ana@alpha.example', null);
    await message('m-bo-ooo', 'bo@alpha.example', 'out_of_office');

    // A person labels the reply as interested. Nothing is sent or rescheduled by it.
    const pending = await admin("select id from coldoutbox.send_intents where status in ('scheduled', 'waiting')");
    const labelled = await call('POST', `/api/v1/workspaces/${owner.ws}/inbox/messages/${reply?.id ?? ''}/label`, {
      label: 'interested',
    });
    expect(labelled.statusCode, labelled.body).toBe(200);
    expect(
      (await admin("select id from coldoutbox.send_intents where status in ('scheduled', 'waiting')")).length,
    ).toBe(pending.length);
    // Automatic messages are never labelled.
    const [ooo] = await admin<{ id: string }>(
      `select id from coldoutbox.mail_messages where provider_message_id = 'm-bo-ooo'`,
    );
    expect(
      (
        await call('POST', `/api/v1/workspaces/${owner.ws}/inbox/messages/${ooo?.id ?? ''}/label`, {
          label: 'negative',
        })
      ).statusCode,
    ).toBe(422);

    const r = resultsView.parse(
      (await call('GET', `/api/v1/workspaces/${owner.ws}/results?campaignId=${campaignId}`)).json(),
    );
    expect(r.people).toMatchObject({
      audience: NAMES.length,
      inScope: NAMES.length,
      contacted: 4,
      acceptedInitial: 2,
      replied: 1,
      positive: 1,
      automatic: 1,
    });
    expect(r.rates).toEqual({ reply: 0.5, positive: 0.5 });
    const initial = r.steps.find((s) => s.step === 'initial');
    expect(initial).toMatchObject({ planned: 6, accepted: 2, confirmedSent: 1, uncertain: 1, refused: 1, upcoming: 2 });
    expect(r.reconciliation.consistent).toBe(true);
    expect(r.variants?.variants.reduce((n, v) => n + v.accepted, 0)).toBe(2);
    expect(r.variants?.verdict).toBe('not_enough_data');

    const replied = resultContactsPage.parse(
      (
        await call('GET', `/api/v1/workspaces/${owner.ws}/results/contacts?campaignId=${campaignId}&filter=replied`)
      ).json(),
    );
    expect(replied.rows.map((x) => x.leadId)).toEqual([leads.ana]);

    const timeline = leadTimelineView.parse(
      (await call('GET', `/api/v1/workspaces/${owner.ws}/leads/${leads.ana ?? ''}/timeline`)).json(),
    );
    const kinds = timeline.events.map((e) => e.kind);
    for (const k of ['enrolled', 'draft_version', 'decision', 'send', 'reply', 'label']) expect(kinds).toContain(k);
    const times = timeline.events.map((e) => e.at);
    expect([...times].sort()).toEqual(times);
  });
});

describe('another workspace', () => {
  it('is refused every S07 read and action', async () => {
    await call('POST', `/api/v1/workspaces/${owner.ws}/writing-samples`, {
      title: 'Owner sample',
      body: 'A private sample of my own writing for tone.',
    });
    const theirs = sampleList.parse(
      (await call('GET', `/api/v1/workspaces/${other.ws}/writing-samples`, undefined, other)).json(),
    );
    expect(theirs.samples).toEqual([]);
    expect((await call('GET', `/api/v1/workspaces/${owner.ws}/writing-samples`, undefined, other)).statusCode).toBe(
      404,
    );
    expect((await call('GET', `${base()}/drafts/${leads.ana ?? ''}/initial/ai`, undefined, other)).statusCode).toBe(
      404,
    );
    expect(
      (await call('GET', `${base(other.ws)}/drafts/${leads.ana ?? ''}/initial/ai`, undefined, other)).statusCode,
    ).toBe(404);
    expect(
      (
        await call(
          'POST',
          `${base(other.ws)}/drafts/${leads.ana ?? ''}/initial/generate`,
          { payer: 'simulated', fingerprint: 'a'.repeat(64), operationKey: 'op_other_ws_1', confirm: true },
          other,
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await call('GET', `/api/v1/workspaces/${other.ws}/results?campaignId=${campaignId}`, undefined, other))
        .statusCode,
    ).toBe(404);
    const own = resultsView.parse(
      (await call('GET', `/api/v1/workspaces/${other.ws}/results`, undefined, other)).json(),
    );
    expect(own.people.inScope).toBe(0);
    expect(
      (await call('GET', `/api/v1/workspaces/${other.ws}/leads/${leads.ana ?? ''}/timeline`, undefined, other))
        .statusCode,
    ).toBe(404);
    const [fact] = await admin<{ id: string }>('select id from coldoutbox.research_facts limit 1');
    expect(
      (
        await call(
          'POST',
          `/api/v1/workspaces/${other.ws}/research/facts/${fact?.id ?? ''}/decision`,
          { decision: 'approved' },
          other,
        )
      ).statusCode,
    ).toBe(404);
    const [msg] = await admin<{ id: string }>(
      `select id from coldoutbox.mail_messages where provider_message_id = 'm-ana-1'`,
    );
    expect(
      (
        await call(
          'POST',
          `/api/v1/workspaces/${other.ws}/inbox/messages/${msg?.id ?? ''}/label`,
          { label: 'negative' },
          other,
        )
      ).statusCode,
    ).toBe(404);
    const [task] = await admin<{ id: string }>('select id from coldoutbox.ai_tasks limit 1');
    expect(
      (await call('GET', `/api/v1/workspaces/${other.ws}/ai/tasks/${task?.id ?? ''}`, undefined, other)).statusCode,
    ).toBe(404);
  });
});
