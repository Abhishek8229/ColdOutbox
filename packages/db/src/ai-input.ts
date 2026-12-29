import { createHash } from 'node:crypto';
import {
  buildDraftPrompt,
  buildLabelPrompt,
  cleanSelection,
  linksIn,
  maskWebsiteLink,
  scrubEarlierText,
  shareValues,
  stepTemplateFor,
  structureStep,
  type DraftFact,
  type DraftInputSummary,
  type DraftRequest,
  type SequenceStep,
} from '@coldoutbox/core';
import { approvedFactsFor, samplesByIds, type LabelTarget } from './ai.ts';
import { evaluate, loadContext, type CampaignContext, type EvaluatedRecipient } from './campaign-evaluate.ts';
import { getCampaign, recipientFactsOf } from './campaigns.ts';
import type { Transaction } from './client.ts';

/**
 * The exact input of one AI draft (1.43): built the same way for the preview
 * a person sees before asking and for the request the worker sends, so what
 * is shown is what leaves the app. Only the campaign's allowed lead fields,
 * the person's own brief and purpose, approved research facts of this
 * person's company (when research is on) and the selected samples.
 *
 * A queued request keeps a digest of the provider input the person reviewed;
 * the worker submits only when the input it builds still has that digest.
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
  /** Of the exact prompt the provider would receive. */
  inputDigest: string;
  /** What a preview shows and a request sends back: this draft version with this provider input. */
  previewFingerprint: string;
}

/** One SHA-256 over values that together identify something a person reviewed. */
export const inputDigestOf = (...parts: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/**
 * The reply a label suggestion would send. Taken from the stored message (subject and sealed body), so no
 * key is needed to bind a request to it; the worker refuses to send a reply whose body it cannot open.
 */
export const labelInputDigest = (target: LabelTarget): string =>
  inputDigestOf(buildLabelPrompt({ subject: target.subject, text: '' }), target.bodySealed?.toString('base64') ?? null);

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
  return draftInputFor(tx, ctx, r, input);
}

/** The same input for a person already evaluated in this context (a batch of many). */
export async function draftInputFor(
  tx: Transaction,
  ctx: CampaignContext,
  r: EvaluatedRecipient,
  input: { workspaceId: string; step: SequenceStep },
): Promise<{ ok: true; value: DraftInput } | { ok: false; problem: DraftInputProblem }> {
  const ai = ctx.settings.ai;
  if (!ai) return { ok: false, problem: 'ai_not_enabled' };
  const s = r.steps.find((x) => x.step === input.step);
  if (!s) return { ok: false, problem: 'step_not_planned' };
  if (r.eligibility.status === 'blocked') return { ok: false, problem: 'blocked' };
  // The same checks and formatting as an External AI export: only selected fields, contact details
  // and secrets removed from every value, blocked names never shared (see core share.ts).
  const recipient: DraftFact[] = shareValues(
    recipientFactsOf(r.row),
    cleanSelection({ fields: ai.allowedFields, extraFields: ai.extraFields ?? [] }),
  ).map((v) => ({ key: v.key, label: v.label, value: v.value, ...(v.extra ? { extra: true } : {}) }));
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
  const writing = ctx.settings.writing;
  // With a writing method the structure guides the shape; the shared template is not used.
  const template = writing
    ? (structureStep(writing.structure, input.step) ?? { subject: '', body: '' })
    : stepTemplateFor(ctx.settings, input.step, r.variant ?? 'a');
  const brief = [writing?.background.trim() ?? '', ai.brief.trim()].filter(Boolean).join('\n\n').slice(0, 3_000);
  const allowedLinks = [...new Set(linksIn(`${brief}\n${template.body}\n${ctx.settings.sequence.signature}`))].slice(
    0,
    10,
  );
  const initialSubject = r.steps.find((x) => x.step === 'initial')?.subject ?? '';
  const index = r.steps.findIndex((x) => x.step === input.step);
  const before = index > 0 ? r.steps[index - 1] : undefined;
  // The sender's own website link never leaves for the writer: it sees {{portfolio_link}} instead.
  const link = before?.attribution.url ?? null;
  // The earlier email is free text about this person: details outside the allowed fields are removed.
  const shared = shareValues(
    recipientFactsOf(r.row),
    cleanSelection({ fields: ai.allowedFields, extraFields: ai.extraFields ?? [] }),
  );
  const scrub = (text: string) => scrubEarlierText(text, recipientFactsOf(r.row), shared).value;
  const previous =
    writing && before?.edit && !before.edit.reverted
      ? { subject: scrub(before.subject), body: scrub(maskWebsiteLink(before.body, link)) }
      : null;
  const request: DraftRequest = {
    step: input.step,
    purpose: ctx.settings.purpose,
    brief,
    senderName: r.sender?.displayName ?? null,
    recipient,
    facts,
    samples,
    threadSubject: input.step === 'initial' ? null : scrub(initialSubject) || null,
    allowedLinks,
    ...(writing
      ? {
          structure: template.body.trim() ? template : null,
          instructions: writing.instructions,
          previous,
          ...(ctx.settings.attribution?.enabled ? { websiteLink: true } : {}),
        }
      : {}),
  };
  const inputDigest = inputDigestOf(buildDraftPrompt(request));
  return {
    ok: true,
    value: {
      inputDigest,
      previewFingerprint: inputDigestOf(s.fingerprint, inputDigest),
      ctx,
      recipient: r,
      request,
      fingerprint: s.fingerprint,
      initialSubject,
      summary: {
        step: input.step,
        purpose: ctx.settings.purpose,
        brief: brief.length > 0,
        recipient: recipient.map((f) => ({ key: f.key, label: f.label, value: f.value })),
        facts,
        samples: samples.map((x) => ({ id: x.id, title: x.title })),
        ...(previous ? { earlierEmail: previous } : {}),
      },
    },
  };
}
