/**
 * A draft written outside ColdOutbox is noticed when anything meaningful about its recipient changed, whether or
 * not that detail was shared, and waits for a person's review before it can be approved or sent. Nothing that
 * was not selected ever leaves. Synthetic .test addresses and simulated mailboxes only; no model is called.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-unsafe-return */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  draftView,
  externalBatchDetail,
  importReport,
  writingPage,
  type DraftStepView,
  type ExternalBatchDetail,
} from '@coldoutbox/contracts';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test']);

beforeAll(async () => {
  await world.start('change-detection');
}, 180_000);

afterAll(async () => {
  await world.stop();
});

const OPT_OUT = 'Reply stop and I will not write again.';
let serial = 0;

async function person(first = 'Rahul', company = 'Google') {
  serial += 1;
  const email = `${first.toLowerCase()}${String(serial)}@person${String(serial)}.test`;
  const id = await world.addLead(email, { firstName: first, company, title: 'Engineer' });
  await patch(id, { customFields: { 'Technical Area': 'Search', Phone: '+91 90000 10000' } });
  return id;
}

async function patch(leadId: string, change: Record<string, unknown>) {
  const lead = await world.ok('GET', `/leads/${leadId}`);
  await world.ok('PATCH', `/leads/${leadId}`, { version: lead.version, ...change });
}

/** An individual-approval campaign that shares only the first name with the outside writer. */
async function campaign(people: string[]) {
  serial += 1;
  const created = await world.ok('POST', '/campaigns', {
    name: `Change ${String(serial)}`,
    approvalMode: 'individual',
    writingMethod: 'external_ai',
  });
  const id = String(created.id);
  const base = `/campaigns/${id}`;
  let d = await world.ok('GET', base);
  await world.ok('POST', `${base}/audience`, { expectedRevision: d.revision, addLeadIds: people });
  d = await world.ok('GET', base);
  const s = structuredClone(d.settings);
  s.senders.mailboxIds = [world.mailbox('one@alpha.test')];
  s.sequence.followUps = 0;
  s.sequence.signature = 'Sam';
  s.schedule = {
    ...s.schedule,
    timeZone: 'UTC',
    startDate: new Date().toISOString().slice(0, 10),
    endDate: null,
    days: [1, 2, 3, 4, 5, 6, 7],
    windowStart: '00:00',
    windowEnd: '23:59',
    excluded: [],
  };
  s.writing = { ...s.writing, background: 'I am a new graduate.', fields: ['first_name'], extraFields: [] };
  await world.ok('PUT', base, { expectedRevision: d.revision, name: d.name, settings: s });
  return { id, base };
}

async function exportBatch(base: string, size = 1, retryOf?: ExternalBatchDetail) {
  const d = await world.ok('GET', base);
  const made = await world.ok('POST', `${base}/external/batches`, {
    batchSize: size,
    include: 'all',
    expectedRevision: d.revision,
    ...(retryOf ? { retryOf: retryOf.batch.id } : {}),
  });
  return externalBatchDetail.parse(made);
}

const answer = (batch: ExternalBatchDetail, text = (first: string) => `Hi ${first},\n\nA short note. ${OPT_OUT}`) =>
  JSON.stringify({
    version: 1,
    batch_id: batch.batch.label,
    drafts: batch.recipients.map((r) => ({
      ref: r.ref,
      subject: 'Hello',
      body: text((r.name ?? '').split(' ')[0] ?? ''),
    })),
  });

const read = async (base: string, batch: ExternalBatchDetail, extra: Record<string, unknown> = {}, path = 'import') =>
  importReport.parse(
    await world.ok('POST', `${base}/external/batches/${String(batch.batch.id)}/${path}`, {
      raw: answer(batch),
      ...extra,
    }),
  );

const initial = async (base: string, leadId: string): Promise<DraftStepView> => {
  const step = draftView.parse(await world.ok('GET', `${base}/drafts/${leadId}`)).steps[0];
  if (!step) throw new Error('no initial step');
  return step;
};

const warning = (step: DraftStepView) => step.findings.find((f) => f.code.startsWith('recipient_'));

