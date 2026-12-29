import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  MANUAL_TAIL,
  composeWebsiteMessage,
  otherMailboxReference,
  isSharedProvider,
  registrableDomain,
  type AttributionSite,
  type ContactBasisState,
  type IntentStatus,
  type SequenceStep,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { COMPANY_GROUP } from './company-group.ts';
import { armIntent } from './sending.ts';
import { getAttributionSettings, listAttributionCodes, mailboxWebsiteLinks } from './website.ts';

/**
 * Compose (manual emails): drafts, the link from a confirmed email to its send intent, the exact text
 * the worker submits, and the recipient's history and restrictions. Every query runs in the caller's
 * workspace context and filters by workspace; row security refuses other workspaces' rows as well.
 */

export interface ComposeRow {
  id: string;
  workspaceId: string;
  createdBy: string;
  mailboxId: string | null;
  recipient: string;
  subject: string;
  body: string;
  signature: string;
  revision: number;
  intentId: string | null;
  scheduledFor: string | null;
  timeZone: string | null;
  confirmedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

type ComposeDbRow = {
  id: string;
  workspace_id: string;
  created_by: string;
  mailbox_id: string | null;
  recipient: string;
  subject: string;
  body: string;
  signature: string;
  revision: number;
  intent_id: string | null;
  scheduled_for: string | null;
  time_zone: string | null;
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
};

const COLUMNS = sql`c.id, c.workspace_id, c.created_by, c.mailbox_id, c.recipient, c.subject, c.body, c.signature,
  c.revision, c.intent_id, c.scheduled_for::text as scheduled_for, c.time_zone, c.confirmed_at::text as confirmed_at,
  c.created_at::text as created_at, c.updated_at::text as updated_at`;

const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);

const toRow = (r: ComposeDbRow): ComposeRow => ({
  id: r.id,
  workspaceId: r.workspace_id,
  createdBy: r.created_by,
  mailboxId: r.mailbox_id,
  recipient: r.recipient,
  subject: r.subject,
  body: r.body,
  signature: r.signature,
  revision: r.revision,
  intentId: r.intent_id,
  scheduledFor: iso(r.scheduled_for),
  timeZone: r.time_zone,
  confirmedAt: iso(r.confirmed_at),
  createdAt: iso(r.created_at) ?? '',
  updatedAt: iso(r.updated_at) ?? '',
});

export interface ComposeContent {
  mailboxId: string | null;
  recipient: string;
  subject: string;
  body: string;
  signature: string;
}

export async function getCompose(
  tx: Transaction,
  workspaceId: string,
  id: string,
  options: { lock?: boolean } = {},
): Promise<ComposeRow | null> {
  const rows = await tx.execute<ComposeDbRow>(sql`
    select ${COLUMNS} from coldoutbox.compose_emails c
     where c.workspace_id = ${workspaceId} and c.id = ${id} ${options.lock ? sql`for update` : sql``}`);
  const r = rows.rows[0];
  return r ? toRow(r) : null;
}

/** The author's drafts, most recently changed first. Drafts are private to the person who wrote them. */
export async function listComposeDrafts(
  tx: Transaction,
  workspaceId: string,
  userId: string,
  limit = 100,
): Promise<ComposeRow[]> {
  const rows = await tx.execute<ComposeDbRow>(sql`
    select ${COLUMNS} from coldoutbox.compose_emails c
     where c.workspace_id = ${workspaceId} and c.created_by = ${userId} and c.intent_id is null
     order by c.updated_at desc limit ${limit}`);
  return rows.rows.map(toRow);
}

export async function createComposeDraft(
  tx: Transaction,
  workspaceId: string,
  userId: string,
  content: ComposeContent,
): Promise<ComposeRow> {
  const rows = await tx.execute<ComposeDbRow>(sql`
    insert into coldoutbox.compose_emails as c (workspace_id, created_by, mailbox_id, recipient, subject, body, signature)
    values (${workspaceId}, ${userId}, ${content.mailboxId}::uuid, ${content.recipient}, ${content.subject},
            ${content.body}, ${content.signature})
    returning ${COLUMNS}`);
  const r = rows.rows[0];
  if (!r) throw new Error('draft was not written');
  return toRow(r);
}

