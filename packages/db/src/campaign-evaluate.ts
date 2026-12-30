import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  QUALITY_TEXT,
  TEMPLATE_ISSUE_TEXT,
  approvalBlocker,
  assignVariant,
  blockingFindings,
  changedDetails,
  checkMessage,
  readRecipientBasis,
  recipientDetails,
  decideEligibility,
  decisionApplies,
  draftApprovalState,
  draftFingerprintSource,
  modeAccepts,
  normalizeSettings,
  plannedSteps,
  renderDraft,
  stepDelay,
  stepTemplateFor,
  templateIssues,
  variantDiffers,
  countWebsitePlaceholders,
  websiteLinkProblems,
  withoutPlaceholders,
  type ApprovalContext,
  type CampaignSettings,
  type DraftApprovalState,
  type EligibilityDecision,
  type QualityFinding,
  type RecipientBasis,
  type RecipientFacts,
  type SenderFacts,
  PLANNING_SENDER,
  type ShareFacts,
  type SequenceStep,
  type TemplateIssue,
  type Variant,
  type WebsiteLinkProblem,
} from '@coldoutbox/core';
import {
  acknowledgments,
  audienceDigestSource,
  campaignRecipients,
  latestEdits,
  latestMessageDecisions,
  latestPlanDecision,
  planDraftFingerprints,
  recipientFactsOf,
  senderAssignment,
  senderMailboxes,
  variantAssignments,
  type CampaignMarks,
  type CampaignRow,
  type DecisionRow,
  type EditRow,
  type RecipientRow,
  type SenderMailboxRow,
} from './campaigns.ts';
import type { Transaction } from './client.ts';
import { textArray } from './leads.ts';
import { mailboxWebsiteLinks } from './website.ts';

/**
 * One evaluation of a campaign: every person's eligibility, the exact draft of
 * every planned step, its fingerprint, quality findings and approval state.
 * Read-only. The same function serves the checks, the recipient list, the
 * approval queue, the review screen, the forecast and every approval request,
 * so what a person sees is what the server checks.
 */

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** One digest per meaningful recipient detail. Stored to notice changes; never sent or returned. */
export const recipientDigests = (leadId: string, facts: ShareFacts): Record<string, string> =>
  Object.fromEntries(
    recipientDetails(facts).map((d) => [d.key, sha256(`${leadId}\n${d.key}\n${d.value}`).slice(0, 32)]),
  );

/**
 * How an externally written draft's recipient differs from what it was written from, or null. One per
 * person: their current details are digested once, and only when such a draft exists.
 */
function recipientReviewer(r: RecipientRow) {
  let current: { facts: ShareFacts; digests: Record<string, string>; version: string } | null = null;
  return (basis: RecipientBasis | null) => {
    if (!basis) return null;
    if (!current) {
      const facts = recipientFactsOf(r);
      const digests = recipientDigests(r.leadId, facts);
      current = { facts, digests, version: sha256(JSON.stringify(digests)) };
    }
    const { version } = current;
    if (!basis.fields) return { code: 'recipient_unverified' as const, sample: null, version };
    const changed = changedDetails(basis.fields, current.digests, recipientDetails(current.facts));
    return changed.length === 0
      ? null
      : { code: 'recipient_changed' as const, sample: changed.join(', ').slice(0, 200), version };
  };
}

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
  /** S07: variant B's templates, for steps where B has its own text. */
  variantTemplates: Map<SequenceStep, TemplateState>;
  /** S07: the variants already written down (at launch) for the current experiment. */
  assignments: Map<string, Variant>;
  ackKeys: Set<string>;
  approval: ApprovalContext;
  planFingerprint: string;
  latestPlan: DecisionRow | null;
  /**
   * Mailbox-specific website attribution: whether this campaign uses it, each turned-on mailbox's own
   * link (by mailbox, never by position) and the websites those links point to.
   */
  attribution: { on: boolean; links: Map<string, string>; hosts: Set<string> };
  /** Prepared before any mailbox is connected: drafts can be approved and simulated, never sent. */
  planning: boolean;
}

/**
 * Planning applies only to a campaign that was never launched, chooses no sender and belongs to a workspace
 * without a connected mailbox. Sending needs a real mailbox, and choosing one changes every draft's
 * fingerprint, so approvals made while planning are reviewed again.
 */