const approve = (base: string, leadId: string, step: DraftStepView) =>
  world.call('POST', `${base}/drafts/${leadId}/initial/decision`, {
    decision: 'approved',
    fingerprint: step.fingerprint,
  });

const acknowledge = async (base: string, step: DraftStepView) =>
  world.ok('POST', `${base}/acknowledgments`, {
    step: 'initial',
    leadId: step.ackTarget.leadId,
    fingerprint: step.ackTarget.fingerprint,
    code: warning(step)?.code,
  });

/** One person, exported, then changed, then the answer read back. */
async function changedAfterExport(change: (leadId: string) => Promise<unknown>) {
  const leadId = await person();
  const c = await campaign([leadId]);
  const batch = await exportBatch(c.base);
  await change(leadId);
  const report = await read(c.base, batch, {}, 'validate');
  return { leadId, ...c, batch, report };
}

describe('noticing what changed after an export', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['a shared detail', { fields: { firstName: 'Rohit' } }, 'First name'],
    ['a company that was not shared', { fields: { company: 'Microsoft' } }, 'Company'],
    ['a designation that was not shared', { fields: { title: 'Director' } }, 'Job title'],
    ['an Extra Information field', { customFields: { 'Technical Area': 'Payments' } }, 'Technical Area'],
    ['an added detail', { fields: { city: 'Pune' } }, 'City'],
    ['a removed detail', { fields: { title: null } }, 'Job title'],
  ];
  it.each(cases)('holds an answer after %s changes, naming the field only', async (_what, change, label) => {
    const { report, base, batch, leadId } = await changedAfterExport((id) => patch(id, change));
    expect(report).toMatchObject({ valid: 0, needsCheck: 1 });
    expect(report.entries[0]?.status).toBe('needs_check');
    const problems = report.entries[0]?.problems.join(' ');
    expect(problems).toContain('details changed');
    expect(problems).toContain(label);
    expect(problems).not.toMatch(/Microsoft|Director|Payments|Pune|Rohit/);
    // Nothing is written unless the person chooses to.
    expect(await read(base, batch)).toMatchObject({ written: 0, needsCheck: 1 });
    expect((await initial(base, leadId)).edited).toBe(false);
  });

  it('holds an answer after the email address changes', async () => {
    // No ColdOutbox action changes a lead's address; arranged directly, so detection does not depend on that.
    const { report } = await changedAfterExport((id) =>
      world.arrange(`update coldoutbox.leads set email = 'moved.' || email where id = '${id}'`),
    );
    expect(report.needsCheck).toBe(1);
    expect(report.entries[0]?.problems.join(' ')).toContain('Email address');
  });

  it('says nothing when nothing meaningful changed', async () => {
    const { report, base, batch, leadId } = await changedAfterExport(async (id) => {
      // Record keeping: priority, tags, a phone number, internal notes and the update time itself.
      await patch(id, {
        priority: 3,
        tags: ['warm'],
        customFields: { 'Technical Area': 'Search', Phone: '+91 90000 20000', 'Internal notes': 'met at a fair' },
      });
      await world.arrange(`update coldoutbox.leads set updated_at = now() + interval '1 day' where id = '${id}'`);
    });
    expect(report).toMatchObject({ valid: 1, needsCheck: 0 });
    await read(base, batch);
    const step = await initial(base, leadId);
    expect(warning(step)).toBeUndefined();
    expect((await approve(base, leadId, step)).status).toBe(200);
  });

  it('writes the unaffected people of a batch and holds only the changed one', async () => {
    const kept = await person('Asha');
    const moved = await person('Rahul');
    const { base } = await campaign([kept, moved]);
    const batch = await exportBatch(base, 2);
    await patch(moved, { fields: { company: 'Microsoft' } });
    const report = await read(base, batch);
    expect(report).toMatchObject({ written: 1, valid: 1, needsCheck: 1 });
    const fine = await initial(base, kept);
    expect(fine.edited).toBe(true);
    expect((await approve(base, kept, fine)).status).toBe(200);
    expect((await initial(base, moved)).edited).toBe(false);
  });
});