export type DraftWrite = { ok: true; row: ComposeRow } | { ok: false; reason: 'not_found' | 'stale' | 'confirmed' };

/**
 * Save a draft's content if nobody saved it since `expectedRevision` (another tab, an earlier autosave
 * still in flight). A confirmed email is never changed here: editing one goes through the scheduled
 * email's own confirmation.
 */
export async function updateComposeDraft(
  tx: Transaction,
  input: { workspaceId: string; id: string; userId: string; expectedRevision: number; content: ComposeContent },
): Promise<DraftWrite> {
  const current = await getCompose(tx, input.workspaceId, input.id, { lock: true });
  if (!current || current.createdBy !== input.userId) return { ok: false, reason: 'not_found' };
  if (current.intentId) return { ok: false, reason: 'confirmed' };
  if (current.revision !== input.expectedRevision) return { ok: false, reason: 'stale' };
  const c = input.content;
  const rows = await tx.execute<ComposeDbRow>(sql`
    update coldoutbox.compose_emails as c
       set mailbox_id = ${c.mailboxId}::uuid, recipient = ${c.recipient}, subject = ${c.subject}, body = ${c.body},
           signature = ${c.signature}, revision = c.revision + 1, updated_at = now()
     where c.workspace_id = ${input.workspaceId} and c.id = ${input.id} and c.intent_id is null
     returning ${COLUMNS}`);
  const r = rows.rows[0];
  return r ? { ok: true, row: toRow(r) } : { ok: false, reason: 'confirmed' };
}

/** Delete one of the author's drafts. A confirmed email is never deleted (it is the scheduled email's record). */
export async function deleteComposeDraft(
  tx: Transaction,
  workspaceId: string,
  id: string,
  userId: string,
): Promise<boolean> {
  const res = await tx.execute(sql`
    delete from coldoutbox.compose_emails
     where workspace_id = ${workspaceId} and id = ${id} and created_by = ${userId} and intent_id is null`);
  return (res.rowCount ?? 0) > 0;
}

/** Link a confirmed email to its intent (or to the intent that replaced it) with the content confirmed. */
export async function confirmCompose(
  tx: Transaction,
  input: {
    workspaceId: string;
    id: string;
    intentId: string;
    content: ComposeContent;
    scheduledFor: Date | null;
    timeZone: string | null;
  },
): Promise<ComposeRow> {
  const c = input.content;
  const rows = await tx.execute<ComposeDbRow>(sql`
    update coldoutbox.compose_emails as c
       set mailbox_id = ${c.mailboxId}::uuid, recipient = ${c.recipient}, subject = ${c.subject}, body = ${c.body},
           signature = ${c.signature}, intent_id = ${input.intentId}::uuid,
           scheduled_for = ${input.scheduledFor ? input.scheduledFor.toISOString() : null}::timestamptz,
           time_zone = ${input.timeZone}, confirmed_at = coalesce(c.confirmed_at, now()),
           revision = c.revision + 1, updated_at = now()
     where c.workspace_id = ${input.workspaceId} and c.id = ${input.id}
     returning ${COLUMNS}`);
  const r = rows.rows[0];
  if (!r) throw new Error('composed email was not updated');
  return toRow(r);
}

/** The signature the person used most recently, offered for a new email. */
export async function lastSignature(tx: Transaction, workspaceId: string, userId: string): Promise<string> {
  const rows = await tx.execute<{ signature: string }>(sql`
    select signature from coldoutbox.compose_emails
     where workspace_id = ${workspaceId} and created_by = ${userId} and signature <> ''
     order by updated_at desc limit 1`);
  return rows.rows[0]?.signature ?? '';
}

// ---------------------------------------------------------------------------
// Confirmed manual emails (the Scheduled tab)
// ---------------------------------------------------------------------------

export interface ManualEmailRow extends ComposeRow {
  intentId: string;
  status: IntentStatus;
  reason: string | null;
  dueAt: string | null;
  submittedAt: string | null;
  acceptedAt: string | null;
  sentAt: string | null;
  senderEmail: string;
  recipientEmail: string;
  conversationId: string | null;
  authorName: string | null;
}

