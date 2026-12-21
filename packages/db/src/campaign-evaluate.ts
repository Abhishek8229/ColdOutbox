import { createHash } from 'node:crypto';
import {
  QUALITY_TEXT,
  TEMPLATE_ISSUE_TEXT,
  approvalBlocker,
  assignSender,
  blockingFindings,
  checkMessage,
  decideEligibility,
  decisionApplies,
  draftApprovalState,
  draftFingerprintSource,
  modeAccepts,
  normalizeSettings,
  plannedSteps,
  renderDraft,
  stepDelay,
  stepTemplate,
  templateIssues,
  withoutPlaceholders,
  type ApprovalContext,
  type CampaignSettings,
  type DraftApprovalState,
  type EligibilityDecision,
  type QualityFinding,
  type RecipientFacts,
  type SenderFacts,
  type SequenceStep,
  type TemplateIssue,
} from '@coldoutbox/core';
import {
  acknowledgments,
  audienceDigestSource,
  campaignRecipients,
  latestEdits,
  latestMessageDecisions,
  latestPlanDecision,
  senderMailboxes,
  type CampaignMarks,
  type CampaignRow,
  type DecisionRow,
  type EditRow,
  type RecipientRow,
  type SenderMailboxRow,
} from './campaigns.ts';
import type { Transaction } from './client.ts';

/**
 * One evaluation of a campaign: every person's eligibility, the exact draft of
 * every planned step, its fingerprint, quality findings and approval state.
 * Read-only. The same function serves the checks, the recipient list, the
 * approval queue, the review screen, the forecast and every approval request,
 * so what a person sees is what the server checks.
 */

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

export interface TemplateState {
  step: SequenceStep;
  planned: boolean;
  fingerprint: string;
  issues: TemplateIssue[];
  findings: (QualityFinding & { acknowledged: boolean })[];
  openWarnings: number;
  blockers: number;
}

export interface CampaignContext {
  campaign: CampaignRow;
  settings: CampaignSettings;
  steps: SequenceStep[];
  mailboxes: SenderMailboxRow[];
  senderIds: string[];
  senders: (SenderMailboxRow | null)[];
  templates: Map<SequenceStep, TemplateState>;
  ackKeys: Set<string>;
  approval: ApprovalContext;
  planFingerprint: string;
  latestPlan: DecisionRow | null;
}

export interface EvaluatedStep {
  step: SequenceStep;
  delayDays: number;
  fingerprint: string;
  subject: string;
  body: string;
  links: string[];
  missing: string[];
  edited: boolean;
  edit: EditRow | null;
  findings: (QualityFinding & { acknowledged: boolean })[];
  issues: TemplateIssue[];
  state: DraftApprovalState;
  latest: DecisionRow | null;
  changedSeq: number;
}

export interface EvaluatedRecipient {
  row: RecipientRow;
  senderIndex: number;
  sender: SenderMailboxRow | null;
  eligibility: EligibilityDecision;
  steps: EvaluatedStep[];
}

const ackKey = (step: SequenceStep, leadId: string | null, fp: string, code: string) =>
  `${step}|${leadId ?? ''}|${fp}|${code}`;

export function templateFingerprint(settings: CampaignSettings, step: SequenceStep): string {
  const t = stepTemplate(settings, step);
  const subject = step === 'initial' || t.subject.trim() ? t.subject : `Re: ${settings.sequence.initial.subject}`;
  return sha256(
    JSON.stringify(['tpl-v1', step, stepDelay(settings, step), subject, t.body, settings.sequence.signature]),
  );
}

/** Everything about the campaign that a plan approval covers, as one fingerprint. */
export function planFingerprintOf(campaign: CampaignRow, settings: CampaignSettings, audienceDigest: string): string {
  return sha256(JSON.stringify(['plan-v1', campaign.approvalMode, campaign.status, settings, audienceDigest]));
}

