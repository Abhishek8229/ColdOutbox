import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  API_PREFIX,
  acknowledgeRequest,
  acknowledgedResponse,
  approvalQueue,
  approvalsOverview,
  audiencePage,
  audienceReview,
  audienceSearch,
  audienceSource,
  type AudienceSourceInput,
  audienceUpdateRequest,
  audienceUpdateResult,
  batchApprovalRequest,
  batchApprovalResult,
  campaignChecks,
  campaignDetail,
  campaignList,
  createCampaignRequest,
  deleteCampaignRequest,
  decisionRequest,
  draftView,
  editDraftRequest,
  errorBody,
  modeRequest,
  outreachRow,
  planApprovalRequest,
  planView,
  recipientPage,
  recordPermissionRequest,
  recordPermissionResult,
  revisionRequest,
  saveCampaignRequest,
  senderDistribution,
  simulateRequest,
  type PlanningCapacity,
  simulationResult,
  type CampaignChecks,
  type CampaignDetail,
  type DecisionView,
  type DraftView,
  type PlanView,
  type SimulationResult,
} from '@coldoutbox/contracts';
import {
  ADDABLE_CATEGORIES,
  type GlobalForecastLimits,
  AI_DEFAULT_FIELDS,
  DEFAULT_PACING,
  APPROVAL_MODE_TEXT,
  defaultWriting,
  draftProblems,
  fill,
  structureStep,
  BLOCK_REASONS,
  DEFAULT_INCLUDED,
  OUTREACH_CATEGORIES,
  type OutreachCategory,
  ELIGIBILITY_TEXT,
  HOLD_REASONS_FOR_RECIPIENT,
  LIMITING_TEXT,
  MAX_AUDIENCE,
  MISSING_LABEL,
  PERMISSION_BASIS_TEXT,
  PERMISSION_REVIEW_DAYS,
  PLACEHOLDER_LABELS,
  QUALITY_TEXT,
  RECIPIENT_WARNINGS,
  STEP_LABELS,
  WEEKDAY_LABELS,
  activityReason,
  addDays,
  can,
  changedSections,
  changedSteps,
  cleanLine,
  cleanNote,
  defaultSettings,
  forecastCampaign,
  isPersonalGoogleAddress,
  normalizeSettings,
  plannedSteps,
  settingsProblems,
  stepBlockingReasons,
  stepTemplateFor,
  todayIn,
  todayUtc,
  type CampaignSettings,
  type DraftApprovalState,
  type EligibilityReason,
  type SequenceStep,
  type Variant,
  type ActivityAction,
} from '@coldoutbox/core';
import {
  activeEnrollments,
  globalLimitsForMailboxes,
  workspaceDailyLimit,
  bumpChangeSeq,
  cancelOpenSteps,
  markCampaignDeleted,
  releaseClaims,
  setRunState,
  sentSteps,
  draftVersions,
  listSamples,
  templateFor,
  type EditRow,
  campaignRecipients,
  campaignRecipientIds,
  countEnrolled,
  countSearch,
  decisionHistory,
  enroll,
  existingLeadIds,
  existingListIds,
  getCampaign,
  getImport,
  importLeadIds,
  insertAcknowledgment,
  outreachHistory,
  workspaceLeadIds,
  insertCampaign,
  insertDecisions,
  insertPlanDrafts,
  insertEdit,
  leadSourceBreakdown,
  listCampaigns,
  listMemberIds,
  listRevisions,
  listsWithCounts,
  memberSignInEmails,
  pendingListMembers,
  permissionsFor,
  readOnlyFromHere,
  recordActivity,
  recordPermissions,
  saveRevision,
  searchLeadIds,
  searchLeadsForAudience,
  senderAssignment,
  mailboxWebsiteLinks,
  senderMailboxes,
  setCampaignStatus,
  unenroll,
  withdrawPermission,
  type CampaignMarks,
  type RecipientRow,
  type CampaignRow,
  type DecisionRow,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import {
  approvalCheck,
  isPlanning,
  evaluate,
  findingText,
  fullyApproved,
  isCurrent,
  issueText,
  loadContext,
  type CampaignContext,
  type EvaluatedRecipient,
  type EvaluatedStep,
} from './campaigns/evaluate.ts';
import { isoText } from './lead-routes.ts';
import { writingProgressFor, writingProgressText } from './writing-routes.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * S05 campaign routes: drafts, audiences, exact drafts, approvals, warning
 * acknowledgments, permission evidence, pre-launch checks and the forecast.
 * Every route checks the role on the server and runs in one row security
 * transaction. Changes lock the campaign row, so a change and an approval
 * cannot interleave. Nothing here schedules, reserves or sends anything.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };

const campaignParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, campaignId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'campaignId'],
} as const;
const draftParams = {
  type: 'object',
  properties: {
    workspaceId: { type: 'string', format: 'uuid' },
    campaignId: { type: 'string', format: 'uuid' },
    leadId: { type: 'string', format: 'uuid' },
  },
  required: ['workspaceId', 'campaignId', 'leadId'],
} as const;
const stepParams = {
  type: 'object',
  properties: {
    workspaceId: { type: 'string', format: 'uuid' },
    campaignId: { type: 'string', format: 'uuid' },
    leadId: { type: 'string', format: 'uuid' },
    step: { type: 'string', enum: ['initial', 'follow_up_1', 'follow_up_2'] },
  },
  required: ['workspaceId', 'campaignId', 'leadId', 'step'],
} as const;

type CampaignParams = { workspaceId: string; campaignId: string };
type DraftParams = CampaignParams & { leadId: string };
type StepParams = DraftParams & { step: SequenceStep };

const PAGE_SIZE = 50;
export type OutboundMode = 'off' | 'simulated' | 'live';

/** Why real sending is or is not available on this server (S06: OUTBOUND_SENDING). */
export function sendingExplanation(outbound: OutboundMode): string {
  if (outbound === 'off')
    return 'Sending is turned off on this server (OUTBOUND_SENDING=off, the default). Campaigns can be prepared, reviewed, approved and simulated; nothing is scheduled or sent.';
  if (outbound === 'simulated')
    return 'Sending goes only to the local mailbox simulator (OUTBOUND_SENDING=simulated). No real email leaves this machine.';
  return 'Sending is on (OUTBOUND_SENDING=live). Every message is checked again by the worker immediately before it goes out.';
}

const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  q: z.string().max(200).optional(),
  status: z.enum(['eligible', 'held', 'blocked', 'ready', 'awaiting', 'missing']).optional(),
  reason: z.string().max(40).optional(),
  flag: z.string().max(40).optional(),
  state: z
    .enum(['awaiting', 'needs_acknowledgment', 'approved', 'rejected', 'needs_details', 'not_allowed', 'all'])
    .optional(),
  step: z.enum(['initial', 'follow_up_1', 'follow_up_2']).optional(),
});

const iso = (v: string): string => new Date(v).toISOString();
const campaignNotFound = () =>
  new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
const staleRevision = () =>
  new AppError(
    'stale_revision',
    'Someone changed this campaign after you opened it. Reload to see the latest version; nothing was saved.',
    409,
  );
const staleDraft = () =>
  new AppError(
    'stale_draft',
    'This draft changed after you opened it. Reload and review the current version; nothing was recorded.',
    409,
  );
const archivedError = () =>
  new AppError('campaign_archived', 'This campaign is archived. Restore it to change or approve it.', 409);

const actor = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';

const cleanName = (value: string): string => cleanLine(value).slice(0, 120);

function parseQuery(query: unknown) {
  const parsed = pageQuery.safeParse(query);
  if (!parsed.success) throw new AppError('invalid_request', 'The filter was not understood.', 422);
  return parsed.data;
}

async function loadCampaign(
  tx: Transaction,
  access: WorkspaceAccess,
  campaignId: string,
  lock = false,
): Promise<CampaignRow> {
  const campaign = await getCampaign(tx, access.workspaceId, campaignId, { lock });
  if (!campaign) throw campaignNotFound();
  return campaign;
}

function requireDraftCampaign(c: CampaignRow, expectedRevision?: number): void {
  if (c.status !== 'draft') throw archivedError();
  if (expectedRevision !== undefined && expectedRevision !== c.revision) throw staleRevision();
}

const campaignActivity = (
  tx: Transaction,
  request: FastifyRequest,
  access: WorkspaceAccess,
  campaign: { id: string; name: string },
  action: ActivityAction,
  reason: string,
) =>
  recordActivity(tx, {
    workspaceId: access.workspaceId,
    actorUserId: access.userId,
    actorName: actor(request),
    action,
    reason,
    subjectType: 'campaign',
    subjectId: campaign.id,
    subjectLabel: campaign.name.slice(0, 200),
    correlationId: request.id,
  });

