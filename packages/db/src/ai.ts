import { sql } from 'drizzle-orm';
import { fromDrizzle, type PgBoss } from 'pg-boss';
import type { AiPayer, AiTaskKind, AiTaskState, OutcomeKind, ReplyLabel, SequenceStep } from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { genuine } from './context.ts';
import { AI_TASK_QUEUE, RESEARCH_QUEUE, type AiTaskJobData, type ResearchJobData } from './queue.ts';

/**
 * S07 storage for optional AI and outcomes: writing samples, the workspace's
 * own provider key, AI settings and tasks, company research, reply labels
 * and recorded outcomes. Callers run inside withDbContext() with the
 * workspace set; every query also names the workspace.
 */

const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;
const textArray = (values: readonly string[]) => sql`${sql.param(values)}::text[]`;
const iso = (v: string | Date | null): string | null => (v === null ? null : new Date(v).toISOString());

// ---------------------------------------------------------------------------
// Writing samples (1.44)
// ---------------------------------------------------------------------------

export interface SampleRow {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  createdByName: string | null;
}

export async function listSamples(tx: Transaction, workspaceId: string): Promise<SampleRow[]> {
  const rows = await tx.execute<{
    id: string;
    title: string;
    body: string;
    created_at: string;
    created_by_name: string | null;
  }>(sql`
    select s.id, s.title, s.body, s.created_at::text as created_at, u.display_name as created_by_name
      from coldoutbox.writing_samples s left join coldoutbox.users u on u.id = s.created_by
     where s.workspace_id = ${workspaceId} and s.removed_at is null
     order by s.created_at desc limit 100`);
  return rows.rows.map((r) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    createdAt: iso(r.created_at) ?? '',
    createdByName: r.created_by_name,
  }));
}

export async function samplesByIds(tx: Transaction, workspaceId: string, ids: string[]): Promise<SampleRow[]> {
  if (ids.length === 0) return [];
  const all = await listSamples(tx, workspaceId);
  return ids.map((id) => all.find((s) => s.id === id)).filter((s): s is SampleRow => s !== undefined);
}