export async function loadContext(tx: Transaction, campaign: CampaignRow): Promise<CampaignContext> {
  const settings = normalizeSettings(campaign.settings);
  const steps = plannedSteps(settings);
  // One connection per transaction: the queries run one after another.
  const mailboxes = await senderMailboxes(tx, campaign.workspaceId);
  const acks = await acknowledgments(tx, campaign.workspaceId, campaign.id);
  const latestPlan = await latestPlanDecision(tx, campaign.workspaceId, campaign.id);
  const digest = await audienceDigestSource(tx, campaign.workspaceId, campaign.id);
  const ackKeys = new Set(acks.map((a) => ackKey(a.step, a.leadId, a.fingerprint, a.code)));
  const byId = new Map(mailboxes.map((m) => [m.id, m]));
  const senderIds = settings.senders.mailboxIds;
  const senders = senderIds.map((id) => byId.get(id) ?? null);
  const templates = new Map<SequenceStep, TemplateState>();
  for (const step of ['initial', 'follow_up_1', 'follow_up_2'] as const) {
    const t = stepTemplate(settings, step);
    const fp = templateFingerprint(settings, step);
    const ownSubject = step === 'initial' || t.subject.trim() !== '';
    const issues = templateIssues({ subject: t.subject, body: t.body, signature: settings.sequence.signature });
    const raw = checkMessage(
      ownSubject ? withoutPlaceholders(t.subject) : '',
      withoutPlaceholders(`${t.body}\n\n${settings.sequence.signature}`.trim()),
    );
    const findings = raw.map((f) => ({
      ...f,
      acknowledged: !f.blocking && ackKeys.has(ackKey(step, null, fp, f.code)),
    }));
    templates.set(step, {
      step,
      planned: steps.includes(step),
      fingerprint: fp,
      issues,
      findings,
      openWarnings: findings.filter((f) => !f.blocking && !f.acknowledged).length,
      blockers: findings.filter((f) => f.blocking).length,
    });
  }
  const marks: CampaignMarks = campaign.marks;
  const planFingerprint = planFingerprintOf(campaign, settings, digest);
  const planApproved =
    campaign.approvalMode === 'campaign' &&
    latestPlan !== null &&
    latestPlan.decision === 'approved' &&
    latestPlan.mode === 'campaign' &&
    latestPlan.fingerprint === planFingerprint &&
    latestPlan.seq >= (marks.plan ?? 0) &&
    latestPlan.seq >= (marks.reset ?? 0);
  return {
    campaign,
    settings,
    steps,
    mailboxes,
    senderIds,
    senders,
    templates,
    ackKeys,
    approval: { mode: campaign.approvalMode, resetSeq: marks.reset ?? 0, planApproved },
    planFingerprint,
    latestPlan,
  };
}

const facts = (r: RecipientRow): RecipientFacts => ({
  email: r.email,
  firstName: r.firstName,
  lastName: r.lastName,
  fullName: r.fullName,
  title: r.title,
  company: r.company,
  companyDomain: r.companyDomain,
  website: r.website,
  city: r.city,
  region: r.region,
  country: r.country,
  location: r.location,
  industry: r.industry,
  category: r.category,
  custom: r.customFields,
});

const senderFacts = (m: SenderMailboxRow | null): SenderFacts | null =>
  m ? { email: m.email, name: m.displayName } : null;

/** People in the same audience with the same LinkedIn profile, or the same name at the same company. */
function duplicateSet(rows: RecipientRow[]): Set<string> {
  const groups = new Map<string, string[]>();
  for (const r of rows) {
    const keys: string[] = [];
    if (r.linkedinKey) keys.push(`li:${r.linkedinKey}`);
    const name = (r.fullName ?? [r.firstName, r.lastName].filter(Boolean).join(' ')).trim().toLowerCase();
    if (name && r.companyKey) keys.push(`nc:${name}|${r.companyKey}`);
    for (const k of keys) groups.set(k, [...(groups.get(k) ?? []), r.leadId]);
  }
  const out = new Set<string>();
  for (const ids of groups.values()) if (ids.length > 1) ids.forEach((id) => out.add(id));
  return out;
}