describe('a changed recipient’s draft', () => {
  it('cannot be approved until a person reviews it, and asks again after another change', async () => {
    const { base, batch, leadId } = await changedAfterExport((id) => patch(id, { fields: { company: 'Microsoft' } }));
    expect(await read(base, batch, { includeFlagged: true })).toMatchObject({ written: 1 });

    let step = await initial(base, leadId);
    expect(warning(step)).toMatchObject({ code: 'recipient_changed', sample: 'Company', acknowledged: false });
    expect(step).toMatchObject({ state: 'needs_acknowledgment', canApprove: false });
    const refused = await approve(base, leadId, step);
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain('acknowledge');
    const writing = writingPage.parse(await world.ok('GET', `${base}/writing?filter=attention`));
    expect(writing.rows.map((r) => r.leadId)).toContain(leadId);

    // Editing the text by hand, even to the same words, does not drop the review.
    await world.ok('POST', `${base}/drafts/${leadId}/initial/edit`, {
      fingerprint: step.fingerprint,
      subject: step.subject,
      body: `Hi Rahul,\n\nA short note. ${OPT_OUT}`,
    });
    step = await initial(base, leadId);
    expect(warning(step)?.acknowledged).toBe(false);
    expect((await approve(base, leadId, step)).status).toBe(409);

    await acknowledge(base, step);
    step = await initial(base, leadId);
    expect(warning(step)?.acknowledged).toBe(true);
    expect((await approve(base, leadId, step)).status).toBe(200);
    expect((await initial(base, leadId)).state).toBe('approved');

    // Another change: neither the review nor the approval carries over.
    await patch(leadId, { fields: { title: 'Director' } });
    const again = await initial(base, leadId);
    expect(again.fingerprint).not.toBe(step.fingerprint);
    expect(again).toMatchObject({ state: 'needs_acknowledgment', canApprove: false });
    expect(warning(again)).toMatchObject({ sample: 'Job title, Company', acknowledged: false });
    // The earlier review cannot be replayed against the new version.
    const replay = await world.call('POST', `${base}/acknowledgments`, {
      step: 'initial',
      leadId,
      fingerprint: step.fingerprint,
      code: 'recipient_changed',
    });
    expect(replay.status).toBe(409);
    expect((await approve(base, leadId, step)).status).toBe(409);
  });

  it('is also flagged when the change comes after a clean import, and a queued email is held', async () => {
    const leadId = await person();
    const c = await campaign([leadId]);
    const batch = await exportBatch(c.base);
    await read(c.base, batch);
    let step = await initial(c.base, leadId);
    expect((await approve(c.base, leadId, step)).status).toBe(200);
    expect((await world.permit(c.base)).status).toBe(200);
    const launched = await world.launch(c.base);
    expect(launched.status, JSON.stringify(launched.body)).toBe(200);

    await patch(leadId, { fields: { company: 'Microsoft' } });
    step = await initial(c.base, leadId);
    expect(step.state).toBe('needs_acknowledgment');
    const queued = await world.intent(c.id, leadId, 'initial');
    expect(await world.dispatchNow(queued.id)).toBe('held');
    expect(await world.intent(c.id, leadId, 'initial')).toMatchObject({ status: 'held', reason: 'approval_changed' });
    const [row] = await world.sql<{ email: string }>(`select email from coldoutbox.leads where id = $1`, [leadId]);
    expect(world.submissions(row?.email ?? '')).toBe(0);
  });

  it('can be rejected, discarded and written again from current details', async () => {
    const { base, batch, leadId } = await changedAfterExport((id) => patch(id, { fields: { company: 'Microsoft' } }));
    await read(base, batch, { includeFlagged: true });
    let step = await initial(base, leadId);
    await world.ok('POST', `${base}/drafts/${leadId}/initial/decision`, {
      decision: 'rejected',
      fingerprint: step.fingerprint,
      note: 'Out of date',
    });
    step = await initial(base, leadId);
    expect(step.state).toBe('rejected');

    await world.ok('POST', `${base}/drafts/${leadId}/initial/edit`, { fingerprint: step.fingerprint, revert: true });
    const fresh = await exportBatch(base, 1, batch);
    expect(fresh.recipients.map((r) => r.leadId)).toEqual([leadId]);
    expect(await read(base, fresh)).toMatchObject({ written: 1, needsCheck: 0 });
    step = await initial(base, leadId);
    expect(warning(step)).toBeUndefined();
    expect((await approve(base, leadId, step)).status).toBe(200);
  });

  it('stays flagged however often the old answer is imported again', async () => {
    const leadId = await person();
    const { base } = await campaign([leadId]);
    const first = await exportBatch(base);
    await read(base, first);
    await patch(leadId, { fields: { company: 'Microsoft' } });
    expect(await read(base, first, { replace: true })).toMatchObject({ written: 0, needsCheck: 1 });
    expect(await read(base, first, { replace: true, includeFlagged: true })).toMatchObject({ written: 0 });
    expect(warning(await initial(base, leadId))).toMatchObject({ code: 'recipient_changed', acknowledged: false });
  });
});
describe('batches and drafts from before this check', () => {
  it.each([
    [
      'a frozen batch without digests',
      `update coldoutbox.campaign_external_batches set snapshot = jsonb_set(snapshot, '{people}',
         (select jsonb_agg(p - 'basis') from jsonb_array_elements(snapshot->'people') p)) where id = `,
    ],
    ['a batch without a snapshot', `update coldoutbox.campaign_external_batches set snapshot = null where id = `],
  ])('asks for a review of every answer from %s', async (_what, statement) => {
    const leadId = await person();
    const { base } = await campaign([leadId]);
    const batch = await exportBatch(base);
    await world.arrange(`${statement}'${String(batch.batch.id)}'`);
    const report = await read(base, batch);
    expect(report).toMatchObject({ written: 0, needsCheck: 1 });
    expect(report.entries[0]?.problems.join(' ')).toContain('cannot be ruled out');
    await read(base, batch, { includeFlagged: true });
    const step = await initial(base, leadId);
    expect(warning(step)).toMatchObject({ code: 'recipient_unverified', acknowledged: false });
    expect((await approve(base, leadId, step)).status).toBe(409);
    await acknowledge(base, step);
    expect((await approve(base, leadId, await initial(base, leadId))).status).toBe(200);
  });

  it('leaves a draft imported before the upgrade as it was', async () => {
    const leadId = await person();
    const { base } = await campaign([leadId]);
    await read(base, await exportBatch(base));
    await world.arrange(
      `update coldoutbox.campaign_draft_edits set recipient_basis = null where lead_id = '${leadId}'`,
    );
    await patch(leadId, { fields: { company: 'Microsoft' } });
    expect(warning(await initial(base, leadId))).toBeUndefined();
  });
});