export async function insertSample(
  tx: Transaction,
  input: { workspaceId: string; title: string; body: string; userId: string },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.writing_samples (workspace_id, title, body, created_by)
    values (${input.workspaceId}, ${input.title}, ${input.body}, ${input.userId}) returning id`);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error('sample was not written');
  return id;
}

/** Remove a sample: its text is deleted, only the record that it existed stays. */
export async function removeSample(tx: Transaction, workspaceId: string, id: string, userId: string): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.writing_samples set title = '', body = '', removed_at = now(), removed_by = ${userId}
     where workspace_id = ${workspaceId} and id = ${id} and removed_at is null`);
  return (res.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// The workspace's own provider key and AI settings
// ---------------------------------------------------------------------------

export interface AiCredentialRow {
  provider: 'wiro';
  keyId: string;
  sealed: Buffer;
  hint: string;
  configuredAt: string;
  configuredByName: string | null;
  lastStatus: string | null;
  lastUsedAt: string | null;
}

export async function getAiCredential(
  tx: Transaction,
  workspaceId: string,
  provider: 'wiro',
): Promise<AiCredentialRow | null> {
  const rows = await tx.execute<{
    provider: 'wiro';
    key_id: string;
    sealed: Buffer;
    hint: string;
    configured_at: string;
    configured_by_name: string | null;
    last_status: string | null;
    last_used_at: string | null;
  }>(sql`
    select c.provider, c.key_id, c.sealed, c.hint, c.configured_at::text as configured_at,
           u.display_name as configured_by_name, c.last_status, c.last_used_at::text as last_used_at
      from coldoutbox.ai_credentials c left join coldoutbox.users u on u.id = c.configured_by
     where c.workspace_id = ${workspaceId} and c.provider = ${provider}`);
  const r = rows.rows[0];
  return r
    ? {
        provider: r.provider,
        keyId: r.key_id,
        sealed: r.sealed,
        hint: r.hint,
        configuredAt: iso(r.configured_at) ?? '',
        configuredByName: r.configured_by_name,
        lastStatus: r.last_status,
        lastUsedAt: iso(r.last_used_at),
      }
    : null;
}

export async function saveAiCredential(
  tx: Transaction,
  input: { workspaceId: string; provider: 'wiro'; keyId: string; sealed: Buffer; hint: string; userId: string },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.ai_credentials (workspace_id, provider, key_id, sealed, hint, configured_by)
    values (${input.workspaceId}, ${input.provider}, ${input.keyId}, ${input.sealed}, ${input.hint}, ${input.userId})
    on conflict (workspace_id, provider) do update
       set key_id = excluded.key_id, sealed = excluded.sealed, hint = excluded.hint,
           configured_by = excluded.configured_by, configured_at = now(), last_status = null, last_used_at = null`);
}

export async function deleteAiCredential(tx: Transaction, workspaceId: string, provider: 'wiro'): Promise<boolean> {
  const res = await tx.execute(sql`
    delete from coldoutbox.ai_credentials where workspace_id = ${workspaceId} and provider = ${provider}`);
  return (res.rowCount ?? 0) > 0;
}

export async function setAiCredentialStatus(
  tx: Transaction,
  workspaceId: string,
  provider: 'wiro',
  status: string,
): Promise<void> {
  await tx.execute(sql`
    update coldoutbox.ai_credentials set last_status = ${status.slice(0, 40)}, last_used_at = now()
     where workspace_id = ${workspaceId} and provider = ${provider}`);
}

export async function getAiSettings(tx: Transaction, workspaceId: string): Promise<{ replySuggestions: boolean }> {
  const rows = await tx.execute<{ reply_suggestions: boolean }>(sql`
    select reply_suggestions from coldoutbox.ai_settings where workspace_id = ${workspaceId}`);
  return { replySuggestions: rows.rows[0]?.reply_suggestions ?? false };
}

export async function setAiSettings(
  tx: Transaction,
  input: { workspaceId: string; replySuggestions: boolean; userId: string },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.ai_settings (workspace_id, reply_suggestions, updated_by)
    values (${input.workspaceId}, ${input.replySuggestions}, ${input.userId})
    on conflict (workspace_id) do update
       set reply_suggestions = excluded.reply_suggestions, updated_by = excluded.updated_by, updated_at = now()`);
}

// ---------------------------------------------------------------------------
// AI tasks
// ---------------------------------------------------------------------------