/**
 * Confirmed manual emails of the workspace: 'open' are those not yet handed to the provider (and the
 * one being handed over now); 'recent' are the outcomes of the last 30 days.
 */
export async function listManualEmails(
  tx: Transaction,
  workspaceId: string,
  which: 'open' | 'recent' | { id: string },
  viewer: { userId: string; readableMailboxIds: string[] },
  limit = 100,
): Promise<ManualEmailRow[]> {
  const filter =
    which === 'open'
      ? sql`i.status in ('scheduled', 'held', 'submitting')`
      : which === 'recent'
        ? sql`i.status in ('accepted', 'sent', 'unknown', 'failed', 'cancelled') and i.updated_at > now() - interval '30 days'`
        : sql`c.id = ${which.id}::uuid`;
  const order = which === 'open' ? sql`coalesce(c.scheduled_for, i.due_at) asc nulls first` : sql`i.updated_at desc`;
  const rows = await tx.execute<
    ComposeDbRow & {
      status: IntentStatus;
      reason: string | null;
      due_at: string | null;
      submitted_at: string | null;
      accepted_at: string | null;
      sent_at: string | null;
      sender_email: string;
      recipient_email: string;
      conversation_id: string | null;
      author_name: string | null;
    }
  >(sql`
    select ${COLUMNS}, i.status, i.reason, i.due_at::text as due_at, i.submitted_at::text as submitted_at,
           i.accepted_at::text as accepted_at, i.sent_at::text as sent_at, i.sender_email, i.recipient_email,
           i.conversation_id, u.display_name as author_name
      from coldoutbox.compose_emails c
      join coldoutbox.send_intents i on i.workspace_id = c.workspace_id and i.id = c.intent_id
      left join coldoutbox.users u on u.id = c.created_by
     where c.workspace_id = ${workspaceId} and i.kind = 'manual' and ${filter}
       and (c.created_by = ${viewer.userId} or i.mailbox_id = any(${sql.param(viewer.readableMailboxIds)}::uuid[]))
     order by ${order} limit ${limit}`);
  return rows.rows.map((r) => ({
    ...toRow(r),
    intentId: r.intent_id ?? '',
    status: r.status,
    reason: r.reason,
    dueAt: iso(r.due_at),
    submittedAt: iso(r.submitted_at),
    acceptedAt: iso(r.accepted_at),
    sentAt: iso(r.sent_at),
    senderEmail: r.sender_email,
    recipientEmail: r.recipient_email,
    conversationId: r.conversation_id,
    authorName: r.author_name,
  }));
}

// ---------------------------------------------------------------------------
// The exact message
// ---------------------------------------------------------------------------

export interface ManualAttribution {
  site: AttributionSite;
  /** The sending mailbox's own approved link. */
  link: string;
}

/**
 * Website attribution for a manual email: only when the workspace turned it on for Compose and this mailbox's
 * own website link is on and points to the current website.
 */
export async function manualAttribution(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
): Promise<ManualAttribution | null> {
  const settings = await getAttributionSettings(tx, workspaceId);
  if (!settings?.enabled) return null;
  const link = (await mailboxWebsiteLinks(tx, workspaceId)).links.get(mailboxId);
  return link ? { site: { host: settings.siteHost, plainText: settings.plainText }, link } : null;
}

/** A link in a Compose email carrying another mailbox's reference code, or null. */
export async function foreignReference(
  tx: Transaction,
  workspaceId: string,
  mailboxId: string,
  body: string,
): Promise<string | null> {
  const settings = await getAttributionSettings(tx, workspaceId);
  const hosts = new Set((await mailboxWebsiteLinks(tx, workspaceId)).hosts);
  if (settings) hosts.add(settings.siteHost);
  if (hosts.size === 0) return null;
  const codes = await listAttributionCodes(tx, workspaceId);
  const own = codes.find((c) => c.mailboxId === mailboxId)?.code ?? null;
  const others = new Set(codes.filter((c) => c.mailboxId !== mailboxId).map((c) => c.code));
  for (const host of hosts) {
    const found = otherMailboxReference(body, host, own, others);
    if (found) return found;
  }
  return null;
}

export interface RenderedManual {
  /** The plain-text part as submitted, opt-out line included. */
  text: string;
  /** The HTML part, only when a link to the workspace's website gets its code. */
  html: string | null;
  links: string[];
}