export interface EvaluateOptions {
  leadIds?: string[];
  /**
   * S06 dispatch: read only the given people. The audience-wide duplicate
   * check ran at launch and is not repeated, so evaluating one person just
   * before sending stays a handful of indexed lookups.
   */
  only?: boolean;
}

/** Evaluate every person (or the given ones) in the campaign. */
export async function evaluate(
  tx: Transaction,
  ctx: CampaignContext,
  options: EvaluateOptions = {},
): Promise<EvaluatedRecipient[]> {
  const c = ctx.campaign;
  const all =
    options.only && options.leadIds
      ? await campaignRecipients(tx, c.workspaceId, c.id, { leadIds: options.leadIds })
      : await campaignRecipients(tx, c.workspaceId, c.id);
  const duplicates = options.only ? new Set<string>() : duplicateSet(all);
  const rows = options.leadIds ? all.filter((r) => options.leadIds?.includes(r.leadId)) : all;
  const scope = options.leadIds && options.leadIds.length < 200 ? options.leadIds : undefined;
  const edits = await latestEdits(tx, c.workspaceId, c.id, scope);
  const decisions = await latestMessageDecisions(tx, c.workspaceId, c.id, scope);
  const editMap = new Map(edits.map((e) => [`${e.leadId}|${e.step}`, e]));
  const decisionMap = new Map(decisions.map((d) => [`${d.leadId ?? ''}|${d.step ?? ''}`, d]));
  const marks = c.marks;
  return rows.map((r) => {
    const senderIndex = assignSender(c.id, r.leadId, ctx.senderIds);
    const sender = senderIndex >= 0 ? (ctx.senders[senderIndex] ?? null) : null;
    const eligibility = decideEligibility(
      {
        archived: r.archived,
        suppressed: r.suppressed,
        priorState: r.priorState,
        domainProblem: r.domainProblem,
        domainChecked: r.domainChecked,
        disposable: r.disposable,
        shared: r.shared,
        personal: r.personal,
        recipientHold: r.recipientHold,
        companyHold: r.companyHold,
        existingConversation: r.existingConversation,
        otherCampaign: r.otherCampaign,
        possibleDuplicate: duplicates.has(r.leadId),
        previousFailure: r.previousFailure,
        permission: r.permission,
      },
      senderIndex < 0
        ? null
        : {
            connected: sender !== null && sender.status === 'connected',
            held: sender?.held ?? false,
            domainHeld: sender?.domainHeld ?? false,
          },
    );
    const steps = ctx.steps.map((step): EvaluatedStep => {
      const rawEdit = editMap.get(`${r.leadId}|${step}`) ?? null;
      const edit = rawEdit && !rawEdit.reverted ? rawEdit : null;
      const draft = renderDraft(ctx.settings, step, facts(r), senderFacts(sender), edit);
      const template = ctx.templates.get(step);
      const delayDays = stepDelay(ctx.settings, step);
      const fp = sha256(
        draftFingerprintSource({
          step,
          delayDays,
          senderEmail: sender?.email ?? '',
          recipientEmail: r.email,
          subject: draft.subject,
          body: draft.body,
        }),
      );
      let findings: EvaluatedStep['findings'];
      let issues: TemplateIssue[];
      if (edit) {
        issues = templateIssues({ subject: edit.subject, body: edit.body, signature: '' });
        findings = checkMessage(draft.subject, draft.body).map((f) => ({
          ...f,
          acknowledged: !f.blocking && ctx.ackKeys.has(ackKey(step, r.leadId, fp, f.code)),
        }));
      } else {
        issues = template?.issues ?? [];
        const extra = blockingFindings(draft.subject, draft.body).filter(
          (b) => !(template?.findings ?? []).some((f) => f.code === b.code),
        );
        findings = [...(template?.findings ?? []), ...extra.map((f) => ({ ...f, acknowledged: false }))];
      }
      const blocked = findings.some((f) => f.blocking);
      const openWarnings = findings.filter((f) => !f.blocking && !f.acknowledged).length;
      const changedSeq = Math.max(marks[step] ?? 0, r.addedSeq, rawEdit?.seq ?? 0, marks.reset ?? 0);
      const latest = decisionMap.get(`${r.leadId}|${step}`) ?? null;
      const complete = draft.missing.length === 0 && issues.length === 0;
      const state = draftApprovalState(
        { step, fingerprint: fp, changedSeq, edited: edit !== null, complete, blocked, openWarnings },
        latest
          ? { decision: latest.decision, fingerprint: latest.fingerprint, seq: latest.seq, mode: latest.mode }
          : null,
        ctx.approval,
      );
      return {
        step,
        delayDays,
        fingerprint: fp,
        subject: draft.subject,
        body: draft.body,
        links: draft.links,
        missing: [...draft.missing, ...(issues.length > 0 ? ['placeholder'] : [])],
        edited: edit !== null,
        edit: rawEdit,
        findings,
        issues,
        state,
        latest,
        changedSeq,
      };
    });
    return { row: r, senderIndex, sender, eligibility, steps };
  });
}