export interface AiTaskRow {
  id: string;
  workspaceId: string;
  kind: AiTaskKind;
  payer: AiPayer;
  provider: string;
  model: string | null;
  status: AiTaskState;
  operationKey: string;
  campaignId: string | null;
  leadId: string | null;
  step: SequenceStep | null;
  baseFingerprint: string | null;
  messageId: string | null;
  inputSummary: Record<string, unknown> | null;
  providerTaskId: string | null;
  resultSubject: string | null;
  resultBody: string | null;
  resultLabel: ReplyLabel | null;
  costUsd: string | null;
  errorCode: string | null;
  attempts: number;
  units: number;
  regenerate: boolean;
  requestedBy: string;
  requestedByName: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

type AiTaskDbRow = {
  id: string;
  workspace_id: string;
  kind: AiTaskKind;
  payer: AiPayer;
  provider: string;
  model: string | null;
  status: AiTaskState;
  operation_key: string;
  campaign_id: string | null;
  lead_id: string | null;
  step: SequenceStep | null;
  base_fingerprint: string | null;
  message_id: string | null;
  input_summary: Record<string, unknown> | null;
  provider_task_id: string | null;
  result_subject: string | null;
  result_body: string | null;
  result_label: ReplyLabel | null;
  cost_usd: string | null;
  error_code: string | null;
  attempts: number;
  units: number;
  regenerate: boolean;
  requested_by: string;
  requested_by_name: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

const TASK_COLUMNS = sql`t.id, t.workspace_id, t.kind, t.payer, t.provider, t.model, t.status, t.operation_key, t.campaign_id,
  t.lead_id, t.step, t.base_fingerprint, t.message_id, t.input_summary, t.provider_task_id, t.result_subject,
  t.result_body, t.result_label, t.cost_usd, t.error_code, t.attempts, t.units, t.regenerate, t.requested_by, u.display_name as requested_by_name,
  t.created_at::text as created_at, t.started_at::text as started_at, t.finished_at::text as finished_at`;

const toTask = (r: AiTaskDbRow): AiTaskRow => ({
  id: r.id,
  workspaceId: r.workspace_id,
  kind: r.kind,
  payer: r.payer,
  provider: r.provider,
  model: r.model,
  status: r.status,
  operationKey: r.operation_key,
  campaignId: r.campaign_id,
  leadId: r.lead_id,
  step: r.step,
  baseFingerprint: r.base_fingerprint,
  messageId: r.message_id,
  inputSummary: r.input_summary,
  providerTaskId: r.provider_task_id,
  resultSubject: r.result_subject,
  resultBody: r.result_body,
  resultLabel: r.result_label,
  costUsd: r.cost_usd,
  errorCode: r.error_code,
  attempts: r.attempts,
  units: r.units,
  regenerate: r.regenerate,
  requestedBy: r.requested_by,
  requestedByName: r.requested_by_name,
  createdAt: iso(r.created_at) ?? '',
  startedAt: iso(r.started_at),
  finishedAt: iso(r.finished_at),
});

export interface NewAiTask {
  workspaceId: string;
  kind: AiTaskKind;
  payer: AiPayer;
  provider: string;
  model: string | null;
  operationKey: string;
  campaignId?: string | null;
  leadId?: string | null;
  step?: SequenceStep | null;
  baseFingerprint?: string | null;
  messageId?: string | null;
  /** S08: 1 for a hosted payer (the unit is reserved in the same transaction), else 0. */
  units?: number;
  regenerate?: boolean;
  requestedBy: string;
  /** What the person confirmed: the worker sends only input with this digest. */
  inputDigest: string;
}

/** Create a task, or return the one already made with this request key (a repeated click asks once). */
export async function insertAiTask(tx: Transaction, t: NewAiTask): Promise<{ id: string; created: boolean }> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.ai_tasks
      (workspace_id, kind, payer, provider, model, operation_key, campaign_id, lead_id, step, base_fingerprint,
       message_id, units, regenerate, requested_by, input_summary)
    values (${t.workspaceId}, ${t.kind}, ${t.payer}, ${t.provider}, ${t.model}, ${t.operationKey}, ${t.campaignId ?? null},
            ${t.leadId ?? null}, ${t.step ?? null}, ${t.baseFingerprint ?? null}, ${t.messageId ?? null}, ${t.units ?? 0}, ${t.regenerate ?? false},
            ${t.requestedBy}, ${JSON.stringify({ inputDigest: t.inputDigest })}::jsonb)
    on conflict (workspace_id, operation_key) do nothing
    returning id`);
  const id = rows.rows[0]?.id;
  if (id) return { id, created: true };
  const existing = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.ai_tasks where workspace_id = ${t.workspaceId} and operation_key = ${t.operationKey}`);
  const found = existing.rows[0]?.id;
  if (!found) throw new Error('task was not written');
  return { id: found, created: false };
}

export async function getAiTask(
  tx: Transaction,
  workspaceId: string,
  id: string,
  options: { lock?: boolean } = {},
): Promise<AiTaskRow | null> {
  if (options.lock)
    await tx.execute(
      sql`select 1 from coldoutbox.ai_tasks where workspace_id = ${workspaceId} and id = ${id} for update`,
    );
  const rows = await tx.execute<AiTaskDbRow>(sql`
    select ${TASK_COLUMNS} from coldoutbox.ai_tasks t left join coldoutbox.users u on u.id = t.requested_by
     where t.workspace_id = ${workspaceId} and t.id = ${id}`);
  const r = rows.rows[0];
  return r ? toTask(r) : null;
}

/**
 * Tasks whose job may be gone: submitted to a provider and still open, left "running" for over an hour, or
 * queued without a confirmed digest (before digests were kept). Queuing them again only reads a result, marks
 * an interrupted request unknown or releases one that may no longer be sent; nothing is resubmitted.
 */
