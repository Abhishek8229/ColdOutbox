import { z } from 'zod';
import {
  API_PREFIX,
  composeCancelRequest,
  composeDraft,
  composeDraftCreate,
  composeDraftList,
  composeDraftUpdate,
  composeEditRequest,
  composeOverview,
  composePreview,
  composePreviewRequest,
  composeRescheduleRequest,
  composeResult,
  composeSendRequest,
  errorBody,
  manualEmail,
  manualEmailList,
  manualRecipientLeadRequest,
  manualRecipientList,
  recipientCheck,
  recipientCheckRequest,
  type Allowance,
  type ComposeContentInput,
  type ComposePreview,
  type ComposeScheduleInput,
  type RecipientCheck,
} from '@coldoutbox/contracts';
import {
  DISPATCH_REASON_TEXT,
  INTENT_STATUS_TEXT,
  MANUAL_STATUS_TEXT,
  OPT_OUT_FOOTER,
  PERMISSION_BASIS_TEXT,
  PERMISSION_REVIEW_DAYS,
  QUALITY_TEXT,
  REPLY_STYLE_SUBJECT,
  activityReason,
  addDays,
  cleanNote,
  needsContactBasis,
  todayUtc,
  can,
  composeBody,
  composeProblems,
  composeRecipient,
  parseEmail,
  externalEffectsPaused,
  isValidTimeZone,
  limitNotChosenText,
  scheduleInstant,
  type IntentStatus,
  type PermissionBasis,
  type ActivityAction,
} from '@coldoutbox/core';
import {
  armIntent,
  confirmCompose,
  countWorkspaceLeads,
  createManualLead,
  createComposeDraft,
  deleteComposeDraft,
  foreignReference,
  emailHash,
  getCompose,
  getIntent,
  getOperationState,
  getSendingState,
  hasChosenLimit,
  insertIntents,
  intentByOperation,
  listComposeDrafts,
  listManualEmails,
  lastSignature,
  lockReservations,
  mailboxConnectors,
  mailboxForSending,
  manualAttribution,
  manualContactBasis,
  manualFingerprint,
  manualRecipients,
  readableMailboxIds,
  recentContactReservation,
  recipientHistory,
  followUpTimes,
  recipientRestriction,
  recordActivity,
  recordPermissions,
  renderManual,
  rescheduleIntent,
  setIntentState,
  updateComposeDraft,
  updateManualIntent,
  withdrawPermission,
  type ComposeRow,
  type ManualEmailRow,
  type RecipientContact,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import { sendingExplanation, type OutboundMode } from './campaign-routes.ts';
import { limitsContext, type LimitsContext } from './sending-activity-routes.ts';
import { leadQuotaReached } from './limits.ts';
import { reasonText } from './sending-routes.ts';
import { permissionDenied, type SessionTools, type WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * Compose: one manually written email to one person, without a campaign. The API saves drafts and
 * records a confirmed email as a send intent of kind 'manual'; it never submits mail. The worker
 * repeats every check (stop, mailbox, permission, do-not-contact, bounces, holds, the exact confirmed
 * text, global limits, the one-per-person-per-day rule and mailbox spacing) immediately before it
 * submits, in the same reservation transaction as campaign messages.
 *
 * Duplicates: one composed email links to at most one intent (unique link, operation key
 * `compose:<id>`, the draft row locked while confirming), so a double click, a retry or a refresh
 * returns the first confirmation. Edits and cancellations take the workspace's reservation lock and
 * the intent row, the same order the worker uses, and are refused once the worker has started.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };
const idParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, composeId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'composeId'],
};
type IdParams = { workspaceId: string; composeId: string };
const actor = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';
const OPEN: readonly IntentStatus[] = ['scheduled', 'held'];

const notFound = () =>
  new AppError('compose_not_found', 'This email does not exist, or it is not yours to change.', 404);

const RESTRICTION_TEXT: Record<string, string> = {
  do_not_contact: DISPATCH_REASON_TEXT.do_not_contact,
  recipient_bounced: DISPATCH_REASON_TEXT.recipient_bounced,
  prior_refusal: DISPATCH_REASON_TEXT.prior_refusal,
  recipient_hold: DISPATCH_REASON_TEXT.recipient_hold,
  company_hold: DISPATCH_REASON_TEXT.company_hold,
};

const PRIOR_TEXT: Record<string, string> = {
  contacted: 'Imported history: contacted before',
  replied: 'Imported history: replied before',
  interested: 'Imported history: interested',
  bounced: 'Imported history: bounced',
  not_interested: 'Imported history: not interested',
  unclear: 'Imported history: unclear',
};

const STEP_LABEL = { initial: 'Initial email', follow_up_1: 'Follow-up 1', follow_up_2: 'Follow-up 2' } as const;

function contactLabel(c: RecipientContact): string {
  if (c.kind === 'manual') return 'Manual email';
  if (c.kind === 'reply') return 'Manual reply';
  return c.step ? STEP_LABEL[c.step] : 'Campaign email';
}