/** What the worker submits for a manual email: the confirmed text, the fixed opt-out line, website links. */
export function renderManual(body: string, attribution: ManualAttribution | null): RenderedManual {
  const main = body.replace(/\s+$/, '');
  if (attribution) return composeWebsiteMessage(main, MANUAL_TAIL, attribution.site, attribution.link);
  return { text: `${main}${MANUAL_TAIL}`, html: null, links: [] };
}

/**
 * What a person confirms, as one value: sender, display name, recipient, subject and the exact text
 * and HTML submitted. The worker computes it again just before submission and holds the email if it
 * differs, so nothing goes out that was not seen in the preview.
 */
export function manualFingerprint(input: {
  senderEmail: string;
  fromName: string | null;
  recipient: string;
  subject: string;
  rendered: RenderedManual;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'manual-v1',
        input.senderEmail.toLowerCase(),
        input.fromName ?? '',
        input.recipient.toLowerCase(),
        input.subject,
        input.rendered.text,
        input.rendered.html ?? '',
      ]),
    )
    .digest('hex');
}

// ---------------------------------------------------------------------------
// The recipient
// ---------------------------------------------------------------------------

export type RecipientRestriction =
  'do_not_contact' | 'recipient_bounced' | 'prior_refusal' | 'recipient_hold' | 'company_hold';

/**
 * An active company hold covering this address: the company of its lead, of any lead sharing its work domain,
 * or the domain itself, so people who are not leads (and are added later) are covered too. Public mail
 * services never group strangers together.
 */
export async function companyHeld(
  tx: Transaction,
  workspaceId: string,
  emailHash: string,
  email: string,
): Promise<boolean> {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  const work = domain !== '' && !isSharedProvider(domain);
  const rows = await tx.execute<{ held: boolean }>(sql`
    select exists (
      select 1 from coldoutbox.protection_holds h
       where h.workspace_id = ${workspaceId} and h.scope = 'company' and h.released_at is null
         and (h.until_on is null or h.until_on >= current_date)
         and (h.target_key in (
                select ${COMPANY_GROUP} from coldoutbox.leads l
                 where l.workspace_id = ${workspaceId}
                   and (l.email_hash = ${emailHash}
                     ${work ? sql`or (l.email_domain = ${domain} and l.company_match <> 'personal')` : sql``}))
              ${work ? sql`or h.target_key in (${domain}, ${registrableDomain(domain)})` : sql``})
    ) as held`);
  return rows.rows[0]?.held ?? false;
}

/**
 * Whether a manual reply in an existing conversation is held: a company hold, or a hold on the person that
 * records a wish not to be contacted (placed by hand, or a possible stop request). An absence or delayed
 * delivery hold concerns automatic reminders and does not stop someone answering a conversation.
 */
export async function replyHold(
  tx: Transaction,
  workspaceId: string,
  emailHash: string,
  email: string,
): Promise<'recipient_hold' | 'company_hold' | null> {
  const rows = await tx.execute<{ held: boolean }>(sql`
    select exists (select 1 from coldoutbox.protection_holds h
      where h.workspace_id = ${workspaceId} and h.scope = 'lead' and h.target_key = ${emailHash}
        and h.released_at is null and h.reason in ('manual', 'opt_out_review')) as held`);
  if (rows.rows[0]?.held) return 'recipient_hold';
  return (await companyHeld(tx, workspaceId, emailHash, email)) ? 'company_hold' : null;
}

/**
 * A rule that forbids writing to this address now, or null. The same rules campaigns keep: the
 * do-not-contact list (opt-outs included), a permanent delivery failure, an imported bounce or refusal, and an
 * active hold on the person or their company. A warning confirmation never overrides these; the worker checks
 * them again.
 */