export async function openAiTaskIds(tx: Transaction, workspaceId: string, olderThanSeconds: number): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.ai_tasks
     where workspace_id = ${workspaceId}
       and ((status = 'submitted' and created_at <= now() - make_interval(secs => ${olderThanSeconds}))
         or (status = 'running' and started_at < now() - interval '1 hour')
         or (status = 'queued' and input_summary->>'inputDigest' is null))`);
  return rows.rows.map((r) => r.id);
}

export async function aiTasksByIds(tx: Transaction, workspaceId: string, ids: string[]): Promise<AiTaskRow[]> {
  if (ids.length === 0) return [];
  const rows = await tx.execute<AiTaskDbRow>(sql`
    select ${TASK_COLUMNS} from coldoutbox.ai_tasks t left join coldoutbox.users u on u.id = t.requested_by
     where t.workspace_id = ${workspaceId} and t.id = any(${uuidArray(ids)})`);
  return rows.rows.map(toTask);
}

/** The latest draft tasks of one person in a campaign, one per step. */
export async function latestDraftTasks(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  leadId: string,
): Promise<AiTaskRow[]> {
  const rows = await tx.execute<AiTaskDbRow>(sql`
    select distinct on (t.step) ${TASK_COLUMNS}
      from coldoutbox.ai_tasks t left join coldoutbox.users u on u.id = t.requested_by
     where t.workspace_id = ${workspaceId} and t.kind = 'draft' and t.campaign_id = ${campaignId} and t.lead_id = ${leadId}
     order by t.step, t.created_at desc`);
  return rows.rows.map(toTask);
}

export interface AiTaskPatch {
  status?: AiTaskState;
  inputSummary?: Record<string, unknown> | null;
  providerTaskId?: string | null;
  resultSubject?: string | null;
  resultBody?: string | null;
  resultLabel?: ReplyLabel | null;
  costUsd?: string | null;
  errorCode?: string | null;
  started?: boolean;
  finished?: boolean;
  attempt?: boolean;
}

export async function updateAiTask(tx: Transaction, workspaceId: string, id: string, p: AiTaskPatch): Promise<void> {
  const sets = [];
  if (p.status !== undefined) sets.push(sql`status = ${p.status}`);
  if (p.inputSummary !== undefined)
    sets.push(sql`input_summary = ${p.inputSummary === null ? null : JSON.stringify(p.inputSummary)}::jsonb`);
  if (p.providerTaskId !== undefined) sets.push(sql`provider_task_id = ${p.providerTaskId}`);
  if (p.resultSubject !== undefined) sets.push(sql`result_subject = ${p.resultSubject}`);
  if (p.resultBody !== undefined) sets.push(sql`result_body = ${p.resultBody}`);
  if (p.resultLabel !== undefined) sets.push(sql`result_label = ${p.resultLabel}`);
  if (p.costUsd !== undefined) sets.push(sql`cost_usd = ${p.costUsd}`);
  if (p.errorCode !== undefined) sets.push(sql`error_code = ${p.errorCode}`);
  if (p.started) sets.push(sql`started_at = now()`);
  if (p.finished) sets.push(sql`finished_at = now()`);
  if (p.attempt) sets.push(sql`attempts = attempts + 1`);
  if (sets.length === 0) return;
  await tx.execute(sql`
    update coldoutbox.ai_tasks set ${sql.join(sets, sql`, `)} where workspace_id = ${workspaceId} and id = ${id}`);
}

// ---------------------------------------------------------------------------
// Company research (2.10)
// ---------------------------------------------------------------------------

export interface ResearchRow {
  id: string;
  companyKey: string;
  companyName: string;
  url: string;
  status: 'queued' | 'done' | 'failed' | 'unavailable';
  errorCode: string | null;
  pageTitle: string | null;
  simulated: boolean;
  retrievedAt: string | null;
  createdAt: string;
  requestedByName: string | null;
}

export interface FactRow {
  id: string;
  researchId: string;
  companyKey: string;
  text: string;
  sourceUrl: string;
  retrievedAt: string;
  status: 'pending' | 'approved' | 'rejected';
  decidedAt: string | null;
  decidedByName: string | null;
}

type ResearchDbRow = {
  id: string;
  company_key: string;
  company_name: string;
  url: string;
  status: ResearchRow['status'];
  error_code: string | null;
  page_title: string | null;
  simulated: boolean;
  retrieved_at: string | null;
  created_at: string;
  requested_by_name: string | null;
};

const toResearch = (r: ResearchDbRow): ResearchRow => ({
  id: r.id,
  companyKey: r.company_key,
  companyName: r.company_name,
  url: r.url,
  status: r.status,
  errorCode: r.error_code,
  pageTitle: r.page_title,
  simulated: r.simulated,
  retrievedAt: iso(r.retrieved_at),
  createdAt: iso(r.created_at) ?? '',
  requestedByName: r.requested_by_name,
});

const RESEARCH_COLUMNS = sql`r.id, r.company_key, r.company_name, r.url, r.status, r.error_code, r.page_title, r.simulated,
  r.retrieved_at::text as retrieved_at, r.created_at::text as created_at, u.display_name as requested_by_name`;

export async function insertResearch(
  tx: Transaction,
  input: { workspaceId: string; companyKey: string; companyName: string; url: string; userId: string },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.company_research (workspace_id, company_key, company_name, url, requested_by)
    values (${input.workspaceId}, ${input.companyKey}, ${input.companyName}, ${input.url}, ${input.userId}) returning id`);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error('research was not written');
  return id;
}