export const isPlanning = (
  campaign: Pick<CampaignRow, 'launchedAt'>,
  settings: CampaignSettings,
  mailboxes: Pick<SenderMailboxRow, 'status'>[],
): boolean =>
  campaign.launchedAt === null &&
  settings.senders.mailboxIds.length === 0 &&
  !mailboxes.some((m) => m.status === 'connected');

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
  /** Campaign approval: the plan is approved but this message is not the version it covered. */
  changedSincePlan: boolean;
  latest: DecisionRow | null;
  changedSeq: number;
  /**
   * Website attribution of this exact message: the sending mailbox's own link when the campaign uses
   * mailbox links (null otherwise or when the mailbox has none), whether the message contains it, and
   * link problems (repeated, another mailbox's). The link is part of the body, so the fingerprint
   * and every approval cover it.
   */
  attribution: { url: string | null; used: boolean; problems: WebsiteLinkProblem[] };
}

export interface EvaluatedRecipient {
  row: RecipientRow;
  /** S07: the person's A/B variant, or null when the campaign runs no test. */
  variant: Variant | null;
  senderIndex: number;
  sender: SenderMailboxRow | null;
  eligibility: EligibilityDecision;
  steps: EvaluatedStep[];
}

const ackKey = (step: SequenceStep, leadId: string | null, fp: string, code: string) =>
  `${step}|${leadId ?? ''}|${fp}|${code}`;

export function templateFingerprint(settings: CampaignSettings, step: SequenceStep, variant: Variant = 'a'): string {
  const t = stepTemplateFor(settings, step, variant);
  const initial = stepTemplateFor(settings, 'initial', variant).subject;
  const subject = step === 'initial' || t.subject.trim() ? t.subject : `Re: ${initial}`;
  // Variant A keeps the S05 fingerprint, so acknowledgments made before S07 still apply.
  const tag = variant === 'b' ? 'tpl-v1-b' : 'tpl-v1';
  return sha256(JSON.stringify([tag, step, stepDelay(settings, step), subject, t.body, settings.sequence.signature]));
}

function templateState(
  settings: CampaignSettings,
  step: SequenceStep,
  variant: Variant,
  planned: boolean,
  ackKeys: Set<string>,
): TemplateState {
  const t = stepTemplateFor(settings, step, variant);
  const fp = templateFingerprint(settings, step, variant);
  const ownSubject = step === 'initial' || t.subject.trim() !== '';
  const issues = templateIssues({ subject: t.subject, body: t.body, signature: settings.sequence.signature });
  const raw = checkMessage(
    ownSubject ? withoutPlaceholders(t.subject) : '',
    withoutPlaceholders(`${t.body}\n\n${settings.sequence.signature}`.trim()),
    { first: step === 'initial' },
  );
  const findings = raw.map((f) => ({
    ...f,
    acknowledged: !f.blocking && ackKeys.has(ackKey(step, null, fp, f.code)),
  }));
  return {
    step,
    planned,
    fingerprint: fp,
    issues,
    findings,
    openWarnings: findings.filter((f) => !f.blocking && !f.acknowledged).length,
    blockers: findings.filter((f) => f.blocking).length,
  };
}