export async function recipientRestriction(
  tx: Transaction,
  workspaceId: string,
  emailHash: string,
  email: string,
): Promise<RecipientRestriction | null> {
  const rows = await tx.execute<{ suppressed: boolean; bounced: boolean; refused: boolean; held: boolean }>(sql`
    select exists (select 1 from coldoutbox.suppressions s
             where s.workspace_id = ${workspaceId} and s.email_hash = ${emailHash} and s.withdrawn_at is null) as suppressed,
           (exists (select 1 from coldoutbox.recipient_events e
             where e.workspace_id = ${workspaceId} and e.recipient_hash = ${emailHash} and e.kind = 'delivery_failure'
               and e.category = 'permanent' and (e.scope is null or e.scope in ('recipient', 'recipient_domain')))
            or exists (select 1 from coldoutbox.leads l
             where l.workspace_id = ${workspaceId} and l.email_hash = ${emailHash} and l.prior_state = 'bounced')) as bounced,
           exists (select 1 from coldoutbox.leads l
             where l.workspace_id = ${workspaceId} and l.email_hash = ${emailHash} and l.prior_state = 'not_interested') as refused,
           exists (select 1 from coldoutbox.protection_holds h
             where h.workspace_id = ${workspaceId} and h.scope = 'lead' and h.target_key = ${emailHash}
               and h.released_at is null and (h.until_on is null or h.until_on >= current_date)) as held`);
  const r = rows.rows[0];
  if (!r) return null;
  if (r.suppressed) return 'do_not_contact';
  if (r.bounced) return 'recipient_bounced';
  if (r.refused) return 'prior_refusal';
  if (r.held) return 'recipient_hold';
  if (await companyHeld(tx, workspaceId, emailHash, email)) return 'company_hold';
  return null;
}

export interface RecipientContact {
  intentId: string;
  mailboxId: string;
  /** The composed email, for a manual one (its Scheduled entry). */
  composeId: string | null;
  kind: 'campaign' | 'reply' | 'manual';
  step: SequenceStep | null;
  status: IntentStatus;
  at: string | null;
  senderEmail: string;
  campaignId: string | null;
  campaignName: string | null;
  conversationId: string | null;
}

export interface RecipientHistory {
  /** Messages handed to a provider (sent, accepted, uncertain or being sent), newest first. */
  contacted: RecipientContact[];
  /** Messages planned and not yet sent (scheduled, on hold, or follow-ups waiting for the previous step). */
  planned: RecipientContact[];
  replied: { at: string; conversationId: string; mailboxId: string } | null;
  lead: {
    id: string;
    name: string | null;
    title: string | null;
    company: string | null;
    archived: boolean;
    priorState: string;
    priorLastContactOn: string | null;
  } | null;
  /** Campaigns the person is enrolled in (any state, draft included), newest first. */
  campaigns: { id: string; name: string; status: 'draft' | 'archived'; runState: string; sent: number }[];
  /** The active do-not-contact entry's reason (an opt-out, a bounce, a refusal or manual), or null. */
  suppression: string | null;
}