export async function getResearch(tx: Transaction, workspaceId: string, id: string): Promise<ResearchRow | null> {
  const rows = await tx.execute<ResearchDbRow>(sql`
    select ${RESEARCH_COLUMNS} from coldoutbox.company_research r left join coldoutbox.users u on u.id = r.requested_by
     where r.workspace_id = ${workspaceId} and r.id = ${id} and ${genuine(sql`r.simulated`)}`);
  const r = rows.rows[0];
  return r ? toResearch(r) : null;
}

/** The latest research per company key, for the given companies. */
export async function latestResearch(
  tx: Transaction,
  workspaceId: string,
  companyKeys: string[],
): Promise<ResearchRow[]> {
  if (companyKeys.length === 0) return [];
  const rows = await tx.execute<ResearchDbRow>(sql`
    select distinct on (r.company_key) ${RESEARCH_COLUMNS}
      from coldoutbox.company_research r left join coldoutbox.users u on u.id = r.requested_by
     where r.workspace_id = ${workspaceId} and r.company_key = any(${textArray(companyKeys)}) and ${genuine(sql`r.simulated`)}
     order by r.company_key, r.created_at desc`);
  return rows.rows.map(toResearch);
}

export async function finishResearch(
  tx: Transaction,
  input: {
    workspaceId: string;
    id: string;
    status: 'done' | 'failed' | 'unavailable';
    errorCode: string | null;
    pageTitle: string | null;
    simulated: boolean;
    facts: string[];
    companyKey: string;
    url: string;
  },
): Promise<number> {
  const res = await tx.execute<{ retrieved_at: string }>(sql`
    update coldoutbox.company_research
       set status = ${input.status}, error_code = ${input.errorCode}, page_title = ${input.pageTitle},
           simulated = ${input.simulated}, retrieved_at = case when ${input.status} = 'done' then now() else null end
     where workspace_id = ${input.workspaceId} and id = ${input.id} and status = 'queued'
     returning coalesce(retrieved_at, now())::text as retrieved_at`);
  const at = res.rows[0]?.retrieved_at;
  if (!at || input.facts.length === 0) return 0;
  for (const text of input.facts) {
    await tx.execute(sql`
      insert into coldoutbox.research_facts (workspace_id, research_id, company_key, text, source_url, retrieved_at)
      values (${input.workspaceId}, ${input.id}, ${input.companyKey}, ${text}, ${input.url}, ${at}::timestamptz)`);
  }
  return input.facts.length;
}