function scheduleText(s: CampaignSettings): string {
  const sch = s.schedule;
  const days = sch.days.map((d) => WEEKDAY_LABELS[d] ?? '').join(', ') || 'no days';
  return `${days}, ${sch.windowStart}–${sch.windowEnd} ${sch.timeZone}, from ${sch.startDate ?? 'no start date'}${sch.endDate ? ` to ${sch.endDate}` : ''}`;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

async function detailFor(
  tx: Transaction,
  access: WorkspaceAccess,
  campaign: CampaignRow,
  outbound: OutboundMode,
): Promise<CampaignDetail> {
  const ctx = await loadContext(tx, campaign);
  const settings = ctx.settings;
  const lists = await listsWithCounts(tx, access.workspaceId);
  const revisions = await listRevisions(tx, access.workspaceId, campaign.id);
  const signIn = await memberSignInEmails(tx, access.workspaceId);
  const pending = await pendingListMembers(tx, access.workspaceId, campaign.id, settings.audience.listIds);
  const selected = new Set(settings.senders.mailboxIds);
  const tz = settings.schedule.timeZone;
  // With a writing method, Messages and follow-ups is finished only when every eligible person's drafts are.
  const progress = settings.writing ? await writingProgressFor(tx, access.workspaceId, ctx) : null;
  const progressText = progress && settings.writing ? writingProgressText(progress, settings.writing.method) : null;
  return {
    id: campaign.id,
    workspaceId: campaign.workspaceId,
    name: campaign.name,
    status: campaign.status,
    approvalMode: campaign.approvalMode,
    revision: campaign.revision,
    settings,
    audienceCount: campaign.audienceCount,
    createdAt: iso(campaign.createdAt),
    createdBy: campaign.createdByName,
    updatedAt: iso(campaign.updatedAt),
    updatedBy: campaign.updatedByName,
    problems: [
      ...settingsProblems(campaign.name, settings, campaign.audienceCount, todayIn(tz, Date.now()), ctx.planning),
      ...(progress && progressText && progress.remaining > 0
        ? [{ section: 'messages' as const, field: 'drafts', message: progressText }]
        : []),
    ],
    writingProgress: progress && progressText ? { ...progress, text: progressText } : null,
    planning: ctx.planning,
    lists,
    pendingListMembers: pending,
    mailboxes: ctx.mailboxes
      .filter((m) => !isPersonalGoogleAddress(m.email))
      .map((m) => ({
        id: m.id,
        email: m.email,
        domain: m.domain,
        displayName: m.displayName,
        provider: m.provider,
        status: m.status,
        simulated: m.simulated,
        canSend: m.canSend,
        held: m.held,
        domainHeld: m.domainHeld,
        coverage: m.coverage,
        selected: selected.has(m.id),
        signInAccount: signIn.has(m.email.toLowerCase()),
        websiteLink: ctx.attribution.links.get(m.id) ?? null,
      })),
    templates: (['initial', 'follow_up_1', 'follow_up_2'] as const).map((step) => {
      const t = ctx.templates.get(step);
      return {
        step,
        planned: t?.planned ?? false,
        fingerprint: t?.fingerprint ?? '0'.repeat(64),
        issues: (t?.issues ?? []).map(specificIssue(step)),
        findings: (t?.findings ?? []).map(findingText),
      };
    }),
    variantTemplates: [...ctx.variantTemplates.values()].map((t) => ({
      step: t.step,
      planned: t.planned,
      fingerprint: t.fingerprint,
      issues: t.issues.map(specificIssue(t.step)),
      findings: t.findings.map(findingText),
    })),
    revisions: revisions.map((r) => ({ ...r, createdAt: iso(r.createdAt), createdBy: r.createdByName })),
    can: {
      edit: can(access.role, 'campaigns.edit') && campaign.status === 'draft',
      approve: can(access.role, 'campaigns.approve') && campaign.status === 'draft',
      recordPermission: can(access.role, 'permissions.record'),
    },
    sending: { available: outbound !== 'off', explanation: sendingExplanation(outbound), runState: campaign.runState },
  };
}

function decisionToView(d: DecisionRow, current: boolean): DecisionView {
  return {
    id: d.id,
    scope: d.scope,
    decision: d.decision,
    mode: d.mode,
    step: d.step,
    revision: d.revision,
    decidedAt: iso(d.decidedAt),
    decidedBy: d.decidedByName,
    note: d.note,
    subject: d.subject,
    batch: d.batchId !== null,
    current,
  };
}

const ELIGIBILITY_ORDER: EligibilityReason[] = [...BLOCK_REASONS, ...HOLD_REASONS_FOR_RECIPIENT];

/**
 * With mailbox website attribution on: the chosen mailboxes without their own link, in words, or null.
 * Their drafts that use {{portfolio_link}} stay incomplete; no other mailbox's link is ever used instead.
 */
function websiteLinkGap(ctx: CampaignContext): string | null {
  if (!ctx.attribution.on) return null;
  const without = ctx.senderIds.filter((id) => !ctx.attribution.links.has(id));
  if (without.length === 0) return null;
  const names = without.map((id) => ctx.mailboxes.find((m) => m.id === id)?.email ?? 'a removed mailbox');
  return `Website attribution is on, but ${names.join(', ')} ${without.length === 1 ? 'has' : 'have'} no website link. Set it up under Mailboxes or turn attribution off for this campaign; messages that use {{portfolio_link}} wait until then.`;
}

/**
 * The people a bulk permission confirmation records, and a digest naming exactly them. Someone whose
 * permission was withdrawn is never among them.
 */
function permissionTargets(rows: RecipientRow[]) {
  const open = rows.filter((r) => r.permission !== 'valid' && !r.suppressed && !r.archived);
  const people = open.filter((r) => !r.permissionWithdrawn);
  const digest = createHash('sha256')
    .update(
      people
        .map((r) => `${r.leadId}:${r.emailHash}`)
        .sort()
        .join('\n'),
    )
    .digest('hex');
  return { people, withdrawn: open.length - people.length, digest };
}

function checksFor(ctx: CampaignContext, evaluated: EvaluatedRecipient[], outbound: OutboundMode): CampaignChecks {
  const reasonCount = new Map<EligibilityReason, { count: number; primary: number }>();
  const warningCount = new Map<string, number>();
  const missing = new Map<string, number>();
  const missingSamples: CampaignChecks['missingSamples'] = [];
  const byStep = ctx.steps.map((step) => ({
    step,
    approved: 0,
    awaiting: 0,
    rejected: 0,
    needsDetails: 0,
    notAllowed: 0,
    needsAcknowledgment: 0,
  }));
  const eligibility = { eligible: 0, held: 0, blocked: 0 };
  const content = { complete: 0, missingDetails: 0, notAllowed: 0 };
  let fully = 0;
  let awaiting = 0;
  let rejected = 0;
  let needsAck = 0;
  let simulatedReady = 0;
  let realReady = 0;
  const perSender = new Map<number, number>();
  for (const r of evaluated) {
    eligibility[r.eligibility.status] += 1;
    r.eligibility.reasons.forEach((code, i) => {
      const c = reasonCount.get(code) ?? { count: 0, primary: 0 };
      c.count += 1;
      if (i === 0) c.primary += 1;
      reasonCount.set(code, c);
    });
    for (const w of r.eligibility.warnings) warningCount.set(w, (warningCount.get(w) ?? 0) + 1);
    if (r.senderIndex >= 0) perSender.set(r.senderIndex, (perSender.get(r.senderIndex) ?? 0) + 1);
    if (r.eligibility.status === 'blocked') continue;
    const incomplete = r.steps.some((s) => s.state === 'needs_details');
    const notAllowed = r.steps.some((s) => s.state === 'not_allowed');
    if (incomplete) content.missingDetails += 1;
    else if (notAllowed) content.notAllowed += 1;
    else content.complete += 1;
    r.steps.forEach((s, i) => {
      const counts = byStep[i];
      if (!counts) return;
      if (s.state === 'approved') counts.approved += 1;
      else if (s.state === 'awaiting') counts.awaiting += 1;
      else if (s.state === 'rejected') counts.rejected += 1;
      else if (s.state === 'needs_details') counts.needsDetails += 1;
      else if (s.state === 'not_allowed') counts.notAllowed += 1;
      else counts.needsAcknowledgment += 1;
      if (s.state === 'needs_details') {
        for (const f of s.missing) missing.set(f, (missing.get(f) ?? 0) + 1);
        if (missingSamples.length < 25)
          missingSamples.push({
            leadId: r.row.leadId,
            email: r.row.email,
            step: s.step,
            fields: s.missing,
            problem: problemsFor(ctx, r, s)[0]?.message,
          });
      }
    });
    if (fullyApproved(r)) {
      fully += 1;
      if (r.eligibility.status === 'eligible') {
        simulatedReady += 1;
        if (outbound !== 'off' && r.sender?.canSend && r.sender.status === 'connected') realReady += 1;
      }
    } else if (r.steps.some((s) => s.state === 'rejected')) rejected += 1;
    else if (r.steps.some((s) => s.state === 'needs_acknowledgment')) needsAck += 1;
    else if (!incomplete && !notAllowed) awaiting += 1;
  }
  const realReasons: string[] = outbound === 'off' ? [sendingExplanation(outbound)] : [];
  if (ctx.planning) realReasons.push('No mailbox is connected. An eligible mailbox is required to send.');
  const selected = ctx.senders.filter((m) => m !== null);
  if (selected.some((m) => !m.canSend))
    realReasons.push(
      'Some selected mailboxes have read-only access. An owner can choose Allow sending on the Mailboxes page.',
    );
  if (selected.some((m) => m.coverage !== 'complete'))
    realReasons.push('Some selected mailboxes have not finished their first sync, which follow-ups will need.');
  const linkGap = websiteLinkGap(ctx);
  if (linkGap) realReasons.push(linkGap);
  return {
    computedAt: new Date().toISOString(),
    audience: evaluated.length,
    eligibility,
    reasons: ELIGIBILITY_ORDER.filter((code) => reasonCount.has(code)).map((code) => ({
      code,
      status: (BLOCK_REASONS as readonly string[]).includes(code) ? ('blocked' as const) : ('held' as const),
      label: ELIGIBILITY_TEXT[code].label,
      explanation: ELIGIBILITY_TEXT[code].explanation,
      count: reasonCount.get(code)?.count ?? 0,
      primary: reasonCount.get(code)?.primary ?? 0,
    })),
    warnings: RECIPIENT_WARNINGS.filter((w) => warningCount.has(w)).map((w) => ({
      code: w,
      label: ELIGIBILITY_TEXT[w].label,
      explanation: ELIGIBILITY_TEXT[w].explanation,
      count: warningCount.get(w) ?? 0,
    })),
    content,
    permissionTargets: ((t) => ({ count: t.people.length, digest: t.digest, withdrawn: t.withdrawn, sources: [] }))(
      permissionTargets(evaluated.map((r) => r.row)),
    ),
    missing: [...missing.entries()]
      .map(([field, count]) => ({
        field,
        label: field === 'placeholder' ? 'Invalid placeholder or writing note' : MISSING_LABEL(field),
        count,
      }))
      .sort((a, b) => b.count - a.count),
    missingSamples,
    approval: {
      mode: ctx.campaign.approvalMode,
      fullyApproved: fully,
      awaiting,
      rejected,
      needsAcknowledgment: needsAck,
      planApproved: ctx.campaign.approvalMode === 'campaign' ? ctx.approval.planApproved : null,
      byStep,
    },
    readiness: { simulatedReady, realReady, realReasons },
    senders: ctx.senderIds.map((id, i) => {
      const m = ctx.senders[i] ?? null;
      return {
        id,
        email: m?.email ?? 'Removed mailbox',
        domain: m?.domain ?? '',
        recipients: perSender.get(i) ?? 0,
        connected: m?.status === 'connected',
        held: m?.held ?? false,
        domainHeld: m?.domainHeld ?? false,
        canSend: m?.canSend ?? false,
        simulated: m?.simulated ?? false,
        coverage: m?.coverage ?? 'none',
      };
    }),
  };
}

function editSource(
  ctx: CampaignContext,
  s: EvaluatedStep,
  variant: Variant | null,
): { subject: string; body: string } {
  if (s.edit && !s.edit.reverted) return { subject: s.edit.subject, body: s.edit.body };
  // With a writing method there is no shared template to start from: the person writes their own draft.
  if (ctx.settings.writing) return { subject: '', body: '' };
  const t = stepTemplateFor(ctx.settings, s.step, variant ?? 'a');
  const initial = stepTemplateFor(ctx.settings, 'initial', variant ?? 'a').subject;
  const subject = s.step === 'initial' || t.subject.trim() ? t.subject : `Re: ${initial}`;
  const sig = ctx.settings.sequence.signature.trim();
  return { subject, body: sig ? `${t.body.trim()}\n\n${sig}` : t.body };
}

/**
 * Specific problems of one evaluated draft (final revamp), from the exact text it was rendered from: the
 * person's own draft, or the shared template and signature. Explains the same checks; changes none.
 */
function problemsFor(ctx: CampaignContext, r: EvaluatedRecipient, s: EvaluatedStep) {
  const personal = ctx.settings.writing !== undefined;
  const edit = s.edit && !s.edit.reverted ? s.edit : null;
  const t = edit ?? (personal ? { subject: '', body: '' } : stepTemplateFor(ctx.settings, s.step, r.variant ?? 'a'));
  return draftProblems({
    step: s.step,
    subject: t.subject,
    body: t.body,
    // A hand edit of a shared-template campaign already carries its signature in the body.
    signature: edit && !personal ? '' : ctx.settings.sequence.signature,
    issues: s.issues,
    missing: s.missing,
  });
}

/** A template issue explained for its step, with the exact placeholder and where it is. */
const specificIssue = (step: SequenceStep) => (i: Parameters<typeof issueText>[0]) => ({
  ...i,
  message:
    draftProblems({ step, subject: '', body: '', signature: '', issues: [i], missing: [] })[0]?.message ??
    issueText(i).message,
});

/** The campaign structure filled from this person's lead fields: a starting point, never saved on its own. */
function structureSourceFor(
  ctx: CampaignContext,
  step: SequenceStep,
  r: EvaluatedRecipient,
): { subject: string; body: string } | null {
  const t = structureStep(ctx.settings.writing?.structure ?? null, step);
  if (!t) return null;
  const row = r.row;
  const facts = {
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    fullName: row.fullName,
    title: row.title,
    company: row.company,
    companyDomain: row.companyDomain,
    website: row.website,
    city: row.city,
    region: row.region,
    country: row.country,
    location: row.location,
    industry: row.industry,
    category: row.category,
    custom: row.customFields,
  };
  return { subject: fill(t.subject, facts, null).text.trim(), body: fill(t.body, facts, null).text.trim() };
}

async function draftFor(
  tx: Transaction,
  access: WorkspaceAccess,
  ctx: CampaignContext,
  leadId: string,
): Promise<DraftView> {
  const [r] = await evaluate(tx, ctx, { leadIds: [leadId], only: true, duplicates: true });
  if (!r) throw new AppError('recipient_not_found', 'This person is not in the campaign.', 404);
  const history = await decisionHistory(tx, access.workspaceId, ctx.campaign.id, { leadId, limit: 60 });
  const permission = await permissionsFor(tx, access.workspaceId, r.row.emailHash);
  const versions = new Map<SequenceStep, EditRow[]>();
  for (const s of r.steps)
    versions.set(s.step, await draftVersions(tx, access.workspaceId, ctx.campaign.id, leadId, s.step));
  const canApproveRole = can(access.role, 'campaigns.approve') && ctx.campaign.status === 'draft';
  const used = new Set<string>();
  const facts: DraftView['facts'] = [];
  const fact = (key: string, label: string, value: string | null) => {
    if (value && !used.has(key)) {
      used.add(key);
      facts.push({ key, label, value });
    }
  };
  fact('first_name', PLACEHOLDER_LABELS.first_name, r.row.firstName);
  fact('last_name', PLACEHOLDER_LABELS.last_name, r.row.lastName);
  fact('full_name', PLACEHOLDER_LABELS.full_name, r.row.fullName);
  fact('title', PLACEHOLDER_LABELS.title, r.row.title);
  fact('company', PLACEHOLDER_LABELS.company, r.row.company);
  fact('company_domain', PLACEHOLDER_LABELS.company_domain, r.row.companyDomain);
  fact('website', PLACEHOLDER_LABELS.website, r.row.website);
  fact('city', PLACEHOLDER_LABELS.city, r.row.city);
  fact('country', PLACEHOLDER_LABELS.country, r.row.country);
  fact('industry', PLACEHOLDER_LABELS.industry, r.row.industry);
  for (const [k, v] of Object.entries(r.row.customFields).slice(0, 20)) fact(`custom.${k}`, k, v);
  const approvedHere = new Set<string>();
  return {
    campaignId: ctx.campaign.id,
    revision: ctx.campaign.revision,
    mode: ctx.campaign.approvalMode,
    lead: {
      id: r.row.leadId,
      email: r.row.email,
      name: r.row.fullName ?? ([r.row.firstName, r.row.lastName].filter(Boolean).join(' ') || null),
      company: r.row.company,
      title: r.row.title,
    },
    sender: r.sender ? { id: r.sender.id, email: r.sender.email, name: r.sender.displayName } : null,
    status: r.eligibility.status,
    reasons: r.eligibility.reasons,
    warnings: r.eligibility.warnings,
    facts,
    permission: permission.map((p) => ({
      ...p,
      recordedAt: iso(p.recordedAt),
      recordedBy: p.recordedByName,
      withdrawnAt: isoText(p.withdrawnAt),
      withdrawnBy: p.withdrawnByName,
    })),
    steps: r.steps.map((s) => {
      const previous = history.find((d) => d.step === s.step && d.decision === 'approved') ?? null;
      const check = approvalCheck(ctx, r, s.step, 'single', approvedHere);
      return {
        step: s.step,
        delayDays: s.delayDays,
        fingerprint: s.fingerprint,
        subject: s.subject,
        body: s.body,
        links: s.links,
        attribution:
          ctx.attribution.on || s.attribution.problems.length > 0
            ? { url: s.attribution.url, used: s.attribution.used, problems: s.attribution.problems }
            : null,
        missing: s.missing.map((f) => ({
          field: f,
          label: f === 'placeholder' ? 'Invalid placeholder or writing note' : MISSING_LABEL(f),
        })),
        edited: s.edited,
        editedAt: s.edit && !s.edit.reverted ? iso(s.edit.createdAt) : null,
        editedBy: s.edit && !s.edit.reverted ? s.edit.createdByName : null,
        editSource: editSource(ctx, s, r.variant),
        findings: s.findings.map(findingText),
        ackTarget: s.edited
          ? { leadId: r.row.leadId, fingerprint: s.fingerprint }
          : { leadId: null, fingerprint: templateFor(ctx, s.step, r.variant)?.fingerprint ?? s.fingerprint },
        origin: s.edit && !s.edit.reverted ? s.edit.origin : 'template',
        structureSource: structureSourceFor(ctx, s.step, r),
        problems: problemsFor(ctx, r, s),
        versions: (versions.get(s.step) ?? []).map((v, i) => ({
          id: v.id,
          origin: v.reverted ? ('reverted' as const) : v.origin,
          subject: v.subject,
          body: v.body,
          createdAt: iso(v.createdAt),
          createdBy: v.createdByName,
          current: i === 0 && !v.reverted,
          aiTaskId: v.aiTaskId,
        })),
        state: s.state,
        blocker: canApproveRole ? check : 'Your role cannot approve drafts.',
        canApprove: canApproveRole && check === null,
        latest: s.latest
          ? decisionToView(history.find((d) => d.id === s.latest?.id) ?? s.latest, isCurrent(s.latest, s, ctx))
          : null,
        previousApproved:
          previous && previous.subject !== null && previous.body !== null
            ? {
                subject: previous.subject,
                body: previous.body,
                decidedAt: iso(previous.decidedAt),
                decidedBy: previous.decidedByName,
              }
            : null,
      };
    }),
    history: history.map((d) => {
      const s = r.steps.find((x) => x.step === d.step);
      return decisionToView(d, s ? isCurrent(d, s, ctx) : false);
    }),
    can: {
      approve: canApproveRole,
      edit: can(access.role, 'campaigns.edit') && ctx.campaign.status === 'draft',
      recordPermission: can(access.role, 'permissions.record'),
    },
    variant: r.variant,
    writingMethod: ctx.settings.writing?.method ?? null,
  };
}

function planFor(
  ctx: CampaignContext,
  evaluated: EvaluatedRecipient[],
  sent: Awaited<ReturnType<typeof sentSteps>>,
): PlanView {
  const c = ctx.campaign;
  const blockers: string[] = [];
  if (c.status !== 'draft') blockers.push('The campaign is archived.');
  if (c.approvalMode !== 'campaign')
    blockers.push(
      `This campaign uses ${APPROVAL_MODE_TEXT[c.approvalMode].label.toLowerCase()}. Switch to campaign approval to approve the plan as a whole.`,
    );
  for (const p of settingsProblems(c.name, ctx.settings, c.audienceCount, null, ctx.planning)) blockers.push(p.message);
  const linkGap = websiteLinkGap(ctx);
  if (linkGap) blockers.push(linkGap);
  for (const step of ctx.steps) {
    const t = ctx.templates.get(step);
    if (!t) continue;
    if (t.issues.length > 0) blockers.push(`${STEP_LABELS[step]}: fix the placeholders that cannot be rendered.`);
    if (t.blockers > 0)
      blockers.push(`${STEP_LABELS[step]}: remove tracking, shortened links, images or hidden characters.`);
    if (t.openWarnings > 0) blockers.push(`${STEP_LABELS[step]}: review and acknowledge its warnings.`);
    const b = ctx.variantTemplates.get(step);
    if (b && b.issues.length > 0)
      blockers.push(`${STEP_LABELS[step]}, variant B: fix the placeholders that cannot be rendered.`);
    if (b && b.blockers > 0)
      blockers.push(`${STEP_LABELS[step]}, variant B: remove tracking, shortened links, images or hidden characters.`);
    if (b && b.openWarnings > 0) blockers.push(`${STEP_LABELS[step]}, variant B: review and acknowledge its warnings.`);
  }
  const eligible = evaluated.filter((r) => r.eligibility.status === 'eligible');
  const missing = evaluated.filter(
    (r) => r.eligibility.status !== 'blocked' && r.steps.some((s) => s.state === 'needs_details'),
  ).length;
  if (missing > 0)
    blockers.push(
      `${missing.toLocaleString('en')} ${missing === 1 ? 'person has' : 'people have'} drafts with missing details. Fill them in or remove those people.`,
    );
  // A sequence under way needs a new approval after an edit, though its own conversation now holds the person.
  const underWay = new Set(sent.flatMap((s) => (s.step === 'initial' && s.open ? [s.leadId] : [])));
  const continuing = evaluated.some(
    (r) =>
      underWay.has(r.row.leadId) &&
      r.eligibility.status !== 'blocked' &&
      stepBlockingReasons(r.eligibility.reasons, 'follow_up_1').length === 0,
  );
  if (eligible.length === 0 && !continuing)
    blockers.push('Nobody in the audience is eligible yet. See the pre-launch checks.');
  const marks: CampaignMarks = c.marks;
  const latest = ctx.latestPlan;
  const approved =
    ctx.approval.planApproved && latest
      ? { decidedAt: iso(latest.decidedAt), decidedBy: latest.decidedByName, revision: latest.revision }
      : null;
  // Messages whose content changed since the plan was approved and that nobody reviewed again.
  const changed = evaluated
    .filter((r) => r.eligibility.status !== 'blocked')
    .reduce((n, r) => n + r.steps.filter((s) => s.changedSincePlan && s.state !== 'approved').length, 0);
  return {
    revision: c.revision,
    mode: c.approvalMode,
    fingerprint: ctx.planFingerprint,
    approvable: blockers.length === 0 && (!ctx.approval.planApproved || changed > 0),
    blockers,
    approved,
    staleApproval:
      latest !== null &&
      latest.decision === 'approved' &&
      !ctx.approval.planApproved &&
      (latest.fingerprint !== ctx.planFingerprint ||
        latest.seq < (marks.plan ?? 0) ||
        latest.seq < (marks.reset ?? 0) ||
        c.approvalMode !== 'campaign'),
    summary: {
      audience: evaluated.length,
      eligible: eligible.length,
      followUps: ctx.settings.sequence.followUps,
      senders: ctx.senderIds.length,
      editedDrafts: evaluated.reduce((n, r) => n + r.steps.filter((s) => s.edited).length, 0),
      changedSinceApproval: changed,
      schedule: scheduleText(ctx.settings),
    },
  };
}

function matchesStatus(r: EvaluatedRecipient, status: string | undefined): boolean {
  if (!status) return true;
  if (status === 'eligible' || status === 'held' || status === 'blocked') return r.eligibility.status === status;
  if (status === 'ready') return r.eligibility.status === 'eligible' && fullyApproved(r);
  if (status === 'missing') return r.steps.some((s) => s.state === 'needs_details');
  if (status === 'awaiting')
    return r.eligibility.status !== 'blocked' && !fullyApproved(r) && r.steps.every((s) => s.state !== 'needs_details');
  return true;
}

const matchesSearch = (r: EvaluatedRecipient, q: string | undefined): boolean => {
  const words = (q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text =
    `${r.row.email} ${r.row.fullName ?? ''} ${r.row.firstName ?? ''} ${r.row.lastName ?? ''} ${r.row.company ?? ''}`.toLowerCase();
  return words.every((w) => text.includes(w));
};

function parseSource(body: unknown): AudienceSourceInput {
  const parsed = audienceSource.safeParse(body);
  if (!parsed.success) throw new AppError('invalid_source', 'Choose one import, list, search or set of leads.', 422);
  return parsed.data;
}

/** The people a review or an addition is about, always within this workspace. */
async function sourceLeadIds(tx: Transaction, workspaceId: string, source: AudienceSourceInput): Promise<string[]> {
  if (source.importId) {
    if (!(await getImport(tx, workspaceId, source.importId)))
      throw new AppError('import_not_found', 'This import does not exist in this workspace.', 404);
    return importLeadIds(tx, workspaceId, source.importId);
  }
  if (source.leadIds) return workspaceLeadIds(tx, workspaceId, source.leadIds);
  if (source.listIds) return listMemberIds(tx, workspaceId, await existingListIds(tx, workspaceId, source.listIds));
  if (source.search) return searchLeadIds(tx, workspaceId, source.search, MAX_AUDIENCE + 1);
  return [];
}

function paged<T>(items: T[], page: number) {
  const pageCount = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  return {
    rows: items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    total: items.length,
    page,
    pageSize: PAGE_SIZE,
    pageCount,
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerCampaignRoutes(app: ApiApp, deps: { tools: SessionTools; outbound: OutboundMode }): void {
  const { tools, outbound } = deps;
  const base = `${API_PREFIX}/workspaces/:workspaceId/campaigns`;
  const one = `${base}/:campaignId`;

  app.get<{ Params: { workspaceId: string } }>(
    base,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(campaignList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const mailboxes = await senderMailboxes(tx, access.workspaceId);
        const summary = (c: CampaignRow) => {
          const s = normalizeSettings(c.settings);
          return {
            id: c.id,
            name: c.name,
            status: c.status,
            approvalMode: c.approvalMode,
            revision: c.revision,
            audienceCount: c.audienceCount,
            followUps: s.sequence.followUps,
            senders: s.senders.mailboxIds.length,
            startDate: s.schedule.startDate,
            problems: settingsProblems(c.name, s, c.audienceCount, null, isPlanning(c, s, mailboxes)).length,
            updatedAt: iso(c.updatedAt),
            updatedBy: c.updatedByName,
            runState: c.runState,
          };
        };
        return {
          campaigns: (await listCampaigns(tx, access.workspaceId, false)).map(summary),
          archived: (await listCampaigns(tx, access.workspaceId, true)).map(summary),
          canCreate: can(access.role, 'campaigns.edit'),
        };
      }),
  );

  app.post<{ Params: { workspaceId: string } }>(
    base,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(createCampaignRequest),
        response: { 201: json(campaignDetail), ...errors },
      },
    },
    async (request, reply) => {
      const input = createCampaignRequest.parse(request.body);
      const name = cleanName(input.name);
      if (!name) throw new AppError('name_required', 'Give the campaign a name.', 422);
      const detail = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'campaigns.edit',
        async (tx, access) => {
          // A new campaign starts with no audience and no sender: nothing is chosen implicitly. Supervision and the
          // writing method come from the creation dialog (defaults there: individual approval, External AI). A request
          // without a method keeps the earlier behaviour, one shared template, so existing clients are unaffected.
          const settings: CampaignSettings = {
            ...defaultSettings(input.timeZone),
            // New campaigns start with the randomized distribution; older ones keep their saved pacing.
            pacing: { ...DEFAULT_PACING },
            ...(input.writingMethod ? { writing: defaultWriting(input.writingMethod) } : {}),
          };
          // Built-in AI needs the campaign's AI settings (fields, brief, samples). This never enables AI on the server.
          if (settings.writing?.method === 'builtin_ai')
            settings.ai = { allowedFields: [...AI_DEFAULT_FIELDS], sampleIds: [], brief: '' };
          const id = await insertCampaign(tx, {
            workspaceId: access.workspaceId,
            name,
            settings: settings as unknown as Record<string, unknown>,
            userId: access.userId,
            approvalMode: input.approvalMode ?? 'individual',
          });
          await campaignActivity(
            tx,
            request,
            access,
            { id, name },
            'campaign.created',
            activityReason.campaignCreated(),
          );
          return detailFor(tx, access, await loadCampaign(tx, access, id), outbound);
        },
      );
      return reply.status(201).send(detail);
    },
  );

  app.get<{ Params: CampaignParams }>(
    one,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(campaignDetail), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) =>
        detailFor(tx, access, await loadCampaign(tx, access, request.params.campaignId), outbound),
      ),
  );

  // Save the builder's settings as a new immutable revision. Affected approvals stop counting.
  app.put<{ Params: CampaignParams }>(
    one,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: {
        params: campaignParams,
        body: jsonInput(saveCampaignRequest),
        response: { 200: json(campaignDetail), ...errors },
      },
    },
    async (request) => {
      const input = saveCampaignRequest.parse(request.body);
      const name = cleanName(input.name);
      if (!name) throw new AppError('name_required', 'Give the campaign a name.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign, input.expectedRevision);
        const prev = normalizeSettings(campaign.settings);
        const next = normalizeSettings(input.settings);
        // The audience changes only through the audience step, so new list members never join silently.
        next.audience = prev.audience;
        // Final revamp: a writing method, once chosen, is changed but never dropped by a save, so a campaign never
        // falls back to a shared template. Built-in AI gets the campaign's AI settings if it has none yet.
        if (prev.writing && !next.writing) next.writing = prev.writing;
        if (next.writing?.method === 'builtin_ai' && !next.ai)
          next.ai = { allowedFields: [...AI_DEFAULT_FIELDS], sampleIds: [], brief: '' };
        // S07: once sending started, the A/B test stays as it was launched, so nobody can get both variants.
        if (campaign.launchedAt !== null && (prev.experiment?.id ?? null) !== (next.experiment?.id ?? null))
          throw new AppError(
            'experiment_locked',
            'This campaign has started sending, so its A/B test cannot be started, stopped or replaced. Variant B’s text can still be edited and returns for approval.',
            409,
          );
        // Writing samples must be the workspace's own, current ones.
        if (next.ai) {
          const own = new Set((await listSamples(tx, access.workspaceId)).map((s) => s.id));
          next.ai.sampleIds = next.ai.sampleIds.filter((id) => own.has(id));
        }
        const mailboxes = await senderMailboxes(tx, access.workspaceId);
        const known = new Map(mailboxes.map((m) => [m.id, m]));
        for (const id of next.senders.mailboxIds) {
          const m = known.get(id);
          if (!m) throw new AppError('mailbox_not_found', 'A chosen mailbox does not exist in this workspace.', 422);
          if (isPersonalGoogleAddress(m.email))
            throw new AppError('personal_mailbox', 'Personal Gmail addresses are never used for outreach.', 422);
        }
        // Mailbox website attribution is turned on for a campaign only when every chosen mailbox has its own
        // link: no mailbox ever falls back to another's. Later sender changes still save; their drafts wait.
        if (next.attribution?.enabled && !prev.attribution?.enabled) {
          const { links } = await mailboxWebsiteLinks(tx, access.workspaceId);
          const without = next.senders.mailboxIds.filter((id) => !links.has(id));
          if (next.senders.mailboxIds.length === 0 || without.length > 0)
            throw new AppError(
              'website_links_incomplete',
              next.senders.mailboxIds.length === 0
                ? 'Choose the sending mailboxes first, then turn on mailbox-specific website attribution.'
                : `Set up website attribution for ${without.map((id) => known.get(id)?.email ?? 'a chosen mailbox').join(', ')} under Mailboxes first. Every chosen mailbox needs its own link.`,
              422,
            );
        }
        const sections = changedSections(prev, next);
        const renamed = name !== campaign.name;
        if (sections.length === 0 && !renamed) return detailFor(tx, access, campaign, outbound);
        const steps = changedSteps(prev, next);
        // Steps that enter or leave the plan when the follow-up choice changes need fresh approval.
        const before = new Set(plannedSteps(prev));
        const after = new Set(plannedSteps(next));
        for (const s of ['initial', 'follow_up_1', 'follow_up_2'] as const)
          if (before.has(s) !== after.has(s) && !steps.includes(s)) steps.push(s);
        const settingsChanged = sections.length > 0;
        const saved = await saveRevision(tx, {
          campaign,
          name,
          mode: campaign.approvalMode,
          settings: next as unknown as Record<string, unknown>,
          changed: renamed ? [...new Set(['details', ...sections])] : sections,
          bump: settingsChanged,
          markKeys: settingsChanged ? [...steps, 'plan'] : [],
          userId: access.userId,
        });
        await campaignActivity(
          tx,
          request,
          access,
          { id: campaign.id, name },
          'campaign.saved',
          activityReason.campaignSaved(saved.revision, renamed ? [...new Set(['details', ...sections])] : sections),
        );
        return detailFor(tx, access, await loadCampaign(tx, access, campaign.id), outbound);
      });
    },
  );

  // Change the supervision mode. Never grants approval retroactively: earlier decisions stop counting.
  app.post<{ Params: CampaignParams }>(
    `${one}/mode`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: campaignParams,
        body: jsonInput(modeRequest),
        response: { 200: json(campaignDetail), ...errors },
      },
    },
    async (request) => {
      const input = modeRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign, input.expectedRevision);
        if (campaign.approvalMode === input.mode) return detailFor(tx, access, campaign, outbound);
        await saveRevision(tx, {
          campaign,
          name: campaign.name,
          mode: input.mode,
          settings: campaign.settings,
          changed: ['review'],
          bump: true,
          markKeys: ['reset', 'plan'],
          userId: access.userId,
        });
        await campaignActivity(
          tx,
          request,
          access,
          campaign,
          'campaign.mode_changed',
          activityReason.modeChanged(
            APPROVAL_MODE_TEXT[campaign.approvalMode].label.toLowerCase(),
            APPROVAL_MODE_TEXT[input.mode].label.toLowerCase(),
          ),
        );
        return detailFor(tx, access, await loadCampaign(tx, access, campaign.id), outbound);
      });
    },
  );

  for (const [path, status] of [
    ['archive', 'archived'],
    ['restore', 'draft'],
  ] as const) {
    app.post<{ Params: CampaignParams }>(
      `${one}/${path}`,
      {
        preHandler: tools.requireSession,
        schema: {
          params: campaignParams,
          body: jsonInput(revisionRequest),
          response: { 200: json(campaignDetail), ...errors },
        },
      },
      async (request) => {
        const input = revisionRequest.parse(request.body);
        return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
          const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
          if (input.expectedRevision !== campaign.revision) throw staleRevision();
          if (campaign.status === status) return detailFor(tx, access, campaign, outbound);
          if (status === 'archived' && (campaign.runState === 'running' || campaign.runState === 'paused'))
            throw new AppError(
              'campaign_sending',
              'This campaign is sending. Cancel its sending first; then it can be archived.',
              409,
            );
          await setCampaignStatus(tx, campaign, status, access.userId);
          await campaignActivity(
            tx,
            request,
            access,
            campaign,
            status === 'archived' ? 'campaign.archived' : 'campaign.restored',
            status === 'archived' ? activityReason.campaignArchived() : activityReason.campaignRestored(),
          );
          return detailFor(tx, access, await loadCampaign(tx, access, campaign.id), outbound);
        });
      },
    );
  }

  // Delete a campaign. Pending sends are cancelled first, exactly as "Cancel sending" does; the row is kept
  // (archived, hidden) so leads, lists, sent messages, outreach history and do-not-contact entries stay intact.
  app.post<{ Params: CampaignParams }>(
    `${one}/delete`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: campaignParams,
        body: jsonInput(deleteCampaignRequest),
        response: { 204: { type: 'null' }, ...errors },
      },
    },
    async (request, reply) => {
      const parsed = deleteCampaignRequest.safeParse(request.body);
      if (!parsed.success) throw new AppError('confirm_delete', 'Type delete to confirm. Nothing was changed.', 422);
      const input = parsed.data;
      await tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        if (input.expectedRevision !== campaign.revision) throw staleRevision();
        let cancelled = 0;
        if (campaign.runState === 'running' || campaign.runState === 'paused') {
          // Waiting, scheduled and held steps are cancelled and never sent. A message already handed to the
          // provider keeps its recorded outcome; the worker refuses every later step of a cancelled campaign.
          cancelled = (
            await cancelOpenSteps(tx, {
              workspaceId: access.workspaceId,
              campaignId: campaign.id,
              reason: 'campaign_cancelled',
            })
          ).length;
          await releaseClaims(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            reason: 'campaign_cancelled',
          });
          await setRunState(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            userId: access.userId,
            state: 'cancelled',
          });
        }
        await markCampaignDeleted(tx, campaign, access.userId);
        await campaignActivity(
          tx,
          request,
          access,
          campaign,
          'campaign.deleted',
          activityReason.campaignDeleted(cancelled),
        );
      });
      return reply.status(204).send();
    },
  );

  // -------------------------------------------------------------------------
  // Audience
  // -------------------------------------------------------------------------

  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/audience`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 131072,
      schema: { params: campaignParams, response: { 200: json(audiencePage), ...errors } },
    },
    async (request) => {
      const q = parseQuery(request.query);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        const evaluated = await evaluate(tx, ctx);
        const flagsOf = (r: EvaluatedRecipient): string[] => {
          const f: string[] = [];
          if (r.row.suppressed) f.push('do_not_contact');
          if (r.eligibility.reasons.includes('possible_duplicate')) f.push('possible_duplicate');
          if (r.row.otherCampaign) f.push('other_campaign');
          if (r.row.existingConversation) f.push('existing_conversation');
          if (r.eligibility.reasons.includes('prior_outreach')) f.push('prior_outreach');
          const h = history.get(r.row.leadId);
          if (h?.flags.includes('contacted_here')) f.push('contacted_here');
          if (h?.flags.includes('active_campaign')) f.push('active_campaign');
          if (h?.flags.includes('draft_campaign')) f.push('draft_campaign');
          return f;
        };
        // Workspace-wide history in a few bulk queries: other campaigns and ColdOutbox's own sending.
        const history = new Map(
          (
            await outreachHistory(
              tx,
              access.workspaceId,
              evaluated.map((r) => r.row.leadId),
              campaign.id,
            )
          ).map((h) => [h.leadId, h]),
        );
        const rows = evaluated
          .filter((r) => matchesSearch(r, q.q))
          .map((r) => {
            const h = history.get(r.row.leadId);
            return {
              leadId: r.row.leadId,
              email: r.row.email,
              name: r.row.fullName ?? ([r.row.firstName, r.row.lastName].filter(Boolean).join(' ') || null),
              company: r.row.company,
              source: r.row.source,
              flags: flagsOf(r),
              history: h ? { campaigns: h.campaigns, sentCount: h.sentCount, lastContact: h.lastContact } : null,
            };
          })
          .filter((r) => !q.flag || r.flags.includes(q.flag));
        const counted = (flag: string) => [...history.values()].filter((h) => h.flags.includes(flag as never)).length;
        return {
          ...paged(rows, q.page ?? 1),
          fromLists: evaluated.filter((r) => r.row.source === 'list').length,
          addedByHand: evaluated.filter((r) => r.row.source === 'manual').length,
          pendingListMembers: await pendingListMembers(
            tx,
            access.workspaceId,
            campaign.id,
            ctx.settings.audience.listIds,
          ),
          duplicates: evaluated.filter((r) => r.eligibility.reasons.includes('possible_duplicate')).length,
          conflicts: {
            otherCampaign: evaluated.filter((r) => r.row.otherCampaign).length,
            existingConversation: evaluated.filter((r) => r.row.existingConversation).length,
            priorOutreach: evaluated.filter((r) => r.eligibility.reasons.includes('prior_outreach')).length,
            doNotContact: evaluated.filter((r) => r.row.suppressed).length,
            contactedHere: counted('contacted_here'),
            activeCampaign: counted('active_campaign'),
            draftCampaign: counted('draft_campaign'),
          },
        };
      });
    },
  );

  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/lead-search`,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(audienceSearch), ...errors } },
    },
    async (request) => {
      const q = parseQuery(request.query);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const search = q.q ?? '';
        const rows = await searchLeadsForAudience(tx, access.workspaceId, campaign.id, search, 25);
        const history = new Map(
          (
            await outreachHistory(
              tx,
              access.workspaceId,
              rows.map((r) => r.id),
              campaign.id,
            )
          ).map((h) => [h.leadId, h]),
        );
        return {
          rows: rows.map((r) => ({
            ...r,
            category: history.get(r.id)?.category ?? null,
            flags: history.get(r.id)?.flags ?? [],
          })),
          total: await countSearch(tx, access.workspaceId, search),
        };
      });
    },
  );

  // Check people before they join: one category each from their workspace-wide history. Read-only.
  app.post<{ Params: CampaignParams }>(
    `${one}/audience/review`,
    {
      preHandler: tools.requireSession,
      // Up to 5,000 lead IDs, the most the request accepts.
      bodyLimit: 256 * 1024,
      schema: {
        params: campaignParams,
        body: jsonInput(audienceSource),
        response: { 200: json(audienceReview), ...errors },
      },
    },
    async (request) => {
      const source = parseSource(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        await readOnlyFromHere(tx);
        const ids = await sourceLeadIds(tx, access.workspaceId, source);
        const rows = await outreachHistory(tx, access.workspaceId, ids, campaign.id);
        const order = (c: OutreachCategory) => OUTREACH_CATEGORIES.indexOf(c);
        rows.sort((a, b) => order(a.category) - order(b.category) || a.email.localeCompare(b.email));
        return {
          total: rows.length,
          categories: OUTREACH_CATEGORIES.map((category) => ({
            category,
            count: rows.filter((r) => r.category === category).length,
          })).filter((x) => x.count > 0),
          rows: rows.slice(0, 2000),
          defaultInclude: [...DEFAULT_INCLUDED],
          neverAdded: OUTREACH_CATEGORIES.filter((c) => !ADDABLE_CATEGORIES.includes(c)),
        };
      });
    },
  );

  // One lead's campaigns and sending history, for the lead drawer.
  app.get<{ Params: { workspaceId: string; leadId: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/leads/:leadId/outreach`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: {
          type: 'object',
          properties: { workspaceId: { type: 'string', format: 'uuid' }, leadId: { type: 'string', format: 'uuid' } },
          required: ['workspaceId', 'leadId'],
          additionalProperties: false,
        },
        response: { 200: json(outreachRow), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        await readOnlyFromHere(tx);
        const [row] = await outreachHistory(tx, access.workspaceId, [request.params.leadId], null);
        if (!row) throw new AppError('lead_not_found', 'This lead does not exist in this workspace.', 404);
        return row;
      }),
  );

  // Choose lists, add or remove people. Only this explicit step changes who is in the campaign.
  app.post<{ Params: CampaignParams }>(
    `${one}/audience`,
    {
      preHandler: tools.requireSession,
      // Two lists of up to 5,000 IDs and two of up to 1,000.
      bodyLimit: 640 * 1024,
      schema: {
        params: campaignParams,
        body: jsonInput(audienceUpdateRequest),
        response: { 200: json(audienceUpdateResult), ...errors },
      },
    },
    async (request) => {
      const input = audienceUpdateRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign, input.expectedRevision);
        const settings = normalizeSettings(campaign.settings);
        const listIds = input.listIds
          ? await existingListIds(tx, access.workspaceId, input.listIds)
          : settings.audience.listIds;
        const listsChanged =
          JSON.stringify([...listIds].sort()) !== JSON.stringify([...settings.audience.listIds].sort());
        const seq = campaign.changeSeq + 1;
        const current = await activeEnrollments(tx, access.workspaceId, campaign.id);
        const active = new Set(current.map((e) => e.leadId));
        let added = 0;
        let removed = 0;
        if (listsChanged || input.refreshLists) {
          const members = await listMemberIds(tx, access.workspaceId, listIds);
          const wanted = new Set(members);
          added += await enroll(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            leadIds: members.filter((id) => !active.has(id)),
            source: 'list',
            seq,
            userId: access.userId,
          });
          removed += await unenroll(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            leadIds: current.filter((e) => e.source === 'list' && !wanted.has(e.leadId)).map((e) => e.leadId),
            userId: access.userId,
          });
        }
        const manual = [
          ...(input.addLeadIds ? await existingLeadIds(tx, access.workspaceId, input.addLeadIds) : []),
          ...(input.addSearch ? await searchLeadIds(tx, access.workspaceId, input.addSearch, MAX_AUDIENCE + 1) : []),
        ];
        if (input.addFrom) {
          // Classified again now, so a review that went stale cannot add someone it no longer describes.
          // Blocked people and people already in the campaign are never added, whatever was chosen.
          const include = new Set(input.addFrom.include.filter((c) => ADDABLE_CATEGORIES.includes(c)));
          const exclude = new Set(input.addFrom.excludeLeadIds ?? []);
          const ids = await sourceLeadIds(tx, access.workspaceId, input.addFrom.source);
          for (const h of await outreachHistory(tx, access.workspaceId, ids, campaign.id))
            if (include.has(h.category) && !exclude.has(h.leadId)) manual.push(h.leadId);
        }
        if (manual.length > 0) {
          added += await enroll(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            leadIds: [...new Set(manual)],
            source: 'manual',
            seq,
            userId: access.userId,
          });
        }
        if (input.removeLeadIds?.length) {
          removed += await unenroll(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            leadIds: input.removeLeadIds,
            userId: access.userId,
          });
        }
        const total = await countEnrolled(tx, access.workspaceId, campaign.id);
        if (total > MAX_AUDIENCE)
          throw new AppError(
            'audience_too_large',
            `A campaign can hold up to ${MAX_AUDIENCE.toLocaleString('en')} people. Choose fewer lists or people.`,
            422,
          );
        if (added === 0 && removed === 0 && !listsChanged)
          return { added: 0, removed: 0, total, revision: campaign.revision };
        settings.audience.listIds = listIds;
        const saved = await saveRevision(tx, {
          campaign,
          name: campaign.name,
          mode: campaign.approvalMode,
          settings: settings as unknown as Record<string, unknown>,
          changed: ['audience'],
          bump: true,
          markKeys: ['plan'],
          userId: access.userId,
          audienceCount: total,
        });
        await campaignActivity(
          tx,
          request,
          access,
          campaign,
          'campaign.audience_changed',
          activityReason.audienceChanged(added, removed, total),
        );
        return { added, removed, total, revision: saved.revision };
      });
    },
  );

  // -------------------------------------------------------------------------
  // Pre-launch checks and recipients
  // -------------------------------------------------------------------------

  app.get<{ Params: CampaignParams }>(
    `${one}/checks`,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(campaignChecks), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        const evaluated = await evaluate(tx, ctx);
        const checks = checksFor(ctx, evaluated, outbound);
        // Where the people without permission came from, so a bulk attestation is made knowing it.
        const sources = await leadSourceBreakdown(
          tx,
          access.workspaceId,
          permissionTargets(evaluated.map((e) => e.row)).people.map((p) => p.leadId),
        );
        return { ...checks, permissionTargets: { ...checks.permissionTargets, sources } };
      }),
  );

  // People per sending mailbox for a set of mailboxes: the builder's current (possibly unsaved) choice. The
  // same assignment the checks, launch and worker use, over the same people; read-only and never an estimate.
  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/sender-distribution`,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(senderDistribution), ...errors } },
    },
    async (request) => {
      const raw = (request.query.mailboxIds ?? '').split(',').filter((s) => s !== '');
      const ids = z.array(z.uuid()).max(100).safeParse(raw);
      if (!ids.success) throw new AppError('invalid_mailboxes', 'Choose up to 100 mailboxes by their IDs.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const leadIds = await campaignRecipientIds(tx, access.workspaceId, campaign.id);
        const byId = new Map((await senderMailboxes(tx, access.workspaceId)).map((m) => [m.id, m]));
        const assigned = await senderAssignment(tx, access.workspaceId, campaign.id, ids.data, { audience: leadIds });
        const counts = ids.data.map(() => 0);
        for (const i of assigned.values()) if (i >= 0) counts[i] = (counts[i] ?? 0) + 1;
        // The same per-mailbox links the drafts are filled with, looked up by mailbox, never by position.
        const { links } = await mailboxWebsiteLinks(tx, access.workspaceId);
        return {
          total: leadIds.length,
          unassigned: leadIds.length - counts.reduce((a, b) => a + b, 0),
          mailboxes: ids.data.map((id, i) => ({
            id,
            email: byId.get(id)?.email ?? null,
            domain: byId.get(id)?.domain ?? '',
            recipients: counts[i] ?? 0,
            websiteLink: links.get(id) ?? null,
          })),
        };
      });
    },
  );

  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/recipients`,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(recipientPage), ...errors } },
    },
    async (request) => {
      const q = parseQuery(request.query);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        const evaluated = (await evaluate(tx, ctx)).filter(
          (r) =>
            matchesStatus(r, q.status) &&
            matchesSearch(r, q.q) &&
            (!q.reason ||
              (r.eligibility.reasons as string[]).includes(q.reason) ||
              (r.eligibility.warnings as string[]).includes(q.reason)),
        );
        const page = paged(evaluated, q.page ?? 1);
        return {
          ...page,
          rows: page.rows.map((r) => ({
            leadId: r.row.leadId,
            email: r.row.email,
            name: r.row.fullName ?? ([r.row.firstName, r.row.lastName].filter(Boolean).join(' ') || null),
            company: r.row.company,
            sender: r.sender ? { id: r.sender.id, email: r.sender.email } : null,
            status: r.eligibility.status,
            reasons: r.eligibility.reasons,
            warnings: r.eligibility.warnings,
            steps: r.steps.map((s) => ({ step: s.step, state: s.state, fingerprint: s.fingerprint })),
          })),
        };
      });
    },
  );

  // -------------------------------------------------------------------------
  // Exact drafts, edits and decisions
  // -------------------------------------------------------------------------

  app.get<{ Params: DraftParams }>(
    `${one}/drafts/:leadId`,
    {
      preHandler: tools.requireSession,
      schema: { params: draftParams, response: { 200: json(draftView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        return draftFor(tx, access, await loadContext(tx, campaign), request.params.leadId);
      }),
  );

  app.post<{ Params: StepParams }>(
    `${one}/drafts/:leadId/:step/edit`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: { params: stepParams, body: jsonInput(editDraftRequest), response: { 200: json(draftView), ...errors } },
    },
    async (request) => {
      const input = editDraftRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.edit', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign);
        const ctx = await loadContext(tx, campaign);
        const [r] = await evaluate(tx, ctx, { leadIds: [request.params.leadId], only: true, duplicates: true });
        if (!r) throw new AppError('recipient_not_found', 'This person is not in the campaign.', 404);
        const s = r.steps.find((x) => x.step === request.params.step);
        if (!s) throw new AppError('step_not_planned', 'This step is not part of the campaign’s plan.', 422);
        if (s.fingerprint !== input.fingerprint) throw staleDraft();
        const label = STEP_LABELS[s.step];
        if (input.revert) {
          if (!s.edited) return draftFor(tx, access, ctx, r.row.leadId);
          const seq = await bumpChangeSeq(tx, campaign, access.userId);
          await insertEdit(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            leadId: r.row.leadId,
            step: s.step,
            subject: '',
            body: '',
            reverted: true,
            seq,
            userId: access.userId,
          });
          await campaignActivity(tx, request, access, campaign, 'draft.reverted', activityReason.draftReverted(label));
        } else {
          const subject = (input.subject ?? '').replace(/[\r\n]+/g, ' ').trim();
          const body = (input.body ?? '').replace(/\r\n?/g, '\n');
          if (!body.trim()) throw new AppError('body_required', 'Write the text of the message.', 422);
          if (s.step === 'initial' && !subject) throw new AppError('subject_required', 'Write a subject.', 422);
          const seq = await bumpChangeSeq(tx, campaign, access.userId);
          await insertEdit(tx, {
            workspaceId: access.workspaceId,
            campaignId: campaign.id,
            leadId: r.row.leadId,
            step: s.step,
            subject,
            body,
            reverted: false,
            seq,
            userId: access.userId,
            origin: input.origin === 'pasted' ? 'pasted' : 'manual',
          });
          await campaignActivity(tx, request, access, campaign, 'draft.edited', activityReason.draftEdited(label));
        }
        const fresh = await loadCampaign(tx, access, campaign.id);
        return draftFor(tx, access, await loadContext(tx, fresh), r.row.leadId);
      });
    },
  );

  app.post<{ Params: StepParams }>(
    `${one}/drafts/:leadId/:step/decision`,
    {
      preHandler: tools.requireSession,
      schema: { params: stepParams, body: jsonInput(decisionRequest), response: { 200: json(draftView), ...errors } },
    },
    async (request) => {
      const input = decisionRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.approve', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign);
        const ctx = await loadContext(tx, campaign);
        const [r] = await evaluate(tx, ctx, { leadIds: [request.params.leadId], only: true, duplicates: true });
        if (!r) throw new AppError('recipient_not_found', 'This person is not in the campaign.', 404);
        const s = r.steps.find((x) => x.step === request.params.step);
        if (!s) throw new AppError('step_not_planned', 'This step is not part of the campaign’s plan.', 422);
        if (s.fingerprint !== input.fingerprint) throw staleDraft();
        const note = cleanNote(input.note);
        if (input.decision === 'approved') {
          const problem = approvalCheck(ctx, r, s.step, 'single');
          if (problem) throw new AppError('cannot_approve', problem, 409);
        } else {
          if (!note || note.length < 3)
            throw new AppError('reason_required', 'Say why it is rejected, in a few words.', 422);
          if (s.state === 'needs_details' || s.state === 'not_allowed')
            throw new AppError('cannot_reject', 'Fix the draft first; an incomplete draft is not reviewed yet.', 409);
        }
        await insertDecisions(tx, access.workspaceId, campaign.id, access.userId, [
          {
            scope: 'message',
            decision: input.decision,
            mode: campaign.approvalMode,
            seq: campaign.changeSeq,
            revision: campaign.revision,
            fingerprint: s.fingerprint,
            leadId: r.row.leadId,
            step: s.step,
            senderEmail: r.sender?.email ?? '',
            recipientEmail: r.row.email,
            subject: s.subject,
            body: s.body,
            note,
          },
        ]);
        await campaignActivity(
          tx,
          request,
          access,
          campaign,
          input.decision === 'approved' ? 'approval.approved' : 'approval.rejected',
          input.decision === 'approved'
            ? activityReason.approved(
                STEP_LABELS[s.step],
                APPROVAL_MODE_TEXT[campaign.approvalMode].label.toLowerCase(),
              )
            : activityReason.rejected(STEP_LABELS[s.step]),
        );
        return draftFor(tx, access, ctx, r.row.leadId);
      });
    },
  );

  // "I reviewed this warning" for one exact version: a step's template, or one hand-edited draft.
  app.post<{ Params: CampaignParams }>(
    `${one}/acknowledgments`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: campaignParams,
        body: jsonInput(acknowledgeRequest),
        response: { 200: json(acknowledgedResponse), ...errors },
      },
    },
    async (request) => {
      const input = acknowledgeRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.approve', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign);
        const ctx = await loadContext(tx, campaign);
        let finding: { code: string; blocking: boolean } | undefined;
        if (input.leadId === null) {
          // Variant A's template or, with an A/B test, variant B's own template for the step.
          const a = ctx.templates.get(input.step);
          const b = ctx.variantTemplates.get(input.step);
          const t = a?.fingerprint === input.fingerprint ? a : b?.fingerprint === input.fingerprint ? b : undefined;
          if (!t) throw staleDraft();
          finding = t.findings.find((f) => f.code === input.code);
        } else {
          const [r] = await evaluate(tx, ctx, { leadIds: [input.leadId], only: true, duplicates: true });
          const s = r?.steps.find((x) => x.step === input.step);
          if (!r || !s) throw new AppError('recipient_not_found', 'This draft is not part of the campaign.', 404);
          if (!s.edited)
            throw new AppError(
              'not_edited',
              'This draft follows the template. Acknowledge the warning on the template.',
              422,
            );
          if (s.fingerprint !== input.fingerprint) throw staleDraft();
          finding = s.findings.find((f) => f.code === input.code);
        }
        if (!finding) throw new AppError('no_such_warning', 'This version has no such warning any more.', 409);
        if (finding.blocking)
          throw new AppError(
            'not_acknowledgeable',
            'This is a plain-text rule, not a warning. It cannot be acknowledged; change the text instead.',
            422,
          );
        const added = await insertAcknowledgment(tx, {
          workspaceId: access.workspaceId,
          campaignId: campaign.id,
          step: input.step,
          leadId: input.leadId,
          fingerprint: input.fingerprint,
          code: input.code,
          userId: access.userId,
        });
        if (added) {
          const label = finding.code in LABELS ? (LABELS[finding.code] ?? finding.code) : finding.code;
          await campaignActivity(
            tx,
            request,
            access,
            campaign,
            'warning.acknowledged',
            activityReason.warningAcknowledged(label, STEP_LABELS[input.step].toLowerCase()),
          );
        }
        return { acknowledged: true };
      });
    },
  );

  // The review queue: drafts by state, for individual review and batch selection.
  app.get<{ Params: CampaignParams; Querystring: Record<string, string> }>(
    `${one}/approval-queue`,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(approvalQueue), ...errors } },
    },
    async (request) => {
      const q = parseQuery(request.query);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        const evaluated = (await evaluate(tx, ctx)).filter((r) => r.eligibility.status !== 'blocked');
        const counts = {
          awaiting: 0,
          needsAcknowledgment: 0,
          approved: 0,
          rejected: 0,
          needsDetails: 0,
          notAllowed: 0,
        };
        const key: Record<DraftApprovalState, keyof typeof counts> = {
          awaiting: 'awaiting',
          needs_acknowledgment: 'needsAcknowledgment',
          approved: 'approved',
          rejected: 'rejected',
          needs_details: 'needsDetails',
          not_allowed: 'notAllowed',
        };
        const wanted = q.state ?? 'awaiting';
        const rows: z.infer<typeof approvalQueue>['rows'] = [];
        for (const r of evaluated) {
          if (!matchesSearch(r, q.q)) continue;
          for (const s of r.steps) {
            counts[key[s.state]] += 1;
            if (q.step && s.step !== q.step) continue;
            if (wanted !== 'all' && s.state !== wanted) continue;
            rows.push({
              leadId: r.row.leadId,
              email: r.row.email,
              name: r.row.fullName ?? ([r.row.firstName, r.row.lastName].filter(Boolean).join(' ') || null),
              step: s.step,
              fingerprint: s.fingerprint,
              subject: s.subject,
              preview: s.body.replace(/\s+/g, ' ').slice(0, 160),
              senderEmail: r.sender?.email ?? null,
              state: s.state,
              edited: s.edited,
            });
          }
        }
        return { mode: campaign.approvalMode, revision: campaign.revision, counts, ...paged(rows, q.page ?? 1) };
      });
    },
  );

  // Batch approval: exactly the selected versions. A changed draft in the selection rejects the whole request.
  app.post<{ Params: CampaignParams }>(
    `${one}/batch-approvals`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 131072,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        params: campaignParams,
        body: jsonInput(batchApprovalRequest),
        response: { 200: json(batchApprovalResult), ...errors },
      },
    },
    async (request) => {
      const input = batchApprovalRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.approve', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign);
        if (campaign.approvalMode !== 'batch')
          throw new AppError(
            'mode_mismatch',
            `This campaign uses ${APPROVAL_MODE_TEXT[campaign.approvalMode].label.toLowerCase()}. Batch approval is not available for it.`,
            409,
          );
        const ctx = await loadContext(tx, campaign);
        const all = await evaluate(tx, ctx);
        const byLead = new Map(all.map((r) => [r.row.leadId, r]));
        const order = ['initial', 'follow_up_1', 'follow_up_2'];
        const items = [...new Map(input.items.map((i) => [`${i.leadId}|${i.step}`, i])).values()].sort(
          (a, b) => order.indexOf(a.step) - order.indexOf(b.step),
        );
        const approvedHere = new Set<string>();
        let stale = 0;
        let refused = 0;
        let firstProblem: string | null = null;
        const decisions = [];
        const batchId = randomUUID();
        for (const item of items) {
          const r = byLead.get(item.leadId);
          const s = r?.steps.find((x) => x.step === item.step);
          if (!r || !s || s.fingerprint !== item.fingerprint) {
            stale += 1;
            continue;
          }
          const problem = approvalCheck(ctx, r, s.step, 'batch', approvedHere);
          if (problem) {
            refused += 1;
            firstProblem ??= problem;
            continue;
          }
          approvedHere.add(`${r.row.leadId}|${s.step}`);
          decisions.push({
            scope: 'message' as const,
            decision: 'approved' as const,
            mode: campaign.approvalMode,
            seq: campaign.changeSeq,
            revision: campaign.revision,
            fingerprint: s.fingerprint,
            leadId: r.row.leadId,
            step: s.step,
            batchId,
            senderEmail: r.sender?.email ?? '',
            recipientEmail: r.row.email,
            subject: s.subject,
            body: s.body,
          });
        }
        if (stale > 0)
          throw new AppError(
            'stale_selection',
            `${stale.toLocaleString('en')} of the selected drafts changed or left the campaign after the list was loaded. Nothing was approved; reload and review the selection again.`,
            409,
          );
        if (refused > 0)
          throw new AppError(
            'cannot_approve',
            `${refused.toLocaleString('en')} of the selected drafts cannot be approved: ${firstProblem ?? ''} Nothing was approved.`,
            409,
          );
        await insertDecisions(tx, access.workspaceId, campaign.id, access.userId, decisions);
        let awaitingLeft = 0;
        for (const r of all) {
          if (r.eligibility.status === 'blocked') continue;
          for (const s of r.steps)
            if ((s.state === 'awaiting' || s.state === 'rejected') && !approvedHere.has(`${r.row.leadId}|${s.step}`))
              awaitingLeft += 1;
        }
        await campaignActivity(
          tx,
          request,
          access,
          campaign,
          'approval.batch_approved',
          activityReason.batchApproved(decisions.length, awaitingLeft),
        );
        return { approved: decisions.length, excluded: awaitingLeft, remaining: awaitingLeft, batchId };
      });
    },
  );

  // -------------------------------------------------------------------------
  // Campaign approval of the frozen plan
  // -------------------------------------------------------------------------

  app.get<{ Params: CampaignParams }>(
    `${one}/plan`,
    {
      preHandler: tools.requireSession,
      schema: { params: campaignParams, response: { 200: json(planView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        return planFor(ctx, await evaluate(tx, ctx), await sentSteps(tx, access.workspaceId, campaign.id));
      }),
  );

  app.post<{ Params: CampaignParams }>(
    `${one}/plan-approval`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: campaignParams,
        body: jsonInput(planApprovalRequest),
        response: { 200: json(planView), ...errors },
      },
    },
    async (request) => {
      const input = planApprovalRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.approve', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId, true);
        requireDraftCampaign(campaign);
        const ctx = await loadContext(tx, campaign);
        if (input.revision !== campaign.revision || input.fingerprint !== ctx.planFingerprint)
          throw new AppError(
            'stale_plan',
            'The plan changed after you opened it. Reload and review the current plan; nothing was approved.',
            409,
          );
        const evaluated = await evaluate(tx, ctx);
        const sent = await sentSteps(tx, access.workspaceId, campaign.id);
        const plan = planFor(ctx, evaluated, sent);
        if (!plan.approvable)
          throw new AppError('cannot_approve', plan.blockers[0] ?? 'This plan is already approved.', 409);
        const [decisionId] = await insertDecisions(tx, access.workspaceId, campaign.id, access.userId, [
          {
            scope: 'plan',
            decision: 'approved',
            mode: 'campaign',
            seq: campaign.changeSeq,
            revision: campaign.revision,
            fingerprint: ctx.planFingerprint,
            audienceCount: evaluated.length,
          },
        ]);
        await insertPlanDrafts(
          tx,
          access.workspaceId,
          campaign.id,
          decisionId ?? '',
          evaluated.flatMap((r) =>
            r.steps.map((s) => ({ leadId: r.row.leadId, step: s.step, fingerprint: s.fingerprint })),
          ),
        );
        await campaignActivity(
          tx,
          request,
          access,
          campaign,
          'approval.plan_approved',
          activityReason.planApproved(campaign.revision, evaluated.length),
        );
        const after = await loadContext(tx, campaign);
        return planFor(after, await evaluate(tx, after), sent);
      });
    },
  );

  // -------------------------------------------------------------------------
  // Permission evidence
  // -------------------------------------------------------------------------

  app.post<{ Params: CampaignParams }>(
    `${one}/permissions`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: {
        params: campaignParams,
        body: jsonInput(recordPermissionRequest),
        response: { 200: json(recordPermissionResult), ...errors },
      },
    },
    async (request) => {
      const input = recordPermissionRequest.parse(request.body);
      const reference = cleanNote(input.reference);
      if (!reference || reference.length < 3)
        throw new AppError('reference_required', 'Say where the evidence is kept, in a few words.', 422);
      if (!input.allMissing && !input.leadIds?.length)
        throw new AppError('nobody_selected', 'Choose the people the evidence applies to.', 422);
      if (input.allMissing && input.reinstateWithdrawn)
        throw new AppError(
          'invalid_request',
          'Record permission again after a withdrawal one person at a time, not for everyone at once.',
          422,
        );
      return tools.inWorkspace(request, request.params.workspaceId, 'permissions.record', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const rows = await campaignRecipients(
          tx,
          access.workspaceId,
          campaign.id,
          input.allMissing ? {} : { leadIds: input.leadIds ?? [] },
        );
        let targets: RecipientRow[];
        let skippedWithdrawn = 0;
        if (input.allMissing) {
          const found = permissionTargets(rows);
          if (input.audienceDigest !== found.digest)
            throw new AppError(
              'audience_changed',
              'The people without permission evidence changed after you looked. Review them again; nothing was recorded.',
              409,
            );
          targets = found.people;
          skippedWithdrawn = found.withdrawn;
        } else {
          targets = rows.filter((r) => r.permission !== 'valid' && !r.suppressed && !r.archived);
          if (!input.reinstateWithdrawn && targets.some((r) => r.permissionWithdrawn))
            throw new AppError(
              'permission_withdrawn',
              'Permission for this person was withdrawn earlier. Recording it again needs its own explicit confirmation.',
              409,
            );
        }
        const reviewOn = addDays(todayUtc(), PERMISSION_REVIEW_DAYS);
        for (const r of targets.filter((t) => t.permission === 'expired'))
          await withdrawPermission(tx, {
            workspaceId: access.workspaceId,
            hash: r.emailHash,
            userId: access.userId,
            note: 'Replaced by newer evidence after its review date.',
          });
        const recorded = await recordPermissions(tx, {
          workspaceId: access.workspaceId,
          emailHashes: targets.map((r) => r.emailHash),
          basis: input.basis,
          reference,
          reviewOn,
          userId: access.userId,
        });
        if (recorded > 0)
          await campaignActivity(
            tx,
            request,
            access,
            campaign,
            'permission.recorded',
            activityReason.permissionRecorded(recorded, PERMISSION_BASIS_TEXT[input.basis].label.toLowerCase()),
          );
        return { recorded, alreadyRecorded: rows.length - targets.length - skippedWithdrawn, skippedWithdrawn };
      });
    },
  );

  app.post<{ Params: DraftParams }>(
    `${one}/drafts/:leadId/permission/withdraw`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: draftParams,
        body: jsonInput(z.object({ note: z.string().min(1).max(300) })),
        response: { 200: json(draftView), ...errors },
      },
    },
    async (request) => {
      const note = cleanNote((request.body as { note: string }).note);
      if (!note || note.length < 3) throw new AppError('reason_required', 'Say why, in a few words.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'permissions.record', async (tx, access) => {
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const [r] = await campaignRecipients(tx, access.workspaceId, campaign.id, { leadIds: [request.params.leadId] });
        if (!r) throw new AppError('recipient_not_found', 'This person is not in the campaign.', 404);
        if (
          await withdrawPermission(tx, {
            workspaceId: access.workspaceId,
            hash: r.emailHash,
            userId: access.userId,
            note,
          })
        )
          await campaignActivity(
            tx,
            request,
            access,
            campaign,
            'permission.withdrawn',
            activityReason.permissionWithdrawn(),
          );
        return draftFor(tx, access, await loadContext(tx, campaign), r.leadId);
      });
    },
  );

  // -------------------------------------------------------------------------
  // Simulation: read-only, enforced by the database
  // -------------------------------------------------------------------------

  app.post<{ Params: CampaignParams }>(
    `${one}/simulate`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: campaignParams,
        body: jsonInput(simulateRequest),
        response: { 200: json(simulationResult), ...errors },
      },
    },
    async (request) => {
      const input = simulateRequest.parse(request.body ?? {});
      const scope = input.scope ?? 'eligible';
      return tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        // From here on the transaction cannot write anything: no job, reservation, counter or record.
        await readOnlyFromHere(tx);
        const campaign = await loadCampaign(tx, access, request.params.campaignId);
        const ctx = await loadContext(tx, campaign);
        const evaluated = await evaluate(tx, ctx);
        // The simulation meets the workspace's global limits too (reads only).
        const limits = {
          workspaceDaily: await workspaceDailyLimit(tx, access.workspaceId),
          globalLimits: await globalLimitsForMailboxes(
            tx,
            access.workspaceId,
            ctx.senderIds.map((id, i) => ({
              id,
              email: ctx.senders[i]?.email ?? '',
              domain: ctx.senders[i]?.domain ?? '',
            })),
          ),
        };
        return simulate(ctx, evaluated, scope, outbound, limits, input.planning);
      });
    },
  );

  // Every campaign's approval work at a glance.
  app.get<{ Params: { workspaceId: string }; Querystring: { campaign?: string } }>(
    `${API_PREFIX}/workspaces/:workspaceId/approvals`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(approvalsOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const out = [];
        const all = await listCampaigns(tx, access.workspaceId, false);
        // The most recent campaigns, and the one asked for when it is older than those.
        const shown = all.slice(0, 20);
        const asked = all.find((c) => c.id === request.query.campaign);
        if (asked && !shown.includes(asked)) shown.push(asked);
        for (const campaign of shown) {
          const ctx = await loadContext(tx, campaign);
          const evaluated = (await evaluate(tx, ctx)).filter((r) => r.eligibility.status !== 'blocked');
          let awaiting = 0;
          let needsAck = 0;
          let approved = 0;
          for (const r of evaluated)
            for (const s of r.steps) {
              if (s.state === 'awaiting') awaiting += 1;
              else if (s.state === 'needs_acknowledgment') needsAck += 1;
              else if (s.state === 'approved') approved += 1;
            }
          out.push({
            id: campaign.id,
            name: campaign.name,
            approvalMode: campaign.approvalMode,
            revision: campaign.revision,
            audienceCount: campaign.audienceCount,
            awaiting,
            needsAcknowledgment: needsAck,
            approved,
            planApproved: campaign.approvalMode === 'campaign' ? ctx.approval.planApproved : null,
          });
        }
        return { campaigns: out };
      }),
  );
}

const LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(QUALITY_TEXT).map(([code, text]) => [code, text.label]),
);

/** The forecast for eligible people with complete drafts (or only fully approved ones). Pure; nothing is written. */
export function simulate(
  ctx: CampaignContext,
  evaluated: EvaluatedRecipient[],
  scope: 'eligible' | 'approved',
  outbound: OutboundMode = 'off',
  limits?: { workspaceDaily: number; globalLimits: GlobalForecastLimits },
  assumed?: PlanningCapacity,
): SimulationResult {
  const usable = (r: EvaluatedRecipient) =>
    r.eligibility.status === 'eligible' &&
    r.steps.every((s) => s.state !== 'needs_details' && s.state !== 'not_allowed' && s.state !== 'rejected') &&
    (scope === 'eligible' || fullyApproved(r));
  const included = evaluated.filter(usable);
  // With no mailbox connected, people are shared between assumed mailboxes on one assumed domain. The
  // campaign's own limits still apply: an assumption can lower the daily number, never raise it.
  const planning = ctx.planning
    ? (assumed ?? { mailboxes: 1, perMailboxDaily: ctx.settings.limits.mailboxDaily })
    : null;
  const mailboxes = planning
    ? Array.from({ length: planning.mailboxes }, (_, i) => ({
        id: `planning-${String(i + 1)}`,
        email: `Assumed mailbox ${String(i + 1)}`,
        domain: 'assumed domain',
      }))
    : ctx.senderIds.map((id, i) => {
        const m = ctx.senders[i] ?? null;
        return { id, email: m?.email ?? 'Removed mailbox', domain: m?.domain ?? 'unknown' };
      });
  const forecast = forecastCampaign({
    settings: planning
      ? {
          ...ctx.settings,
          limits: {
            ...ctx.settings.limits,
            mailboxDaily: Math.min(ctx.settings.limits.mailboxDaily, planning.perMailboxDaily),
          },
        }
      : ctx.settings,
    recipients: included.map((r, i) => ({
      mailbox: planning ? i % planning.mailboxes : r.senderIndex,
      company: r.row.personal ? null : r.row.companyGroup,
    })),
    mailboxes,
    now: Date.now(),
    ...(limits ?? {}),
  });
  const realReasons: string[] = [sendingExplanation(outbound)];
  if (planning)
    realReasons.push('No mailbox is connected. Connect an eligible mailbox and approve the drafts again to send.');
  if (ctx.senders.some((m) => m && !m.canSend))
    realReasons.push('Some selected mailboxes have read-only access. An owner can choose Allow sending first.');
  if (ctx.senders.some((m) => m?.simulated))
    realReasons.push('Some selected mailboxes are local simulations, not real accounts.');
  return {
    simulated: true,
    generatedAt: new Date().toISOString(),
    scope,
    timeZone: ctx.settings.schedule.timeZone,
    audience: {
      unique: evaluated.length,
      eligible: evaluated.filter((r) => r.eligibility.status === 'eligible').length,
      held: evaluated.filter((r) => r.eligibility.status === 'held').length,
      blocked: evaluated.filter((r) => r.eligibility.status === 'blocked').length,
      awaitingApproval: evaluated.filter(
        (r) =>
          r.eligibility.status !== 'blocked' && !fullyApproved(r) && r.steps.every((s) => s.state !== 'needs_details'),
      ).length,
      approved: evaluated.filter((r) => r.eligibility.status !== 'blocked' && fullyApproved(r)).length,
      missingDetails: evaluated.filter(
        (r) => r.eligibility.status !== 'blocked' && r.steps.some((s) => s.state === 'needs_details'),
      ).length,
      included: included.length,
    },
    forecast: {
      ...forecast,
      nextEligibleAt: forecast.nextEligibleAt === null ? null : new Date(forecast.nextEligibleAt).toISOString(),
      unfitted: forecast.unfittedRecipients
        .slice(0, 50)
        .map((i) => included[i])
        .filter((r): r is EvaluatedRecipient => r !== undefined)
        .map((r) => ({ leadId: r.row.leadId, email: r.row.email })),
      limiting: forecast.limiting.map((l) => ({ ...l, text: LIMITING_TEXT[l.factor] })),
    },
    realReadiness: {
      ready: outbound !== 'off' && ctx.senders.some((m) => m?.canSend && m.status === 'connected'),
      reasons: realReasons,
    },
    planning,
    effects: { emailsSent: 0, jobsCreated: 0, capacityReserved: 0, aiUnitsUsed: 0, countersChanged: 0 },
  };
}