/** One address's outreach history in this workspace, by its hash (it survives a deleted lead). */
export async function recipientHistory(
  tx: Transaction,
  workspaceId: string,
  emailHash: string,
): Promise<RecipientHistory> {
  const intents = await tx.execute<{
    id: string;
    mailbox_id: string;
    compose_id: string | null;
    kind: 'campaign' | 'reply' | 'manual';
    step: SequenceStep | null;
    status: IntentStatus;
    at: string | null;
    sender_email: string;
    campaign_id: string | null;
    campaign_name: string | null;
    conversation_id: string | null;
  }>(sql`
    select i.id, i.mailbox_id, ce.id as compose_id, i.kind, i.step, i.status, i.sender_email, i.campaign_id,
           c.name as campaign_name, i.conversation_id,
           (case when i.status in ('scheduled', 'held', 'waiting') then i.due_at
                 else coalesce(i.sent_at, i.accepted_at, i.submitted_at) end)::text as at
      from coldoutbox.send_intents i
      left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
      left join coldoutbox.compose_emails ce on ce.workspace_id = i.workspace_id and ce.intent_id = i.id
     where i.workspace_id = ${workspaceId} and i.email_hash = ${emailHash} and i.kind in ('campaign', 'reply', 'manual')
       and i.status in ('submitting', 'accepted', 'sent', 'unknown', 'scheduled', 'held', 'waiting')
     -- Every row: totals and the next planned message are read from them.
     order by i.updated_at desc`);
  const all = intents.rows.map((r): RecipientContact => ({
    intentId: r.id,
    mailboxId: r.mailbox_id,
    composeId: r.compose_id,
    kind: r.kind,
    step: r.step,
    status: r.status,
    at: iso(r.at),
    senderEmail: r.sender_email,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    conversationId: r.conversation_id,
  }));
  const byTime = (a: RecipientContact, b: RecipientContact) => Date.parse(b.at ?? '0') - Date.parse(a.at ?? '0');
  const contacted = all.filter((c) => ['submitting', 'accepted', 'sent', 'unknown'].includes(c.status)).sort(byTime);
  const planned = all.filter((c) => ['scheduled', 'held', 'waiting'].includes(c.status)).sort((a, b) => -byTime(a, b));
  const leads = await tx.execute<{
    id: string;
    name: string | null;
    title: string | null;
    company: string | null;
    archived: boolean;
    prior_state: string;
    prior_last: string | null;
  }>(sql`
    select l.id, coalesce(l.full_name, nullif(trim(concat_ws(' ', l.first_name, l.last_name)), '')) as name,
           l.title, l.company, l.archived_at is not null as archived,
           l.prior_state, to_char(l.prior_last_contact_on, 'YYYY-MM-DD') as prior_last
      from coldoutbox.leads l
     where l.workspace_id = ${workspaceId} and l.email_hash = ${emailHash}
     limit 1`);
  const lead = leads.rows[0];
  // Campaign membership, as the outreach history reads it: enrolled and not removed, in a campaign not deleted.
  const memberships = lead
    ? await tx.execute<{ id: string; name: string; status: 'draft' | 'archived'; run_state: string }>(sql`
        select c.id, c.name, c.status, c.run_state
          from coldoutbox.campaign_enrollments e
          join coldoutbox.campaigns c on c.workspace_id = e.workspace_id and c.id = e.campaign_id
         where e.workspace_id = ${workspaceId} and e.lead_id = ${lead.id} and e.removed_at is null
           and c.deleted_at is null
         order by c.updated_at desc limit 20`)
    : { rows: [] };
  const suppression = await tx.execute<{ reason: string }>(sql`
    select reason from coldoutbox.suppressions
     where workspace_id = ${workspaceId} and email_hash = ${emailHash} and withdrawn_at is null limit 1`);
  // Replies: a human message received in one of this person's conversations (sent ones or the lead's).
  const replies = await tx.execute<{ at: string; conversation_id: string; mailbox_id: string }>(sql`
    select m.received_at::text as at, m.conversation_id, m.mailbox_id from coldoutbox.mail_messages m
     where m.workspace_id = ${workspaceId} and m.direction = 'inbound' and m.auto_kind is null and m.removed_at is null
       and not exists (select 1 from coldoutbox.mail_conversations w where w.id = m.conversation_id and w.warmup)
       and m.conversation_id in (
         select i.conversation_id from coldoutbox.send_intents i
          where i.workspace_id = ${workspaceId} and i.email_hash = ${emailHash} and i.conversation_id is not null
         union
         select cl.conversation_id from coldoutbox.conversation_leads cl
           join coldoutbox.leads l on l.workspace_id = cl.workspace_id and l.id = cl.lead_id
          where cl.workspace_id = ${workspaceId} and l.email_hash = ${emailHash})
     order by m.received_at desc limit 1`);
  const reply = replies.rows[0];
  const sent = (id: string) => contacted.filter((c) => c.campaignId === id).length;
  return {
    contacted,
    planned,
    replied: reply
      ? { at: new Date(reply.at).toISOString(), conversationId: reply.conversation_id, mailboxId: reply.mailbox_id }
      : null,
    lead: lead
      ? {
          id: lead.id,
          name: lead.name,
          title: lead.title,
          company: lead.company,
          archived: lead.archived,
          priorState: lead.prior_state,
          priorLastContactOn: lead.prior_last,
        }
      : null,
    campaigns: memberships.rows.map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      runState: m.run_state,
      sent: sent(m.id),
    })),
    suppression: suppression.rows[0]?.reason ?? null,
  };
}
/**
 * Change a confirmed manual email that was not handed to the provider yet (scheduled or on hold): its
 * subject, text, confirmation and time. Run with the reservation lock and the intent row locked, so the
 * worker's decision cannot interleave. False when it was handed over meanwhile (nothing changed).
 */