type FactDbRow = {
  id: string;
  research_id: string;
  company_key: string;
  text: string;
  source_url: string;
  retrieved_at: string;
  status: FactRow['status'];
  decided_at: string | null;
  decided_by_name: string | null;
};

const toFact = (r: FactDbRow): FactRow => ({
  id: r.id,
  researchId: r.research_id,
  companyKey: r.company_key,
  text: r.text,
  sourceUrl: r.source_url,
  retrievedAt: iso(r.retrieved_at) ?? '',
  status: r.status,
  decidedAt: iso(r.decided_at),
  decidedByName: r.decided_by_name,
});

export async function factsForResearch(
  tx: Transaction,
  workspaceId: string,
  researchIds: string[],
): Promise<FactRow[]> {
  if (researchIds.length === 0) return [];
  const rows = await tx.execute<FactDbRow>(sql`
    select f.id, f.research_id, f.company_key, f.text, f.source_url, f.retrieved_at::text as retrieved_at, f.status,
           f.decided_at::text as decided_at, u.display_name as decided_by_name
      from coldoutbox.research_facts f left join coldoutbox.users u on u.id = f.decided_by
     where f.workspace_id = ${workspaceId} and f.research_id = any(${uuidArray(researchIds)})
     order by f.research_id, f.id
     limit 2000`);
  return rows.rows.map(toFact);
}

/** Approved facts of a company's latest research, the only research a draft may use. */
export async function approvedFactsFor(tx: Transaction, workspaceId: string, companyKey: string): Promise<FactRow[]> {
  const [latest] = await latestResearch(tx, workspaceId, [companyKey]);
  if (!latest || latest.status !== 'done') return [];
  return (await factsForResearch(tx, workspaceId, [latest.id])).filter((f) => f.status === 'approved');
}

export async function decideFact(
  tx: Transaction,
  input: { workspaceId: string; factId: string; decision: 'approved' | 'rejected'; userId: string },
): Promise<FactRow | null> {
  const res = await tx.execute<{ id: string }>(sql`
    update coldoutbox.research_facts set status = ${input.decision}, decided_by = ${input.userId}, decided_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.factId} returning id`);
  if (!res.rows[0]) return null;
  const rows = await tx.execute<FactDbRow>(sql`
    select f.id, f.research_id, f.company_key, f.text, f.source_url, f.retrieved_at::text as retrieved_at, f.status,
           f.decided_at::text as decided_at, u.display_name as decided_by_name
      from coldoutbox.research_facts f left join coldoutbox.users u on u.id = f.decided_by
     where f.workspace_id = ${input.workspaceId} and f.id = ${input.factId}`);
  const r = rows.rows[0];
  return r ? toFact(r) : null;
}

// ---------------------------------------------------------------------------
// Reply labels (2.11)
// ---------------------------------------------------------------------------

export interface LabelTarget {
  messageId: string;
  mailboxId: string;
  conversationId: string | null;
  direction: 'inbound' | 'outbound';
  autoKind: string | null;
  subject: string;
  providerMessageId: string;
  bodyKeyId: string | null;
  bodySealed: Buffer | null;
  leadId: string | null;
}

/** A kept message with what labelling needs; the lead is the conversation's lead the message came from. */
export async function labelTarget(
  tx: Transaction,
  workspaceId: string,
  messageId: string,
): Promise<LabelTarget | null> {
  const rows = await tx.execute<{
    id: string;
    mailbox_id: string;
    conversation_id: string | null;
    direction: 'inbound' | 'outbound';
    auto_kind: string | null;
    subject: string;
    provider_message_id: string;
    body_key_id: string | null;
    body_sealed: Buffer | null;
    lead_id: string | null;
  }>(sql`
    select m.id, m.mailbox_id, m.conversation_id, m.direction, m.auto_kind, m.subject, m.provider_message_id,
           m.body_key_id, m.body_sealed,
           (select cl.lead_id from coldoutbox.conversation_leads cl
              join coldoutbox.leads l on l.workspace_id = cl.workspace_id and l.id = cl.lead_id
             where cl.workspace_id = m.workspace_id and cl.conversation_id = m.conversation_id
             order by (l.email_key = m.from_address) desc, cl.lead_id limit 1) as lead_id
      from coldoutbox.mail_messages m
     where m.workspace_id = ${workspaceId} and m.id = ${messageId} and m.removed_at is null`);
  const r = rows.rows[0];
  return r
    ? {
        messageId: r.id,
        mailboxId: r.mailbox_id,
        conversationId: r.conversation_id,
        direction: r.direction,
        autoKind: r.auto_kind,
        subject: r.subject,
        providerMessageId: r.provider_message_id,
        bodyKeyId: r.body_key_id,
        bodySealed: r.body_sealed,
        leadId: r.lead_id,
      }
    : null;
}