/** "today", "yesterday", "4 days ago", "3 hours ago". */
function ago(at: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(at));
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return 'less than an hour ago';
  if (hours < 24) return `${String(hours)} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'yesterday' : `${String(days)} days ago`;
}

function whenText(at: number, zone: string): string {
  return `${new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: zone,
  }).format(new Date(at))} (${zone})`;
}

function cleanContent(c: ComposeContentInput): ComposeContentInput {
  return {
    mailboxId: c.mailboxId,
    recipient: c.recipient.trim(),
    subject: c.subject.replace(/\r\n?/g, '\n'),
    body: c.body.replace(/\r\n?/g, '\n'),
    signature: c.signature.replace(/\r\n?/g, '\n'),
  };
}

// ---------------------------------------------------------------------------
// Mailboxes and capacity
// ---------------------------------------------------------------------------

interface MailboxFacts {
  id: string;
  email: string;
  displayName: string | null;
  domain: string;
  provider: 'google' | 'microsoft';
  status: string;
  simulated: boolean;
  problem: string | null;
}

async function mailboxFacts(
  tx: Transaction,
  access: WorkspaceAccess,
  outbound: OutboundMode,
  ctx: LimitsContext,
): Promise<MailboxFacts[]> {
  const readable = new Set(await readableMailboxIds(tx, access.workspaceId, access.userId));
  const connectors = await mailboxConnectors(tx, access.workspaceId);
  const out: MailboxFacts[] = [];
  for (const identity of ctx.mailboxes) {
    if (!identity.mailboxId) continue;
    const m = await mailboxForSending(tx, access.workspaceId, identity.mailboxId);
    if (!m) continue;
    let problem: string | null = null;
    if (m.status !== 'connected')
      problem = 'Disconnected or needs reconnecting. An owner can reconnect it in Mailboxes.';
    else if (!m.canSend) problem = 'Connected without send permission. An owner can allow sending in Mailboxes.';
    else if (m.held) problem = 'On hold, for example after a provider restriction. See Protection.';
    else if (m.domainHeld) problem = 'Its sending domain is on hold. See Protection.';
    else if (!readable.has(m.id))
      // Access to a mailbox is per person (mailbox_access), as for the Inbox; a role alone never grants it.
      problem =
        connectors.get(m.id) === access.userId
          ? 'You connected this mailbox but have no access record for it. Give yourself access under Mailboxes.'
          : 'You do not have access to this mailbox. The person who connected it can give you access under Mailboxes.';
    else if (outbound !== 'off' && m.simulated !== (outbound === 'simulated'))
      problem = m.simulated
        ? 'It was made by the local test simulator. Remove it and connect a real mailbox.'
        : 'It does not match this server’s sending mode.';
    else if (outbound === 'live' && !(await hasChosenLimit(tx, access.workspaceId, m.email, identity.domain)))
      problem = limitNotChosenText([m.email]);
    out.push({
      id: m.id,
      email: m.email,
      displayName: m.displayName,
      domain: identity.domain,
      provider: m.provider,
      status: m.status,
      simulated: m.simulated,
      problem,
    });
  }
  return out.sort((a, b) => a.domain.localeCompare(b.domain) || a.email.localeCompare(b.email));
}

function capacityOf(ctx: LimitsContext, mailbox: { email: string; domain: string }) {
  const box = ctx.mailboxAllowance(mailbox.email.toLowerCase());
  const domain = ctx.domainAllowance(mailbox.domain.toLowerCase());
  const workspace = ctx.workspace;
  const all: Allowance[] = [box, domain, workspace];
  const effective = Math.min(...all.map((a) => a.remaining));
  let nextFreeAt: string | null = null;
  if (effective === 0) {
    const full = all.filter((a) => a.remaining === 0);
    // Calculable only when every full scope frees up by itself (a limit of 0 never does).
    if (full.every((a) => a.nextFreeAt))
      nextFreeAt = full.map((a) => a.nextFreeAt ?? '').sort((a, b) => b.localeCompare(a))[0] ?? null;
  }
  return { mailbox: box, domain, workspace, effective, nextFreeAt };
}

/** Why nothing can be sent right now in this workspace, or null. */
async function workspaceBlocker(tx: Transaction, workspaceId: string, outbound: OutboundMode): Promise<string | null> {
  if (outbound === 'off') return sendingExplanation(outbound);
  const state = await getSendingState(tx, workspaceId);
  if (state.stoppedAt) return 'The emergency stop is on for this workspace. Resume sending first.';
  if (externalEffectsPaused(await getOperationState(tx, workspaceId)))
    return 'Sending is paused on this server for maintenance or a review. Try again later.';
  return null;
}

// ---------------------------------------------------------------------------
// Recipient history
// ---------------------------------------------------------------------------

interface Viewer {
  readable: ReadonlySet<string>;
  can: { leads: boolean; campaigns: boolean; inbox: boolean };
}

async function viewerOf(tx: Transaction, access: WorkspaceAccess): Promise<Viewer> {
  return {
    readable: new Set(await readableMailboxIds(tx, access.workspaceId, access.userId)),
    can: {
      leads: can(access.role, 'leads.view'),
      campaigns: can(access.role, 'campaigns.view'),
      inbox: can(access.role, 'inbox.read'),
    },
  };
}

function contactView(c: RecipientContact & { atEstimated?: boolean }, viewer: Viewer) {
  return {
    kind: c.kind,
    label: contactLabel(c),
    status: c.status,
    statusText: INTENT_STATUS_TEXT[c.status],
    at: c.at,
    atEstimated: c.atEstimated ?? false,
    sender: c.senderEmail,
    campaignId: viewer.can.campaigns ? c.campaignId : null,
    campaignName: c.campaignName,
    conversationId: viewer.can.inbox && viewer.readable.has(c.mailboxId) ? c.conversationId : null,
    composeId: c.composeId,
  };
}

/**
 * Planned messages with the time each may be shown with, soonest first. A held or waiting step has none, and a
 * follow-up stored before its delay has passed shows the earliest it may go instead.
 */
async function plannedTimes(tx: Transaction, workspaceId: string, planned: RecipientContact[]) {
  const times = await followUpTimes(tx, workspaceId, { intentIds: planned.map((c) => c.intentId) });
  const order = (at: string | null) => (at ? Date.parse(at) : Number.MAX_SAFE_INTEGER);
  return planned
    .map((c) => {
      const corrected = times.get(c.intentId);
      const at = c.status !== 'scheduled' ? null : corrected === undefined ? c.at : corrected;
      return { ...c, at, atEstimated: c.status === 'scheduled' && typeof corrected === 'string' };
    })
    .sort((a, b) => order(a.at) - order(b.at));
}

const SUPPRESSION_TEXT: Record<string, string> = {
  recipient_request: 'This person opted out. ColdOutbox does not write to them again.',
  delivery_failure: 'An earlier message to this address failed permanently, so it is on the do-not-contact list.',
  imported_refusal: 'Imported history says this person refused contact, so they are on the do-not-contact list.',
};

function campaignState(c: { status: 'draft' | 'archived'; runState: string }) {
  if (c.status === 'archived' || c.runState === 'completed' || c.runState === 'cancelled')
    return { state: 'finished' as const, stateText: c.status === 'archived' ? 'Archived' : 'Finished' };
  if (c.runState === 'running') return { state: 'active' as const, stateText: 'Active' };
  if (c.runState === 'paused') return { state: 'paused' as const, stateText: 'Paused' };
  return { state: 'draft' as const, stateText: 'Draft, not launched' };
}

/**
 * Everything the workspace knows about one address, by its normalized key and hash: the lead, campaign
 * membership, what was sent and planned, replies, imported history and any rule that forbids writing.
 * Links are filled in only for what the person may open. Never creates anything.
 */
async function checkRecipient(
  tx: Transaction,
  access: WorkspaceAccess,
  raw: string,
  excludeIntentId: string | null,
): Promise<RecipientCheck> {
  const viewer = await viewerOf(tx, access);
  const parsed = composeRecipient(raw);
  const empty = {
    otherContact: false,
    restriction: null,
    lastContact: null,
    contactCount: 0,
    replied: null,
    planned: [],
    recent: [],
    lead: null,
    campaigns: [],
    can: viewer.can,
  };
  if (!parsed.ok) return { valid: false, problem: parsed.text, email: null, ...empty };
  const hash = emailHash(access.workspaceId, parsed.key);
  const restriction = await recipientRestriction(tx, access.workspaceId, hash, parsed.key);
  const h = await recipientHistory(tx, access.workspaceId, hash);
  // Who wrote, when and whether they answered are shown only for mailboxes this person may read. Activity from
  // other mailboxes is reported as a single warning, so duplicate approaches are still caught without naming
  // another mailbox, time or reply.
  const mine = (c: { mailboxId: string }) => viewer.readable.has(c.mailboxId);
  const all = [...h.contacted, ...h.planned].filter((c) => c.intentId !== excludeIntentId);
  const otherContact = all.some((c) => !mine(c)) || (h.replied !== null && !mine(h.replied));
  const contacted = h.contacted.filter((c) => c.intentId !== excludeIntentId && mine(c));
  const planned = await plannedTimes(
    tx,
    access.workspaceId,
    h.planned.filter((c) => c.intentId !== excludeIntentId && mine(c)),
  );
  const replied = h.replied && mine(h.replied) ? h.replied : null;
  const last = contacted[0];
  const restrictionText =
    restriction === 'do_not_contact' && h.suppression
      ? (SUPPRESSION_TEXT[h.suppression] ?? RESTRICTION_TEXT.do_not_contact)
      : restriction
        ? (RESTRICTION_TEXT[restriction] ?? restriction)
        : null;
  return {
    valid: true,
    problem: null,
    email: parsed.email,
    restriction: restriction && restrictionText ? { code: restriction, text: restrictionText } : null,
    lastContact: last ? contactView(last, viewer) : null,
    contactCount: contacted.length,
    replied: replied ? { at: replied.at, conversationId: viewer.can.inbox ? replied.conversationId : null } : null,
    otherContact,
    planned: planned.slice(0, 5).map((c) => contactView(c, viewer)),
    recent: contacted.slice(0, 5).map((c) => contactView(c, viewer)),
    lead: h.lead
      ? {
          id: h.lead.id,
          name: h.lead.name,
          title: h.lead.title,
          company: h.lead.company,
          archived: h.lead.archived,
          priorState: h.lead.priorState,
          priorStateText: PRIOR_TEXT[h.lead.priorState] ?? null,
          priorLastContactOn: h.lead.priorLastContactOn,
        }
      : null,
    campaigns: h.campaigns.map((m) => ({
      id: m.id,
      name: m.name,
      // Counted from the messages this person may see.
      sent: contacted.filter((c) => c.campaignId === m.id).length,
      ...campaignState(m),
    })),
    can: viewer.can,
  };
}
// ---------------------------------------------------------------------------
// The preview: the exact message and every check, shared by preview and confirmation
// ---------------------------------------------------------------------------

interface Prepared {
  view: ComposePreview;
  mailbox: { id: string; email: string; domain: string; simulated: boolean } | null;
  recipient: { email: string; key: string; hash: string } | null;
  body: string;
  dueAt: number | null;
}

async function prepare(
  tx: Transaction,
  access: WorkspaceAccess,
  outbound: OutboundMode,
  input: { content: ComposeContentInput; schedule: ComposeScheduleInput | null; excludeIntentId: string | null },
  now: number,
): Promise<Prepared> {
  const content = cleanContent(input.content);
  const blockers: ComposePreview['blockers'] = composeProblems(content).map((p) => ({
    field: p.field,
    text: p.text,
  }));
  const warnings: ComposePreview['warnings'] = [];
  const ctx = await limitsContext(tx, access.workspaceId);
  const zone = ctx.zone;
  const general = await workspaceBlocker(tx, access.workspaceId, outbound);
  if (general) blockers.unshift({ field: null, text: general });
  if (!can(access.role, 'compose.send')) blockers.unshift({ field: null, text: 'Your role cannot send email.' });

  let mailbox: Prepared['mailbox'] = null;
  let fromName: string | null = null;
  if (content.mailboxId) {
    const facts = (await mailboxFacts(tx, access, outbound, ctx)).find((m) => m.id === content.mailboxId);
    if (!facts) blockers.push({ field: 'mailbox', text: 'This mailbox is not available in this workspace.' });
    else {
      if (facts.problem) blockers.push({ field: 'mailbox', text: facts.problem });
      mailbox = { id: facts.id, email: facts.email, domain: facts.domain, simulated: facts.simulated };
      fromName = facts.displayName;
    }
  }

  let recipient: Prepared['recipient'] = null;
  let contactBasis: ComposePreview['contactBasis'] = null;
  const to = composeRecipient(content.recipient);
  if (to.ok) {
    const hash = emailHash(access.workspaceId, to.key);
    recipient = { email: to.email, key: to.key, hash };
    const check = await checkRecipient(tx, access, to.email, input.excludeIntentId);
    const state = await manualContactBasis(tx, access.workspaceId, hash, to.key);
    contactBasis = { state, required: needsContactBasis(state) };
    if (check.restriction) blockers.push({ field: 'recipient', text: check.restriction.text });
    const names = (list: typeof check.campaigns) => list.map((x) => `“${x.name}”`).join(', ');
    const outreach = check.campaigns.filter((x) => x.state === 'active' || x.state === 'paused');
    const drafts = check.campaigns.filter((x) => x.state === 'draft');
    if (check.lead)
      warnings.push({
        code: 'lead',
        tone: 'info',
        text: `Already in Leads${check.lead.name ? ` as ${check.lead.name}` : ''}${check.lead.archived ? ' (archived)' : ''}.`,
      });
    if (outreach.length > 0)
      warnings.push({
        code: 'campaign_active',
        tone: 'warn',
        text: `In ${outreach.length === 1 ? 'an active campaign' : 'active campaigns'}: ${names(outreach)}. Its own emails to them continue unless you change that campaign.`,
      });
    if (drafts.length > 0)
      warnings.push({
        code: 'campaign_draft',
        tone: 'info',
        text: `In ${drafts.length === 1 ? 'a draft campaign' : 'draft campaigns'} not launched yet: ${names(drafts)}. Nothing was sent from ${drafts.length === 1 ? 'it' : 'them'}.`,
      });
    if (check.lastContact?.at)
      warnings.push({
        code: 'contacted',
        tone: 'warn',
        text: `This recipient was last contacted ${ago(check.lastContact.at, now)} (${whenText(Date.parse(check.lastContact.at), zone)}) through ${check.lastContact.sender}${
          check.lastContact.campaignName
            ? ` (campaign “${check.lastContact.campaignName}”)`
            : ` (${check.lastContact.label.toLowerCase()})`
        }.`,
      });
    if (check.replied)
      warnings.push({
        code: 'replied',
        tone: 'warn',
        text: `They replied ${ago(check.replied.at, now)}. Answering in that Inbox conversation keeps the thread together.`,
      });
    if (check.otherContact)
      warnings.push({
        code: 'contacted',
        tone: 'warn',
        text: 'This address has been contacted, has replied or has email planned in a mailbox you cannot read. Check with your team before writing.',
      });
    const next = check.planned[0];
    if (next)
      warnings.push({
        code: 'planned',
        tone: 'warn',
        text: `Another email to them is already planned${next.at ? ` ${next.atEstimated ? 'no earlier than' : 'for'} ${whenText(Date.parse(next.at), zone)}` : ''} (${next.campaignName ? `campaign “${next.campaignName}”` : next.label.toLowerCase()}).`,
      });
    if (check.lead?.priorStateText && !check.restriction)
      warnings.push({
        code: 'imported',
        tone: ['contacted', 'replied', 'interested', 'not_interested'].includes(check.lead.priorState)
          ? 'warn'
          : 'info',
        text: `${check.lead.priorStateText}${check.lead.priorLastContactOn ? `, last contact ${check.lead.priorLastContactOn}` : ''}.`,
      });
  }
  let dueAt: number | null = null;
  let adjusted = false;
  if (input.schedule) {
    if (!isValidTimeZone(input.schedule.timeZone))
      blockers.push({ field: 'schedule', text: 'Choose a valid time zone.' });
    else {
      const s = scheduleInstant(input.schedule, now);
      if (!s.ok) blockers.push({ field: 'schedule', text: s.text });
      else {
        dueAt = s.at;
        adjusted = s.adjusted;
        if (adjusted)
          warnings.push({
            code: 'adjusted',
            tone: 'info',
            text: 'That time does not exist on that day (the clocks change), so it moves to the next valid minute.',
          });
      }
    }
  }

  const capacity = mailbox ? capacityOf(ctx, mailbox) : null;
  const sendAt = dueAt ?? now;
  if (capacity && capacity.effective === 0) {
    const frees = capacity.nextFreeAt ? Date.parse(capacity.nextFreeAt) : null;
    if (frees === null)
      warnings.push({
        code: 'capacity',
        tone: 'warn',
        text: 'No sending capacity is left and a limit of 0 pauses sending at that level. It waits, and goes out only after the limit is raised.',
      });
    else if (frees > sendAt)
      warnings.push({
        code: 'capacity',
        tone: 'warn',
        text: `No sending capacity is left right now. It waits and goes out at about ${whenText(frees, zone)}, when earlier sends leave the 24-hour window. Campaigns share the same limits.`,
      });
  }
  if (recipient) {
    const recent = await recentContactReservation(tx, access.workspaceId, recipient.hash, input.excludeIntentId);
    if (recent && recent.getTime() + 86_400_000 > sendAt)
      warnings.push({
        code: 'recent_contact',
        tone: 'warn',
        text: `This person already received a message in the last 24 hours. ColdOutbox sends at most one per person per day, so it waits until about ${whenText(recent.getTime() + 86_400_000, zone)}.`,
      });
  }

  // Compose always starts a new message.
  if (REPLY_STYLE_SUBJECT.test(content.subject))
    warnings.push({ code: 'reply_style_subject', tone: 'warn', text: QUALITY_TEXT.reply_style_subject.explanation });
  const body = composeBody(content.body, content.signature);
  if (mailbox) {
    const foreign = await foreignReference(tx, access.workspaceId, mailbox.id, body);
    if (foreign)
      blockers.push({
        field: 'body',
        text: `“${foreign}” carries another mailbox’s website code. Remove the code, or send from that mailbox.`,
      });
  }
  const attribution = mailbox ? await manualAttribution(tx, access.workspaceId, mailbox.id) : null;
  const rendered = renderManual(body, attribution);
  const fingerprint =
    mailbox && recipient
      ? manualFingerprint({
          senderEmail: mailbox.email,
          fromName,
          recipient: recipient.email,
          subject: content.subject,
          rendered,
        })
      : null;
  return {
    view: {
      ok: blockers.length === 0,
      blockers,
      warnings,
      from: mailbox ? { address: mailbox.email, name: fromName, simulated: mailbox.simulated } : null,
      to: recipient?.email ?? null,
      subject: content.subject,
      text: rendered.text,
      footer: OPT_OUT_FOOTER,
      links: rendered.links,
      html: rendered.html !== null,
      scheduledFor: dueAt === null ? null : new Date(dueAt).toISOString(),
      timeZone: input.schedule?.timeZone ?? null,
      adjusted,
      capacity,
      fingerprint,
      contactBasis,
    },
    mailbox,
    recipient,
    body,
    dueAt,
  };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function statusText(row: { status: IntentStatus; scheduledFor: string | null; reason: string | null }): string {
  if (row.status === 'scheduled') return row.scheduledFor ? MANUAL_STATUS_TEXT.scheduled : MANUAL_STATUS_TEXT.queued;
  return MANUAL_STATUS_TEXT[row.status === 'waiting' ? 'queued' : row.status];
}

function toManual(r: ManualEmailRow) {
  return {
    id: r.id,
    intentId: r.intentId,
    revision: r.revision,
    recipient: r.recipientEmail,
    subject: r.subject,
    sender: r.senderEmail,
    author: r.authorName,
    status: r.status,
    statusText: statusText(r),
    reasonText: reasonText(r.reason),
    scheduledFor: r.scheduledFor,
    timeZone: r.timeZone,
    dueAt: r.dueAt,
    confirmedAt: r.confirmedAt,
    acceptedAt: r.acceptedAt,
    sentAt: r.sentAt,
    conversationId: r.conversationId,
    editable: OPEN.includes(r.status),
  };
}

async function draftView(tx: Transaction, workspaceId: string, row: ComposeRow, emails: Map<string, string>) {
  const intent = row.intentId ? await getIntent(tx, workspaceId, row.intentId) : null;
  return {
    id: row.id,
    mailboxId: row.mailboxId,
    mailboxEmail: row.mailboxId ? (emails.get(row.mailboxId) ?? null) : null,
    recipient: row.recipient,
    subject: row.subject,
    body: row.body,
    signature: row.signature,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    confirmed: row.intentId !== null,
    status: intent?.status ?? null,
    scheduledFor: row.scheduledFor,
    timeZone: row.timeZone,
    editable: intent ? OPEN.includes(intent.status) : true,
  };
}

async function mailboxEmails(tx: Transaction, workspaceId: string): Promise<Map<string, string>> {
  const ctx = await limitsContext(tx, workspaceId);
  return new Map(ctx.mailboxes.filter((m) => m.mailboxId).map((m) => [m.mailboxId ?? '', m.email]));
}

/** Whose manual emails this person may see: their own, and those from mailboxes they may read. */
async function manualViewer(tx: Transaction, access: WorkspaceAccess) {
  return {
    userId: access.userId,
    readableMailboxIds: await readableMailboxIds(tx, access.workspaceId, access.userId),
  };
}

async function oneManual(tx: Transaction, access: WorkspaceAccess, composeId: string) {
  const [row] = await listManualEmails(tx, access.workspaceId, { id: composeId }, await manualViewer(tx, access), 1);
  if (!row) throw notFound();
  return toManual(row);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerComposeRoutes(
  app: ApiApp,
  deps: { tools: SessionTools; outbound: OutboundMode; maxLeads: number; now?: () => number },
): void {
  const { tools, outbound } = deps;
  const now = () => deps.now?.() ?? Date.now();
  const ws = `${API_PREFIX}/workspaces/:workspaceId`;
  const session = { preHandler: tools.requireSession };
  type Params = { workspaceId: string };

  const activity = (
    tx: Transaction,
    request: FastifyRequest,
    access: WorkspaceAccess,
    action: ActivityAction,
    reason: string,
    mailboxId: string,
  ) =>
    recordActivity(tx, {
      workspaceId: access.workspaceId,
      actorUserId: access.userId,
      actorName: actor(request),
      action,
      reason,
      subjectType: 'mailbox',
      subjectId: mailboxId,
      subjectLabel: 'Manual email',
      correlationId: request.id,
    });

  /**
   * Record why the sender may write to this person, when the preview asked for it. Refused without a basis, and a
   * withdrawn permission is recorded again only on an explicit choice.
   */
  const recordContactBasis = async (
    tx: Transaction,
    request: FastifyRequest,
    access: WorkspaceAccess,
    p: Prepared,
    input: { basis: PermissionBasis; reference: string; reinstateWithdrawn?: boolean | undefined } | undefined,
  ): Promise<void> => {
    const basis = p.view.contactBasis;
    if (!basis?.required || !p.recipient) return;
    if (!input)
      throw new AppError('contact_basis_required', 'Say why you may write to this person, then confirm.', 422);
    if (basis.state === 'withdrawn' && !input.reinstateWithdrawn)
      throw new AppError(
        'permission_withdrawn',
        'Permission for this person was withdrawn earlier. Recording it again needs its own explicit confirmation.',
        409,
      );
    const reference = cleanNote(input.reference);
    if (!reference || reference.length < 3)
      throw new AppError('reference_required', 'Say where the evidence is kept, in a few words.', 422);
    if (!can(access.role, 'permissions.record')) throw permissionDenied();
    if (basis.state === 'expired')
      await withdrawPermission(tx, {
        workspaceId: access.workspaceId,
        hash: p.recipient.hash,
        userId: access.userId,
        note: 'Replaced by newer evidence after its review date.',
      });
    await recordPermissions(tx, {
      workspaceId: access.workspaceId,
      emailHashes: [p.recipient.hash],
      basis: input.basis,
      reference,
      reviewOn: addDays(todayUtc(), PERMISSION_REVIEW_DAYS),
      userId: access.userId,
    });
    await activity(
      tx,
      request,
      access,
      'permission.recorded',
      activityReason.permissionRecorded(1, PERMISSION_BASIS_TEXT[input.basis].label.toLowerCase()),
      p.mailbox?.id ?? '',
    );
  };

  /** The confirmed row and its intent, both locked after the reservation lock (the worker's order). */
  const lockConfirmed = async (tx: Transaction, access: WorkspaceAccess, composeId: string, revision: number) => {
    await lockReservations(tx, access.workspaceId);
    const row = await getCompose(tx, access.workspaceId, composeId, { lock: true });
    if (!row?.intentId) throw notFound();
    if (row.createdBy !== access.userId && access.role !== 'owner') throw notFound();
    const intent = await getIntent(tx, access.workspaceId, row.intentId, { lock: true });
    if (!intent || intent.kind !== 'manual') throw notFound();
    // An owner manages a teammate's email only from a mailbox they may read.
    if (
      row.createdBy !== access.userId &&
      !(await readableMailboxIds(tx, access.workspaceId, access.userId)).includes(intent.mailboxId)
    )
      throw notFound();
    if (!OPEN.includes(intent.status))
      throw new AppError(
        'already_submitted',
        intent.status === 'submitting'
          ? 'It is being handed to the provider right now, so it can no longer be changed.'
          : 'It was already handed to the provider or finished, so it can no longer be changed.',
        409,
      );
    if (row.revision !== revision)
      throw new AppError('stale_compose', 'This email changed in another window. Reload it and try again.', 409);
    return { row, intent };
  };

  app.get<{ Params: Params }>(
    `${ws}/compose`,
    { ...session, schema: { params: workspaceParams, response: { 200: json(composeOverview), ...errors } } },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const ctx = await limitsContext(tx, access.workspaceId);
        const boxes = await mailboxFacts(tx, access, outbound, ctx);
        const blocker = await workspaceBlocker(tx, access.workspaceId, outbound);
        const drafts = await listComposeDrafts(tx, access.workspaceId, access.userId, 200);
        const open = await listManualEmails(tx, access.workspaceId, 'open', await manualViewer(tx, access), 200);
        return {
          mode: outbound,
          blocker,
          canSend: blocker === null,
          timeZone: ctx.zone,
          timeZoneChosen: ctx.zoneChosen,
          signature: await lastSignature(tx, access.workspaceId, access.userId),
          workspace: ctx.workspace,
          mailboxes: boxes.map((m) => {
            const cap = capacityOf(ctx, m);
            return {
              ...m,
              available: m.problem === null,
              allowance: cap.mailbox,
              domainAllowance: cap.domain,
            };
          }),
          counts: { drafts: drafts.length, open: open.length },
        };
      }),
  );

  // ----- Manually saved leads (people a Compose email was accepted for) ---------

  app.get<{ Params: Params; Querystring: { q?: string } }>(
    `${ws}/compose/recipients`,
    {
      ...session,
      schema: {
        params: workspaceParams,
        querystring: { type: 'object', properties: { q: { type: 'string', maxLength: 200 } } },
        response: { 200: json(manualRecipientList), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        const viewer = await viewerOf(tx, access);
        const q = request.query.q?.trim() ?? '';
        // Mailbox access as well as Leads: people, counts, dates, mailboxes and replies come only from
        // mailboxes this person may read, checked here on every request (a revoked access applies at once).
        const list = await manualRecipients(tx, access.workspaceId, {
          readableMailboxIds: [...viewer.readable],
          search: q === '' ? null : q,
        });
        return {
          total: list.total,
          recipients: list.rows.map((r) => ({
            email: r.email,
            name: r.name,
            leadId: r.leadId,
            emails: r.emails,
            lastContactedAt: r.lastContactedAt,
            lastMailbox: r.lastMailbox,
            repliedAt: r.repliedAt,
            conversationId:
              viewer.can.inbox && r.conversationMailboxId && viewer.readable.has(r.conversationMailboxId)
                ? r.conversationId
                : null,
          })),
          can: { addLead: can(access.role, 'leads.edit') },
        };
      }),
  );

  // Add a manually saved lead to the regular Leads: only someone this person can see in that list.
  app.post<{ Params: Params }>(
    `${ws}/compose/recipients/lead`,
    {
      ...session,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(manualRecipientLeadRequest),
        response: { 201: { type: 'object', properties: { leadId: { type: 'string' } } }, ...errors },
      },
    },
    async (request, reply) => {
      const input = manualRecipientLeadRequest.parse(request.body);
      const parsed = parseEmail(input.email);
      if (!parsed.ok) throw new AppError('invalid_email', 'Enter a valid email address.', 422);
      const result = await tools.inWorkspace(request, request.params.workspaceId, 'leads.edit', async (tx, access) => {
        const viewer = await viewerOf(tx, access);
        const visible = await manualRecipients(tx, access.workspaceId, {
          readableMailboxIds: [...viewer.readable],
          search: null,
          emailHash: emailHash(access.workspaceId, parsed.key),
          limit: 1,
        });
        const row = visible.rows[0];
        // Not in this person's list (never emailed, or only from mailboxes they cannot read): not found.
        if (!row) throw new AppError('recipient_not_found', 'This person is not in your manually saved leads.', 404);
        if (row.leadId) return { leadId: row.leadId, created: false };
        if ((await countWorkspaceLeads(tx, access.workspaceId)) >= deps.maxLeads) throw leadQuotaReached(deps.maxLeads);
        const parts = (row.name ?? '').trim().split(/\s+/).filter(Boolean);
        const fields: Record<string, string> = {};
        if (parts[0]) fields.firstName = parts[0];
        if (parts.length > 1) fields.lastName = parts.slice(1).join(' ');
        const created = await createManualLead(tx, {
          workspaceId: access.workspaceId,
          email: parsed,
          fields,
          priority: 0,
          tags: [],
          createdBy: access.userId,
          sourceName: 'Added from Compose',
        });
        if (created.kind === 'created')
          await recordActivity(tx, {
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            actorName: actor(request),
            action: 'lead.created',
            reason: activityReason.leadCreated(),
            subjectType: 'lead',
            subjectId: created.id,
            subjectLabel: 'Lead',
            correlationId: request.id,
          });
        return { leadId: created.id, created: created.kind === 'created' };
      });
      return reply.status(result.created ? 201 : 200).send({ leadId: result.leadId });
    },
  );

  // ----- Drafts ---------------------------------------------------------------

  app.get<{ Params: Params }>(
    `${ws}/compose/drafts`,
    { ...session, schema: { params: workspaceParams, response: { 200: json(composeDraftList), ...errors } } },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const emails = await mailboxEmails(tx, access.workspaceId);
        const rows = await listComposeDrafts(tx, access.workspaceId, access.userId);
        return { drafts: await Promise.all(rows.map((r) => draftView(tx, access.workspaceId, r, emails))) };
      }),
  );

  app.post<{ Params: Params }>(
    `${ws}/compose/drafts`,
    {
      ...session,
      bodyLimit: 65536,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(composeDraftCreate),
        response: { 201: json(composeDraft), ...errors },
      },
    },
    async (request, reply) => {
      const input = composeDraftCreate.parse(request.body);
      const view = await tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const row = await createComposeDraft(tx, access.workspaceId, access.userId, cleanContent(input.content));
        return draftView(tx, access.workspaceId, row, await mailboxEmails(tx, access.workspaceId));
      });
      return reply.status(201).send(view);
    },
  );

  app.get<{ Params: IdParams }>(
    `${ws}/compose/drafts/:composeId`,
    { ...session, schema: { params: idParams, response: { 200: json(composeDraft), ...errors } } },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const row = await getCompose(tx, access.workspaceId, request.params.composeId);
        if (!row || (row.createdBy !== access.userId && !(row.intentId && access.role === 'owner'))) throw notFound();
        // A teammate's confirmed email is shown only to someone who may read its mailbox.
        if (row.createdBy !== access.userId) await oneManual(tx, access, row.id);
        return draftView(tx, access.workspaceId, row, await mailboxEmails(tx, access.workspaceId));
      }),
  );

  app.put<{ Params: IdParams }>(
    `${ws}/compose/drafts/:composeId`,
    {
      ...session,
      bodyLimit: 65536,
      // Autosave: a debounced save while typing, plus the manual Save.
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
      schema: {
        params: idParams,
        body: jsonInput(composeDraftUpdate),
        response: { 200: json(composeDraft), ...errors },
      },
    },
    async (request) => {
      const input = composeDraftUpdate.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const result = await updateComposeDraft(tx, {
          workspaceId: access.workspaceId,
          id: request.params.composeId,
          userId: access.userId,
          expectedRevision: input.expectedRevision,
          content: cleanContent(input.content),
        });
        if (!result.ok) {
          if (result.reason === 'not_found') throw notFound();
          if (result.reason === 'confirmed')
            throw new AppError(
              'compose_confirmed',
              'This email was already sent or scheduled. It is not a draft.',
              409,
            );
          throw new AppError(
            'stale_draft',
            'This draft was saved in another window. Reload it to see the newest version.',
            409,
          );
        }
        return draftView(tx, access.workspaceId, result.row, await mailboxEmails(tx, access.workspaceId));
      });
    },
  );

  app.delete<{ Params: IdParams }>(
    `${ws}/compose/drafts/:composeId`,
    { ...session, schema: { params: idParams, response: { 204: { type: 'null' }, ...errors } } },
    async (request, reply) => {
      await tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        if (!(await deleteComposeDraft(tx, access.workspaceId, request.params.composeId, access.userId)))
          throw notFound();
      });
      return reply.status(204).send();
    },
  );

  // ----- Recipient and preview --------------------------------------------------

  app.post<{ Params: Params }>(
    `${ws}/compose/recipient`,
    {
      ...session,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(recipientCheckRequest),
        response: { 200: json(recipientCheck), ...errors },
      },
    },
    async (request) => {
      const input = recipientCheckRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'compose.send', (tx, access) =>
        checkRecipient(tx, access, input.recipient, null),
      );
    },
  );

  app.post<{ Params: Params }>(
    `${ws}/compose/preview`,
    {
      ...session,
      bodyLimit: 65536,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(composePreviewRequest),
        response: { 200: json(composePreview), ...errors },
      },
    },
    async (request) => {
      const input = composePreviewRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        let exclude: string | null = null;
        if (input.composeId) {
          const row = await getCompose(tx, access.workspaceId, input.composeId);
          exclude = row?.intentId ?? null;
        }
        return (
          await prepare(
            tx,
            access,
            outbound,
            { content: input.content, schedule: input.schedule, excludeIntentId: exclude },
            now(),
          )
        ).view;
      });
    },
  );

  // ----- Confirm: send now or schedule -------------------------------------------

  app.post<{ Params: Params }>(
    `${ws}/compose/send`,
    {
      ...session,
      bodyLimit: 65536,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(composeSendRequest),
        response: { 200: json(composeResult), 202: json(composeResult), ...errors },
      },
    },
    async (request, reply) => {
      const input = composeSendRequest.parse(request.body);
      const result = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'compose.send',
        async (tx, access) => {
          const row = await getCompose(tx, access.workspaceId, input.composeId, { lock: true });
          if (!row || row.createdBy !== access.userId) throw notFound();
          // Already confirmed (a double click, a retry, a refresh): the first confirmation stands.
          if (row.intentId) {
            const intent = await getIntent(tx, access.workspaceId, row.intentId);
            const email = await oneManual(tx, access, row.id);
            return {
              composeId: row.id,
              intentId: row.intentId,
              status: intent?.status ?? email.status,
              statusText: email.statusText,
              scheduledFor: row.scheduledFor,
              repeated: true,
              email,
            };
          }
          if (row.revision !== input.expectedRevision)
            throw new AppError('stale_draft', 'This draft changed in another window. Review it again.', 409);
          const p = await prepare(
            tx,
            access,
            outbound,
            { content: input.content, schedule: input.schedule, excludeIntentId: null },
            now(),
          );
          if (!p.view.ok || !p.mailbox || !p.recipient || !p.view.fingerprint)
            throw new AppError('cannot_send', p.view.blockers[0]?.text ?? 'This email cannot be sent.', 409);
          if (p.view.fingerprint !== input.fingerprint)
            throw new AppError(
              'preview_changed',
              'The email or its sending details changed since the preview. Review the new preview and confirm again.',
              409,
            );
          await recordContactBasis(tx, request, access, p, input.permission);
          const due = new Date(p.dueAt ?? now());
          const [id] = await insertIntents(tx, access.workspaceId, [
            {
              kind: 'manual',
              operationKey: `compose:${row.id}`,
              requestedBy: access.userId,
              mailboxId: p.mailbox.id,
              senderEmail: p.mailbox.email,
              senderDomain: p.mailbox.domain,
              recipientEmail: p.recipient.email,
              emailHash: p.recipient.hash,
              subject: p.view.subject,
              body: p.body,
              fingerprint: p.view.fingerprint,
              status: 'scheduled',
              dueAt: due,
              simulated: p.mailbox.simulated,
            },
          ]);
          const intentId = id ?? (await intentByOperation(tx, access.workspaceId, `compose:${row.id}`))?.id;
          if (!intentId) throw new AppError('operation_conflict', 'This email was already confirmed.', 409);
          await armIntent(tx, access.workspaceId, intentId, due);
          await confirmCompose(tx, {
            workspaceId: access.workspaceId,
            id: row.id,
            intentId,
            content: cleanContent(input.content),
            scheduledFor: p.dueAt === null ? null : due,
            timeZone: input.schedule?.timeZone ?? null,
          });
          if (p.dueAt === null)
            await activity(tx, request, access, 'compose.requested', activityReason.composeRequested(), p.mailbox.id);
          else
            await activity(
              tx,
              request,
              access,
              'compose.scheduled',
              activityReason.composeScheduled(whenText(p.dueAt, input.schedule?.timeZone ?? 'UTC')),
              p.mailbox.id,
            );
          const email = await oneManual(tx, access, row.id);
          return {
            composeId: row.id,
            intentId,
            status: 'scheduled' as const,
            statusText: email.statusText,
            scheduledFor: p.dueAt === null ? null : due.toISOString(),
            repeated: false,
            email,
          };
        },
      );
      return reply.status(result.repeated ? 200 : 202).send(result);
    },
  );

  // ----- Scheduled and recent manual emails ---------------------------------------

  app.get<{ Params: Params; Querystring: { which?: string } }>(
    `${ws}/compose/emails`,
    {
      ...session,
      schema: {
        params: workspaceParams,
        querystring: { type: 'object', properties: { which: { type: 'string', enum: ['open', 'recent'] } } },
        response: { 200: json(manualEmailList), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const rows = await listManualEmails(
          tx,
          access.workspaceId,
          request.query.which === 'recent' ? 'recent' : 'open',
          await manualViewer(tx, access),
        );
        return { emails: rows.map(toManual) };
      }),
  );

  app.get<{ Params: IdParams }>(
    `${ws}/compose/emails/:composeId`,
    { ...session, schema: { params: idParams, response: { 200: json(manualEmail), ...errors } } },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'compose.send', (tx, access) =>
        oneManual(tx, access, request.params.composeId),
      ),
  );

  // Edit a scheduled (or held) email: the changed email is previewed and confirmed again.
  app.put<{ Params: IdParams }>(
    `${ws}/compose/emails/:composeId`,
    {
      ...session,
      bodyLimit: 65536,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: idParams,
        body: jsonInput(composeEditRequest),
        response: { 200: json(composeResult), ...errors },
      },
    },
    async (request) => {
      const input = composeEditRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const { row, intent } = await lockConfirmed(tx, access, request.params.composeId, input.expectedRevision);
        const p = await prepare(
          tx,
          access,
          outbound,
          { content: input.content, schedule: input.schedule, excludeIntentId: intent.id },
          now(),
        );
        if (!p.view.ok || !p.mailbox || !p.recipient || !p.view.fingerprint)
          throw new AppError('cannot_send', p.view.blockers[0]?.text ?? 'This email cannot be scheduled.', 409);
        if (p.view.fingerprint !== input.fingerprint)
          throw new AppError(
            'preview_changed',
            'The email or its sending details changed since the preview. Review the new preview and confirm again.',
            409,
          );
        await recordContactBasis(tx, request, access, p, input.permission);
        const due = new Date(p.dueAt ?? now());
        let intentId = intent.id;
        const sameTarget =
          p.mailbox.id === intent.mailboxId && p.recipient.email.toLowerCase() === intent.recipientEmail.toLowerCase();
        if (sameTarget) {
          const changed = await updateManualIntent(tx, {
            workspaceId: access.workspaceId,
            intentId: intent.id,
            subject: p.view.subject,
            body: p.body,
            fingerprint: p.view.fingerprint,
            dueAt: due,
          });
          if (!changed) throw new AppError('already_submitted', 'It was already handed to the provider.', 409);
        } else {
          // A sender or recipient never changes on an intent: the old one is cancelled and a new one replaces it.
          await setIntentState(tx, access.workspaceId, intent.id, { status: 'cancelled', reason: 'replaced_by_edit' });
          const key = `compose:${row.id}:${String(row.revision + 1)}`;
          const [id] = await insertIntents(tx, access.workspaceId, [
            {
              kind: 'manual',
              operationKey: key,
              requestedBy: access.userId,
              mailboxId: p.mailbox.id,
              senderEmail: p.mailbox.email,
              senderDomain: p.mailbox.domain,
              recipientEmail: p.recipient.email,
              emailHash: p.recipient.hash,
              subject: p.view.subject,
              body: p.body,
              fingerprint: p.view.fingerprint,
              status: 'scheduled',
              dueAt: due,
              simulated: p.mailbox.simulated,
            },
          ]);
          if (!id) throw new AppError('operation_conflict', 'This change was already confirmed.', 409);
          intentId = id;
          await armIntent(tx, access.workspaceId, intentId, due);
        }
        const saved = await confirmCompose(tx, {
          workspaceId: access.workspaceId,
          id: row.id,
          intentId,
          content: cleanContent(input.content),
          scheduledFor: p.dueAt === null ? null : due,
          timeZone: input.schedule?.timeZone ?? null,
        });
        await activity(
          tx,
          request,
          access,
          'compose.updated',
          activityReason.composeUpdated(
            p.dueAt === null ? 'now' : whenText(p.dueAt, input.schedule?.timeZone ?? 'UTC'),
          ),
          p.mailbox.id,
        );
        const email = await oneManual(tx, access, saved.id);
        return {
          composeId: saved.id,
          intentId,
          status: email.status,
          statusText: email.statusText,
          scheduledFor: saved.scheduledFor,
          repeated: false,
          email,
        };
      });
    },
  );

  // Reschedule: the same confirmed email at another time. Refused if its exact text would now differ.
  app.post<{ Params: IdParams }>(
    `${ws}/compose/emails/:composeId/reschedule`,
    {
      ...session,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: idParams,
        body: jsonInput(composeRescheduleRequest),
        response: { 200: json(composeResult), ...errors },
      },
    },
    async (request) => {
      const input = composeRescheduleRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const { row, intent } = await lockConfirmed(tx, access, request.params.composeId, input.expectedRevision);
        const content = {
          mailboxId: row.mailboxId,
          recipient: row.recipient,
          subject: row.subject,
          body: row.body,
          signature: row.signature,
        };
        const p = await prepare(
          tx,
          access,
          outbound,
          { content, schedule: input.schedule, excludeIntentId: intent.id },
          now(),
        );
        if (!p.view.ok || !p.mailbox || p.dueAt === null)
          throw new AppError('cannot_send', p.view.blockers[0]?.text ?? 'This time cannot be used.', 409);
        if (p.view.fingerprint !== intent.fingerprint || p.mailbox.id !== intent.mailboxId)
          throw new AppError(
            'preview_changed',
            'Its sending details changed since it was confirmed (for example the display name or website links). Use Edit to review and confirm it again.',
            409,
          );
        if (p.view.contactBasis?.required)
          throw new AppError(
            'contact_basis_required',
            'Use Edit to say why you may write to this person, then confirm it again.',
            422,
          );
        const due = new Date(p.dueAt);
        await rescheduleIntent(tx, access.workspaceId, intent.id, due, null);
        const saved = await confirmCompose(tx, {
          workspaceId: access.workspaceId,
          id: row.id,
          intentId: intent.id,
          content,
          scheduledFor: due,
          timeZone: input.schedule.timeZone,
        });
        await activity(
          tx,
          request,
          access,
          'compose.updated',
          activityReason.composeUpdated(whenText(p.dueAt, input.schedule.timeZone)),
          p.mailbox.id,
        );
        const email = await oneManual(tx, access, saved.id);
        return {
          composeId: saved.id,
          intentId: intent.id,
          status: email.status,
          statusText: email.statusText,
          scheduledFor: saved.scheduledFor,
          repeated: false,
          email,
        };
      });
    },
  );

  // Cancel before submission. Never possible once the worker has started handing it over.
  app.post<{ Params: IdParams }>(
    `${ws}/compose/emails/:composeId/cancel`,
    {
      ...session,
      schema: {
        params: idParams,
        body: jsonInput(composeCancelRequest),
        response: { 200: json(composeResult), ...errors },
      },
    },
    async (request) => {
      const input = composeCancelRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'compose.send', async (tx, access) => {
        const { row, intent } = await lockConfirmed(tx, access, request.params.composeId, input.expectedRevision);
        await setIntentState(tx, access.workspaceId, intent.id, { status: 'cancelled', reason: 'cancelled_by_user' });
        const saved = await confirmCompose(tx, {
          workspaceId: access.workspaceId,
          id: row.id,
          intentId: intent.id,
          content: {
            mailboxId: row.mailboxId,
            recipient: row.recipient,
            subject: row.subject,
            body: row.body,
            signature: row.signature,
          },
          scheduledFor: row.scheduledFor ? new Date(row.scheduledFor) : null,
          timeZone: row.timeZone,
        });
        await activity(tx, request, access, 'compose.cancelled', activityReason.composeCancelled(), intent.mailboxId);
        const email = await oneManual(tx, access, saved.id);
        return {
          composeId: saved.id,
          intentId: intent.id,
          status: email.status,
          statusText: email.statusText,
          scheduledFor: saved.scheduledFor,
          repeated: false,
          email,
        };
      });
    },
  );
}