/** The template state a person's draft follows: B's own text when they are in B and B differs, else A's. */
export function templateFor(
  ctx: CampaignContext,
  step: SequenceStep,
  variant: Variant | null,
): TemplateState | undefined {
  return variant === 'b' && variantDiffers(ctx.settings, step)
    ? ctx.variantTemplates.get(step)
    : ctx.templates.get(step);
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
  const websiteLinks = await mailboxWebsiteLinks(tx, campaign.workspaceId);
  const digest = await audienceDigestSource(tx, campaign.workspaceId, campaign.id);
  const ackKeys = new Set(acks.map((a) => ackKey(a.step, a.leadId, a.fingerprint, a.code)));
  const byId = new Map(mailboxes.map((m) => [m.id, m]));
  const senderIds = settings.senders.mailboxIds;
  const senders = senderIds.map((id) => byId.get(id) ?? null);
  const templates = new Map<SequenceStep, TemplateState>();
  const variantTemplates = new Map<SequenceStep, TemplateState>();
  for (const step of ['initial', 'follow_up_1', 'follow_up_2'] as const) {
    templates.set(step, templateState(settings, step, 'a', steps.includes(step), ackKeys));
    if (variantDiffers(settings, step))
      variantTemplates.set(step, templateState(settings, step, 'b', steps.includes(step), ackKeys));
  }
  const assignments = settings.experiment
    ? await variantAssignments(tx, campaign.workspaceId, campaign.id, settings.experiment.id)
    : new Map<string, Variant>();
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
    variantTemplates,
    assignments,
    ackKeys,
    approval: { mode: campaign.approvalMode, resetSeq: marks.reset ?? 0, planApproved },
    planFingerprint,
    latestPlan,
    attribution: { on: settings.attribution?.enabled === true, ...websiteLinks },
    planning: isPlanning(campaign, settings, mailboxes),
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

/** The sender's facts; its website link only when the campaign uses mailbox links, and only its own. */
const senderFacts = (m: SenderMailboxRow | null, ctx: CampaignContext): SenderFacts | null =>
  m
    ? {
        email: m.email,
        name: m.displayName,
        websiteLink: ctx.attribution.on ? (ctx.attribution.links.get(m.id) ?? null) : null,
      }
    : null;

type DuplicateFacts = Pick<
  RecipientRow,
  'leadId' | 'linkedinKey' | 'companyKey' | 'fullName' | 'firstName' | 'lastName'
>;

/** People in the same audience with the same LinkedIn profile, or the same name at the same company. */
function duplicateSet(rows: DuplicateFacts[]): Set<string> {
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
  /**
   * With `only`, still check the given people against the rest of the audience, reading just the people who
   * share a profile or company with them: one draft's page, edit and approval.
   */
  duplicates?: boolean;
}

/** The given people, plus everyone else in the audience who could be a duplicate of one of them. */
async function duplicateCandidates(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
  rows: RecipientRow[],
): Promise<DuplicateFacts[]> {
  const profiles = rows.flatMap((r) => (r.linkedinKey ? [r.linkedinKey] : []));
  const companies = rows.flatMap((r) => (r.companyKey ? [r.companyKey] : []));
  if (profiles.length === 0 && companies.length === 0) return rows;
  const others = await tx.execute<{
    lead_id: string;
    linkedin_key: string | null;
    company_key: string | null;
    full_name: string | null;
    first_name: string | null;
    last_name: string | null;
  }>(sql`
    select l.id as lead_id, l.linkedin_key, l.company_key, l.full_name, l.first_name, l.last_name
      from coldoutbox.campaign_enrollments e
      join coldoutbox.leads l on l.workspace_id = e.workspace_id and l.id = e.lead_id
     where e.workspace_id = ${workspaceId} and e.campaign_id = ${campaignId} and e.removed_at is null
       and not (l.id = any(${sql.param(rows.map((r) => r.leadId))}::uuid[]))
       and (l.linkedin_key = any(${textArray(profiles)}) or l.company_key = any(${textArray(companies)}))`);
  return [
    ...rows,
    ...others.rows.map((o) => ({
      leadId: o.lead_id,
      linkedinKey: o.linkedin_key,
      companyKey: o.company_key,
      fullName: o.full_name,
      firstName: o.first_name,
      lastName: o.last_name,
    })),
  ];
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
  const duplicates = !options.only
    ? duplicateSet(all)
    : options.duplicates
      ? duplicateSet(await duplicateCandidates(tx, c.workspaceId, c.id, all))
      : new Set<string>();
  const rows = options.leadIds ? all.filter((r) => options.leadIds?.includes(r.leadId)) : all;
  const scope = options.leadIds && options.leadIds.length < 200 ? options.leadIds : undefined;
  const edits = await latestEdits(tx, c.workspaceId, c.id, scope);
  const decisions = await latestMessageDecisions(tx, c.workspaceId, c.id, scope);
  // Which exact versions an approved plan covered. Plans approved before versions were recorded keep counting
  // only for campaigns already launched, whose queued messages are held by their own fingerprints.
  const planned =
    ctx.approval.planApproved && ctx.latestPlan
      ? await planDraftFingerprints(tx, c.workspaceId, ctx.latestPlan.id, scope)
      : null;
  const coveredByPlan = (leadId: string, step: SequenceStep, fingerprint: string): boolean =>
    planned ? planned.get(`${leadId}|${step}`) === fingerprint : c.launchedAt !== null;
  const editMap = new Map(edits.map((e) => [`${e.leadId}|${e.step}`, e]));
  const decisionMap = new Map(decisions.map((d) => [`${d.leadId ?? ''}|${d.step ?? ''}`, d]));
  const marks = c.marks;
  // Who sends to whom: people with a campaign message keep its mailbox; the rest get the stable equal
  // assignment over the whole audience, so one person evaluated alone gets the same mailbox as in the checks.
  const assigned = await senderAssignment(tx, c.workspaceId, c.id, ctx.senderIds, {
    ...(options.only ? { wanted: rows.map((r) => r.leadId) } : { audience: all.map((r) => r.leadId) }),
  });
  return rows.map((r) => {
    const senderIndex = assigned.get(r.leadId) ?? -1;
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
        freshness: r.freshness,
      },
      ctx.planning
        ? // Whether a mailbox can send is decided at launch and again before every send.
          { connected: true, held: false, domainHeld: false }
        : senderIndex < 0
          ? null
          : {
              connected: sender !== null && sender.status === 'connected',
              held: sender?.held ?? false,
              domainHeld: sender?.domainHeld ?? false,
            },
    );
    const experiment = ctx.settings.experiment;
    const variant: Variant | null = experiment
      ? (ctx.assignments.get(r.leadId) ?? assignVariant(experiment.id, r.leadId))
      : null;
    // With a writing method, each person's own draft only; a follow-up without a subject replies under theirs.
    const personal = ctx.settings.writing !== undefined;
    let threadSubject = '';
    const reviewOf = recipientReviewer(r);
    const steps = ctx.steps.map((step): EvaluatedStep => {
      const rawEdit = editMap.get(`${r.leadId}|${step}`) ?? null;
      const edit = rawEdit && !rawEdit.reverted ? rawEdit : null;
      const from = ctx.planning ? PLANNING_SENDER : senderFacts(sender, ctx);
      const draft = renderDraft(ctx.settings, step, facts(r), from, edit, variant ?? 'a', { threadSubject });
      if (step === 'initial') threadSubject = draft.subject;
      const template = templateFor(ctx, step, variant);
      const delayDays = stepDelay(ctx.settings, step);
      // The link belongs to the mailbox that sends this message (its stable assignment), never the one
      // on screen or the first one found. Another mailbox's link in the text is a problem, never swapped.
      const ownLink = sender ? (ctx.attribution.links.get(sender.id) ?? null) : null;
      const url = ctx.attribution.on ? ownLink : null;
      const linkProblems = websiteLinkProblems(draft.body, ownLink, ctx.attribution.hosts);
      // With attribution on, the first email carries the mailbox's link; a draft without it waits.
      if (step === 'initial' && url !== null && linkProblems.length === 0 && !draft.body.includes(url))
        if (countWebsitePlaceholders(draft.body) === 0) linkProblems.push('website_link_missing');
      const attribution = {
        url,
        used: url !== null && draft.body.includes(url),
        problems: linkProblems,
      };
      const review = edit ? reviewOf(readRecipientBasis(edit.recipientBasis)) : null;
      const fp = sha256(
        draftFingerprintSource({
          step,
          delayDays,
          senderEmail: sender?.email ?? '',
          recipientEmail: r.email,
          subject: draft.subject,
          body: draft.body,
          recipientChange: review?.version,
        }),
      );
      let findings: EvaluatedStep['findings'];
      let issues: TemplateIssue[];
      if (edit) {
        // A personalised draft gets the campaign signature at render time, so its placeholders and notes are checked too.
        issues = templateIssues({
          subject: edit.subject,
          body: edit.body,
          signature: personal ? ctx.settings.sequence.signature : '',
        });
        const found = checkMessage(draft.subject, draft.body, { first: step === 'initial' });
        if (review) found.unshift({ code: review.code, blocking: false, field: 'body', sample: review.sample });
        findings = found.map((f) => ({
          ...f,
          acknowledged: !f.blocking && ctx.ackKeys.has(ackKey(step, r.leadId, fp, f.code)),
        }));
      } else if (personal) {
        // No draft yet: nothing to check, and the step stays incomplete ("Personalised draft" missing).
        issues = [];
        findings = [];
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
      const complete = draft.missing.length === 0 && issues.length === 0 && linkProblems.length === 0;
      const outsidePlan = ctx.approval.planApproved && !coveredByPlan(r.leadId, step, fp);
      const state = draftApprovalState(
        { step, fingerprint: fp, changedSeq, edited: edit !== null, complete, blocked, openWarnings, outsidePlan },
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
        missing: [...draft.missing, ...(issues.length > 0 ? ['placeholder'] : []), ...linkProblems],
        edited: edit !== null,
        edit: rawEdit,
        findings,
        issues,
        state,
        changedSincePlan: outsidePlan && edit === null,
        latest,
        changedSeq,
        attribution,
      };
    });
    return { row: r, variant, senderIndex, sender, eligibility, steps };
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
  if (!modeAccepts(ctx.campaign.approvalMode, action, s.edited || s.changedSincePlan)) {
    return ctx.campaign.approvalMode === 'individual'
      ? 'This campaign uses individual approval: approve each draft on its own.'
      : ctx.campaign.approvalMode === 'campaign'
        ? 'This campaign uses campaign approval: approve the plan. Only hand-edited drafts, and messages that changed since the plan was approved, are approved one by one.'
        : 'This approval mode does not accept that action.';
  }
  if (r.eligibility.status === 'blocked')
    return 'This person is blocked. Approval cannot override a do-not-contact entry or another block.';
  const blocker = approvalBlocker(s.state);
  if (blocker) return blocker;
  // A rejection shows as its own state, but the warnings of this version still need their own review.
  if (s.findings.some((f) => !f.blocking && !f.acknowledged)) return approvalBlocker('needs_acknowledgment');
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