/** Does this decision still count for this step? (For history labels.) */
export function isCurrent(d: DecisionRow, s: EvaluatedStep, ctx: CampaignContext): boolean {
  return decisionApplies(
    { decision: d.decision, fingerprint: d.fingerprint, seq: d.seq, mode: d.mode },
    {
      step: s.step,
      fingerprint: s.fingerprint,
      changedSeq: s.changedSeq,
      edited: s.edited,
      complete: true,
      blocked: false,
      openWarnings: 0,
    },
    ctx.approval,
  );
}

export const fullyApproved = (r: EvaluatedRecipient): boolean => r.steps.every((s) => s.state === 'approved');

/** Can a person approve this step for this recipient right now, and if not, why not? */
export function approvalCheck(
  ctx: CampaignContext,
  r: EvaluatedRecipient,
  step: SequenceStep,
  action: 'single' | 'batch',
  approvedInThisRequest: Set<string> = new Set(),
): string | null {
  const s = r.steps.find((x) => x.step === step);
  if (!s) return 'This step is not part of the campaign’s plan.';
  if (ctx.campaign.status !== 'draft') return 'The campaign is archived. Restore it first.';
  if (!modeAccepts(ctx.campaign.approvalMode, action, s.edited)) {
    return ctx.campaign.approvalMode === 'individual'
      ? 'This campaign uses individual approval: approve each draft on its own.'
      : ctx.campaign.approvalMode === 'campaign'
        ? 'This campaign uses campaign approval: approve the plan. Only hand-edited drafts are approved one by one.'
        : 'This approval mode does not accept that action.';
  }
  if (r.eligibility.status === 'blocked')
    return 'This person is blocked. Approval cannot override a do-not-contact entry or another block.';
  const blocker = approvalBlocker(s.state);
  if (blocker) return blocker;
  if (s.state === 'approved') return 'This exact version is already approved.';
  // Steps are reviewed in order: Follow-up 1 after the initial email, Follow-up 2 after Follow-up 1.
  const index = ctx.steps.indexOf(step);
  const previous = index > 0 ? r.steps[index - 1] : undefined;
  if (previous && previous.state !== 'approved' && !approvedInThisRequest.has(`${r.row.leadId}|${previous.step}`))
    return step === 'follow_up_2'
      ? 'Approve Follow-up 1 for this person first. Follow-up 2 never comes before Follow-up 1.'
      : 'Approve the initial email for this person first.';
  return null;
}

export const issueText = (i: TemplateIssue) => ({ ...i, message: TEMPLATE_ISSUE_TEXT[i.code] });
export const findingText = (f: QualityFinding & { acknowledged: boolean }) => ({
  ...f,
  label: QUALITY_TEXT[f.code].label,
  explanation: QUALITY_TEXT[f.code].explanation,
});