export async function insertReplyLabel(
  tx: Transaction,
  input: {
    workspaceId: string;
    messageId: string;
    mailboxId: string;
    leadId: string | null;
    label: ReplyLabel;
    source: 'person' | 'suggestion';
    aiTaskId?: string | null;
    userId?: string | null;
  },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.reply_labels (workspace_id, message_id, mailbox_id, lead_id, label, source, ai_task_id, set_by)
    values (${input.workspaceId}, ${input.messageId}, ${input.mailboxId}, ${input.leadId}, ${input.label}, ${input.source},
            ${input.aiTaskId ?? null}, ${input.userId ?? null})`);
}

export interface MessageLabels {
  messageId: string;
  label: ReplyLabel | null;
  labelledAt: string | null;
  labelledByName: string | null;
  suggestion: ReplyLabel | null;
  suggestedAt: string | null;
  history: number;
}

/** The current person label and AI suggestion of every inbound human message in a conversation. */
export async function conversationLabels(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
): Promise<MessageLabels[]> {
  const rows = await tx.execute<{
    message_id: string;
    label: ReplyLabel | null;
    labelled_at: string | null;
    labelled_by_name: string | null;
    suggestion: ReplyLabel | null;
    suggested_at: string | null;
    history: number;
  }>(sql`
    select m.id as message_id,
           p.label, p.created_at::text as labelled_at, pu.display_name as labelled_by_name,
           s.label as suggestion, s.created_at::text as suggested_at,
           (select count(*)::int from coldoutbox.reply_labels x where x.workspace_id = m.workspace_id and x.message_id = m.id) as history
      from coldoutbox.mail_messages m
      left join lateral (select r.label, r.created_at, r.set_by from coldoutbox.reply_labels r
         where r.workspace_id = m.workspace_id and r.message_id = m.id and r.source = 'person'
         order by r.created_at desc limit 1) p on true
      left join coldoutbox.users pu on pu.id = p.set_by
      left join lateral (select r.label, r.created_at from coldoutbox.reply_labels r
         where r.workspace_id = m.workspace_id and r.message_id = m.id and r.source = 'suggestion'
         order by r.created_at desc limit 1) s on true
     where m.workspace_id = ${workspaceId} and m.conversation_id = ${conversationId}
       and m.direction = 'inbound' and m.auto_kind is null and m.removed_at is null
     order by m.received_at
     limit 200`);
  return rows.rows.map((r) => ({
    messageId: r.message_id,
    label: r.label,
    labelledAt: iso(r.labelled_at),
    labelledByName: r.labelled_by_name,
    suggestion: r.suggestion,
    suggestedAt: iso(r.suggested_at),
    history: r.history,
  }));
}

// ---------------------------------------------------------------------------
// Recorded outcomes
// ---------------------------------------------------------------------------

export interface OutcomeRow {
  id: string;
  leadId: string;
  campaignId: string | null;
  campaignName: string | null;
  outcome: OutcomeKind;
  note: string | null;
  recordedAt: string;
  recordedByName: string | null;
  withdrawnAt: string | null;
}

export async function outcomesForLead(tx: Transaction, workspaceId: string, leadId: string): Promise<OutcomeRow[]> {
  const rows = await tx.execute<{
    id: string;
    lead_id: string;
    campaign_id: string | null;
    campaign_name: string | null;
    outcome: OutcomeKind;
    note: string | null;
    recorded_at: string;
    recorded_by_name: string | null;
    withdrawn_at: string | null;
  }>(sql`
    select o.id, o.lead_id, o.campaign_id, c.name as campaign_name, o.outcome, o.note, o.recorded_at::text as recorded_at,
           u.display_name as recorded_by_name, o.withdrawn_at::text as withdrawn_at
      from coldoutbox.contact_outcomes o
      left join coldoutbox.campaigns c on c.workspace_id = o.workspace_id and c.id = o.campaign_id
      left join coldoutbox.users u on u.id = o.recorded_by
     where o.workspace_id = ${workspaceId} and o.lead_id = ${leadId}
     order by o.recorded_at desc limit 50`);
  return rows.rows.map((r) => ({
    id: r.id,
    leadId: r.lead_id,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    outcome: r.outcome,
    note: r.note,
    recordedAt: iso(r.recorded_at) ?? '',
    recordedByName: r.recorded_by_name,
    withdrawnAt: iso(r.withdrawn_at),
  }));
}

export async function insertOutcome(
  tx: Transaction,
  input: {
    workspaceId: string;
    leadId: string;
    campaignId: string | null;
    outcome: OutcomeKind;
    note: string | null;
    userId: string;
  },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    insert into coldoutbox.contact_outcomes (workspace_id, lead_id, campaign_id, outcome, note, recorded_by)
    values (${input.workspaceId}, ${input.leadId}, ${input.campaignId}, ${input.outcome}, ${input.note}, ${input.userId})
    returning id`);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error('outcome was not written');
  return id;
}

