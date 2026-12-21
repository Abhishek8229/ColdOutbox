import {
  AI_FACT_FIELDS,
  fieldLabel,
  linksIn,
  stepTemplateFor,
  type AiFactField,
  type DraftFact,
  type DraftInputSummary,
  type DraftRequest,
  type SequenceStep,
} from '@coldoutbox/core';
import { approvedFactsFor, samplesByIds } from './ai.ts';
import { evaluate, loadContext, type CampaignContext, type EvaluatedRecipient } from './campaign-evaluate.ts';
import { getCampaign, type RecipientRow } from './campaigns.ts';
import type { Transaction } from './client.ts';

/**
 * The exact input of one AI draft (1.43): built the same way for the preview
 * a person sees before asking and for the request the worker sends, so what
 * is shown is what leaves the app. Only the campaign's allowed lead fields,
 * the person's own brief and purpose, approved research facts of this
 * person's company (when research is on) and the selected samples.
 */

export type DraftInputProblem =
  'campaign_not_found' | 'campaign_archived' | 'ai_not_enabled' | 'not_in_campaign' | 'step_not_planned' | 'blocked';

export interface DraftInput {
  ctx: CampaignContext;
  recipient: EvaluatedRecipient;
  request: DraftRequest;
  summary: Omit<DraftInputSummary, 'provider' | 'model'>;
  fingerprint: string;
  initialSubject: string;
}

function fieldValue(r: RecipientRow, key: AiFactField): string | null {
  const v = (x: string | null) => (x && x.trim() ? x.trim() : null);
  switch (key) {
    case 'first_name':
      return v(r.firstName) ?? v(r.fullName)?.split(/\s+/)[0] ?? null;
    case 'last_name':
      return v(r.lastName);
    case 'title':
      return v(r.title);
    case 'company':
      return v(r.company);
    case 'company_domain':
      return v(r.companyDomain);
    case 'website':
      return v(r.website);
    case 'city':
      return v(r.city);
    case 'country':
      return v(r.country);
    case 'industry':
      return v(r.industry);
  }
}

export async function buildDraftInput(
  tx: Transaction,
  input: { workspaceId: string; campaignId: string; leadId: string; step: SequenceStep },
): Promise<{ ok: true; value: DraftInput } | { ok: false; problem: DraftInputProblem }> {
  const campaign = await getCampaign(tx, input.workspaceId, input.campaignId);
  if (!campaign) return { ok: false, problem: 'campaign_not_found' };
  if (campaign.status !== 'draft') return { ok: false, problem: 'campaign_archived' };
  const ctx = await loadContext(tx, campaign);
  const ai = ctx.settings.ai;
  if (!ai) return { ok: false, problem: 'ai_not_enabled' };
  const [r] = await evaluate(tx, ctx, { leadIds: [input.leadId], only: true });
  if (!r) return { ok: false, problem: 'not_in_campaign' };
  const s = r.steps.find((x) => x.step === input.step);
  if (!s) return { ok: false, problem: 'step_not_planned' };
  if (r.eligibility.status === 'blocked') return { ok: false, problem: 'blocked' };
  const recipient: DraftFact[] = [];
  for (const key of AI_FACT_FIELDS) {
    if (!ai.allowedFields.includes(key)) continue;
    const value = fieldValue(r.row, key);
    if (value) recipient.push({ key, label: fieldLabel(key), value: value.slice(0, 200) });
  }
  const companyKey = r.row.personal ? null : (r.row.companyGroup ?? r.row.companyKey);
  const facts =
    ctx.settings.research && companyKey
      ? (await approvedFactsFor(tx, input.workspaceId, companyKey)).slice(0, 8).map((f) => ({
          id: f.id,
          text: f.text,
          sourceUrl: f.sourceUrl,
          retrievedAt: f.retrievedAt,
        }))
      : [];
  const samples = (await samplesByIds(tx, input.workspaceId, ai.sampleIds)).map((x) => ({
    id: x.id,
    title: x.title,
    body: x.body,
  }));
  const template = stepTemplateFor(ctx.settings, input.step, r.variant ?? 'a');
  const allowedLinks = [...new Set(linksIn(`${ai.brief}\n${template.body}\n${ctx.settings.sequence.signature}`))].slice(
    0,
    10,
  );
  const initialSubject = r.steps.find((x) => x.step === 'initial')?.subject ?? '';
  const request: DraftRequest = {
    step: input.step,
    purpose: ctx.settings.purpose,
    brief: ai.brief,
    senderName: r.sender?.displayName ?? null,
    recipient,
    facts,
    samples,
    threadSubject: input.step === 'initial' ? null : initialSubject || null,
    allowedLinks,
  };
  return {
    ok: true,
    value: {
      ctx,
      recipient: r,
      request,
      fingerprint: s.fingerprint,
      initialSubject,
      summary: {
        step: input.step,
        purpose: ctx.settings.purpose,
        brief: ai.brief.trim().length > 0,
        recipient: recipient.map((f) => ({ key: f.key, label: f.label, value: f.value })),
        facts,
        samples: samples.map((x) => ({ id: x.id, title: x.title })),
      },
    },
  };
}