export async function updateManualIntent(
  tx: Transaction,
  input: { workspaceId: string; intentId: string; subject: string; body: string; fingerprint: string; dueAt: Date },
): Promise<boolean> {
  const res = await tx.execute(sql`
    update coldoutbox.send_intents
       set subject = ${input.subject}, body = ${input.body}, fingerprint = ${input.fingerprint}, status = 'scheduled',
           reason = null, due_at = ${input.dueAt.toISOString()}::timestamptz, updated_at = now()
     where workspace_id = ${input.workspaceId} and id = ${input.intentId} and kind = 'manual'
       and status in ('scheduled', 'held')`);
  if ((res.rowCount ?? 0) === 0) return false;
  await armIntent(tx, input.workspaceId, input.intentId, input.dueAt);
  return true;
}

/** The latest message reserved to this person in the last 24 hours (campaign steps and manual emails). */
export async function recentContactReservation(
  tx: Transaction,
  workspaceId: string,
  emailHash: string,
  excludeIntentId: string | null,
): Promise<Date | null> {
  const rows = await tx.execute<{ at: string | null }>(sql`
    select max(reserved_at)::text as at from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and email_hash = ${emailHash} and kind in ('campaign', 'manual')
       and reserved_at > now() - interval '24 hours'
       ${excludeIntentId ? sql`and id <> ${excludeIntentId}::uuid` : sql``}`);
  const at = rows.rows[0]?.at;
  return at ? new Date(at) : null;
}

/** Who connected each mailbox of the workspace (the person who decides who may use it). */
export async function mailboxConnectors(tx: Transaction, workspaceId: string): Promise<Map<string, string>> {
  const rows = await tx.execute<{ id: string; connected_by: string }>(sql`
    select id, connected_by from coldoutbox.mailboxes where workspace_id = ${workspaceId}`);
  return new Map(rows.rows.map((r) => [r.id, r.connected_by]));
}

export interface ManualRecipientRow {
  email: string;
  emailHash: string;
  name: string | null;
  leadId: string | null;
  emails: number;
  lastContactedAt: string;
  lastMailbox: string;
  repliedAt: string | null;
  conversationId: string | null;
  conversationMailboxId: string | null;
}

/**
 * Manually saved leads: everyone a Compose email was accepted for by the provider (accepted or confirmed in
 * the Sent folder), one row per address however often they were written to, from the person's readable
 * mailboxes only: someone written to only from another mailbox is not listed or counted at all. Drafts, scheduled, held,
 * failed, cancelled and uncertain emails never appear. Computed from the sending history itself, so it can
 * neither duplicate nor drift; a regular lead with the same address is linked, never copied.
 */