export async function withdrawOutcome(
  tx: Transaction,
  input: { workspaceId: string; leadId: string; outcomeId: string; userId: string },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.contact_outcomes set withdrawn_at = now(), withdrawn_by = ${input.userId}
     where workspace_id = ${input.workspaceId} and lead_id = ${input.leadId} and id = ${input.outcomeId}
       and withdrawn_at is null`);
  return (res.rowCount ?? 0) > 0;
}

/** Campaigns a lead is or was enrolled in, for choosing an outcome's campaign. */
export async function leadCampaigns(
  tx: Transaction,
  workspaceId: string,
  leadId: string,
): Promise<{ id: string; name: string }[]> {
  const rows = await tx.execute<{ id: string; name: string }>(sql`
    select c.id, c.name from coldoutbox.campaign_enrollments e
      join coldoutbox.campaigns c on c.workspace_id = e.workspace_id and c.id = e.campaign_id
     where e.workspace_id = ${workspaceId} and e.lead_id = ${leadId}
     order by c.updated_at desc limit 50`);
  return rows.rows;
}

// ---------------------------------------------------------------------------
// Jobs, committed with the request that asked for them
// ---------------------------------------------------------------------------

export async function enqueueAiTask(
  tx: Transaction,
  boss: PgBoss,
  data: AiTaskJobData,
  options: { startAfterSeconds?: number } = {},
): Promise<boolean> {
  const id = await boss.send(AI_TASK_QUEUE, data, {
    db: fromDrizzle(tx, sql),
    ...(options.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {}),
  });
  return id !== null;
}

export async function enqueueResearch(tx: Transaction, boss: PgBoss, data: ResearchJobData): Promise<boolean> {
  const id = await boss.send(RESEARCH_QUEUE, data, { db: fromDrizzle(tx, sql) });
  return id !== null;
}
export async function leadInWorkspace(tx: Transaction, workspaceId: string, leadId: string): Promise<boolean> {
  const rows = await tx.execute<{ id: string }>(sql`
    select id from coldoutbox.leads where workspace_id = ${workspaceId} and id = ${leadId}`);
  return rows.rows.length > 0;
}

/** The mailbox a conversation belongs to, or null when it does not exist in this workspace. */
export async function conversationMailbox(
  tx: Transaction,
  workspaceId: string,
  conversationId: string,
): Promise<string | null> {
  const rows = await tx.execute<{ mailbox_id: string }>(sql`
    select mailbox_id from coldoutbox.mail_conversations where workspace_id = ${workspaceId} and id = ${conversationId}`);
  return rows.rows[0]?.mailbox_id ?? null;
}