describe('what leaves the app', () => {
  it('carries no excluded detail and no digest, in the export or any response', async () => {
    const leadId = await person('Rahul', 'Zzqcorp Holdings');
    const { base } = await campaign([leadId]);
    const batch = await exportBatch(base);
    const [stored] = await world.sql<{ basis: Record<string, string> }>(
      `select snapshot->'people'->0->'basis' as basis from coldoutbox.campaign_external_batches where id = $1`,
      [batch.batch.id],
    );
    const digests = Object.values(stored?.basis ?? {});
    // Every meaningful detail is covered, whether or not it was shared.
    expect(Object.keys(stored?.basis ?? {}).sort()).toEqual(
      ['company', 'email', 'firstName', 'fullName', 'title', 'x:technical area'].sort(),
    );
    await patch(leadId, { fields: { company: 'Zzqmoved Limited' } });
    const reopened = externalBatchDetail.parse(
      await world.ok('GET', `${base}/external/batches/${String(batch.batch.id)}`),
    );
    expect(reopened.snapshot.changed).toBe(1);
    expect(reopened.export.sha256).toBe(batch.export.sha256);
    const report = await read(base, batch, { includeFlagged: true });
    const view = await world.ok('GET', `${base}/drafts/${leadId}`);
    const list = await world.ok('GET', `${base}/writing`);

    for (const text of [batch.prompt, reopened.prompt, JSON.stringify(reopened.sample)])
      for (const secret of ['Zzqcorp', 'Zzqmoved', 'Engineer', 'Search', '90000', '.test'])
        expect(text).not.toContain(secret);
    const responses = JSON.stringify([batch, reopened, report, view, list]);
    expect(responses).not.toContain('basis');
    for (const digest of digests) expect(responses).not.toContain(digest);
  });
});