export async function manualRecipients(
  tx: Transaction,
  workspaceId: string,
  input: {
    /** Mailboxes the person may read: everything listed (people, counts, dates, mailboxes, replies) comes only from these. */
    readableMailboxIds: readonly string[];
    search: string | null;
    /** One address only (a server-side check before acting on it). */
    emailHash?: string;
    limit?: number;
  },
): Promise<{ total: number; rows: ManualRecipientRow[] }> {
  if (input.readableMailboxIds.length === 0) return { total: 0, rows: [] };
  const search = input.search;
  const limit = input.limit ?? 500;
  const like = search ? `%${search.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const rows = await tx.execute<{
    email: string;
    email_hash: string;
    name: string | null;
    lead_id: string | null;
    emails: number;
    last_at: string;
    last_mailbox: string;
    replied_at: string | null;
    conversation_id: string | null;
    conversation_mailbox_id: string | null;
    total: number;
  }>(sql`
    with sent as (
      select i.email_hash, lower(i.recipient_email) as email, i.sender_email, i.mailbox_id, i.conversation_id,
             coalesce(i.accepted_at, i.sent_at) as at
        from coldoutbox.send_intents i
       where i.workspace_id = ${workspaceId} and i.kind = 'manual' and i.status in ('accepted', 'sent')
         and coalesce(i.accepted_at, i.sent_at) is not null
         and i.mailbox_id = any(${sql.param([...input.readableMailboxIds])}::uuid[])
         ${input.emailHash ? sql`and i.email_hash = ${input.emailHash}` : sql``}),
    people as (
      select distinct on (s.email_hash) s.email_hash, s.email, s.sender_email, s.at,
             (select count(*)::int from sent x where x.email_hash = s.email_hash) as emails
        from sent s order by s.email_hash, s.at desc),
    replies as (
      select s.email_hash, m.received_at, m.from_name, m.conversation_id, m.mailbox_id,
             row_number() over (partition by s.email_hash order by m.received_at desc) as n
        from sent s
        join coldoutbox.mail_messages m on m.workspace_id = ${workspaceId} and m.conversation_id = s.conversation_id
       where m.direction = 'inbound' and m.auto_kind is null and m.removed_at is null
         and m.mailbox_id = any(${sql.param([...input.readableMailboxIds])}::uuid[])),
    latest_conv as (
      select distinct on (s.email_hash) s.email_hash, s.conversation_id, s.mailbox_id
        from sent s where s.conversation_id is not null order by s.email_hash, s.at desc),
    listed as (
      select p.email, p.email_hash, p.emails, p.at, p.sender_email,
             l.id as lead_id,
             coalesce(l.full_name, nullif(trim(concat_ws(' ', l.first_name, l.last_name)), ''), r.from_name) as name,
             r.received_at as replied_at,
             coalesce(r.conversation_id, c.conversation_id) as conversation_id,
             coalesce(r.mailbox_id, c.mailbox_id) as conversation_mailbox_id
        from people p
        left join coldoutbox.leads l on l.workspace_id = ${workspaceId} and l.email_hash = p.email_hash
        left join replies r on r.email_hash = p.email_hash and r.n = 1
        left join latest_conv c on c.email_hash = p.email_hash)
    select email, email_hash, name, lead_id, emails, at::text as last_at, sender_email as last_mailbox,
           replied_at::text as replied_at, conversation_id, conversation_mailbox_id, count(*) over ()::int as total
      from listed
     where ${like ? sql`(email like ${like} or lower(coalesce(name, '')) like ${like})` : sql`true`}
     order by at desc
     limit ${limit}`);
  return {
    total: rows.rows[0]?.total ?? 0,
    rows: rows.rows.map((r) => ({
      email: r.email,
      emailHash: r.email_hash,
      name: r.name,
      leadId: r.lead_id,
      emails: r.emails,
      lastContactedAt: new Date(r.last_at).toISOString(),
      lastMailbox: r.last_mailbox,
      repliedAt: iso(r.replied_at),
      conversationId: r.conversation_id,
      conversationMailboxId: r.conversation_mailbox_id,
    })),
  };
}

/**
 * Why a manual email may be written to this address. Permission evidence comes first; a withdrawal asks for a
 * fresh decision; otherwise a message the person sent themselves is enough.
 */
export async function manualContactBasis(
  tx: Transaction,
  workspaceId: string,
  emailHash: string,
  email: string,
): Promise<ContactBasisState> {
  const rows = await tx.execute<{ permission: 'valid' | 'expired' | null; withdrawn: boolean; wrote: boolean }>(sql`
    select (select case when p.review_on < current_date then 'expired' else 'valid' end
              from coldoutbox.contact_permissions p
             where p.workspace_id = ${workspaceId} and p.email_hash = ${emailHash} and p.withdrawn_at is null) as permission,
           exists (select 1 from coldoutbox.contact_permissions p
             where p.workspace_id = ${workspaceId} and p.email_hash = ${emailHash} and p.withdrawn_at is not null) as withdrawn,
           exists (select 1 from coldoutbox.mail_messages m
             where m.workspace_id = ${workspaceId} and m.direction = 'inbound' and m.auto_kind is null
               and m.removed_at is null and m.from_address = lower(${email})
               and not exists (select 1 from coldoutbox.mail_conversations w
                 where w.id = m.conversation_id and w.warmup)) as wrote`);
  const r = rows.rows[0];
  if (r?.permission === 'valid') return 'recorded';
  if (r?.withdrawn && !r.permission) return 'withdrawn';
  if (r?.wrote) return 'conversation';
  return r?.permission === 'expired' ? 'expired' : 'missing';
}
