import { sql } from 'drizzle-orm';
import {
  localToUtc,
  mailboxLimitKey,
  domainLimitKey,
  isPersonalGoogleAddress,
  isRole,
  can,
  isoWeekday,
  pickTestRecipients,
  rampToday,
  wallTime,
  withOptOutFooter,
  MIN_GAP_MS,
  type Ramp,
  type RampConfig,
  type TestScheduleConfig,
} from '@coldoutbox/core';
import type { Transaction } from './client.ts';
import { emailHash } from './leads.ts';
import {
  armIntent,
  getSendingState,
  insertIntents,
  insertPlacementTest,
  lockReservations,
  mailboxForSending,
  memberMaySend,
} from './sending.ts';

/**
 * Warm-up storage: per-mailbox ramps and the workspace's scheduled delivery tests. Callers run inside
 * withDbContext() with the workspace set; the worker's scheduler context only lists the workspaces that
 * have an active schedule. Every change takes the reservation lock, the lock the worker holds while it
 * checks limits, so a change and a send never interleave.
 */

const textArray = (values: readonly string[]) => sql`${sql.param(values)}::text[]`;
const uuidArray = (values: readonly string[]) => sql`${sql.param(values)}::uuid[]`;
const intArray = (values: readonly number[]) => sql`${sql.param(values)}::smallint[]`;
const iso = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

// ---------------------------------------------------------------------------
// Ramps
// ---------------------------------------------------------------------------

export interface RampRow extends Ramp {
  mailboxKey: string;
  /** The first warning since the current stretch began, or null. */
  heldAt: number | null;
}

/**
 * Every ramp of the workspace (or of the given addresses) with the warning that holds it: a sending hold
 * on the mailbox or its domain, or a permanent delivery failure of one of its messages, since the ramp
 * last started or resumed.
 */
export async function listRamps(
  tx: Transaction,
  workspaceId: string,
  keys: readonly string[] | null = null,
): Promise<RampRow[]> {
  const only = keys ? sql`and r.mailbox_key = any(${textArray(keys)})` : sql``;
  const rows = await tx.execute<{
    mailbox_key: string;
    start_daily: number;
    target_daily: number;
    duration_days: number;
    start_date: string;
    send_days: number[];
    window_start: number;
    window_end: number;
    time_zone: string;
    state: 'active' | 'paused';
    progress_days: number;
    running_since: string | null;
    held_at: string | null;
  }>(sql`
    select r.mailbox_key, r.start_daily, r.target_daily, r.duration_days, to_char(r.start_date, 'YYYY-MM-DD') as start_date,
           r.send_days, r.window_start, r.window_end, r.time_zone, r.state, r.progress_days,
           r.running_since::text as running_since,
           case when r.running_since is null then null else least(
             (select min(greatest(h.created_at, r.running_since)) from coldoutbox.protection_holds h
               where h.workspace_id = r.workspace_id and (h.released_at is null or h.created_at >= r.running_since)
                 and ((h.scope = 'mailbox' and lower(h.target_key) = r.mailbox_key)
                   or (h.scope = 'domain' and lower(h.target_key) = split_part(r.mailbox_key, '@', 2)))),
             (select min(e.occurred_at) from coldoutbox.send_intents i
                join coldoutbox.recipient_events e on e.workspace_id = i.workspace_id and e.recipient_hash = i.email_hash
               where i.workspace_id = r.workspace_id and lower(i.sender_email) = r.mailbox_key and i.accepted_at is not null
                 and e.kind = 'delivery_failure' and e.category = 'permanent'
                 and e.occurred_at >= i.accepted_at - interval '1 minute' and e.occurred_at >= r.running_since)
           )::text end as held_at
      from coldoutbox.mailbox_ramps r
     where r.workspace_id = ${workspaceId} ${only}
     order by r.mailbox_key`);
  return rows.rows.map((r) => ({
    mailboxKey: r.mailbox_key,
    startDaily: r.start_daily,
    targetDaily: r.target_daily,
    durationDays: r.duration_days,
    startDate: r.start_date,
    sendDays: r.send_days.map(Number),
    windowStart: r.window_start,
    windowEnd: r.window_end,
    timeZone: r.time_zone,
    state: r.state,
    progressDays: r.progress_days,
    runningSince: r.running_since === null ? null : Date.parse(r.running_since),
    heldAt: r.held_at === null ? null : Date.parse(r.held_at),
  }));
}

/** Today's ramp allowance of one address, or null without a ramp. */
export async function rampAllowanceToday(
  tx: Transaction,
  workspaceId: string,
  senderEmail: string,
  now: number = Date.now(),
): Promise<number | null> {
  const [ramp] = await listRamps(tx, workspaceId, [mailboxLimitKey(senderEmail)]);
  return ramp ? rampToday(ramp, now, ramp.heldAt).allowance : null;
}

/** Start (or restart from day 1) the ramp of each address. */
export async function saveRamps(
  tx: Transaction,
  input: { workspaceId: string; userId: string; emails: readonly string[]; config: RampConfig },
): Promise<void> {
  const c = input.config;
  await lockReservations(tx, input.workspaceId);
  for (const email of input.emails) {
    await tx.execute(sql`
      insert into coldoutbox.mailbox_ramps (workspace_id, mailbox_key, start_daily, target_daily, duration_days,
        start_date, send_days, window_start, window_end, time_zone, state, progress_days, running_since, updated_by)
      values (${input.workspaceId}, ${mailboxLimitKey(email)}, ${c.startDaily}, ${c.targetDaily}, ${c.durationDays},
        ${c.startDate}::date, ${intArray(c.sendDays)}, ${c.windowStart}, ${c.windowEnd}, ${c.timeZone}, 'active', 0,
        now(), ${input.userId})
      on conflict (workspace_id, mailbox_key) do update set start_daily = excluded.start_daily,
        target_daily = excluded.target_daily, duration_days = excluded.duration_days, start_date = excluded.start_date,
        send_days = excluded.send_days, window_start = excluded.window_start, window_end = excluded.window_end,
        time_zone = excluded.time_zone, state = 'active', progress_days = 0, running_since = now(),
        updated_by = excluded.updated_by, updated_at = now()`);
  }
}

/**
 * Pause, resume or stop ramps. Pausing keeps today's allowance; resuming continues from it (also after a
 * warning held the ramp); stopping removes the ramp, so the mailbox returns to its normal limit.
 */
export async function changeRamps(
  tx: Transaction,
  input: {
    workspaceId: string;
    userId: string;
    emails: readonly string[];
    action: 'pause' | 'resume' | 'stop';
    now?: number;
  },
): Promise<number> {
  await lockReservations(tx, input.workspaceId);
  const ramps = await listRamps(tx, input.workspaceId, input.emails.map(mailboxLimitKey));
  const now = input.now ?? Date.now();
  let changed = 0;
  for (const r of ramps) {
    if (input.action === 'stop') {
      await tx.execute(sql`
        delete from coldoutbox.mailbox_ramps
         where workspace_id = ${input.workspaceId} and mailbox_key = ${r.mailboxKey}`);
    } else {
      // Resume applies to a paused ramp or one held by a warning; anything else is left alone.
      if (input.action === 'pause' ? r.state === 'paused' : r.state === 'active' && r.heldAt === null) continue;
      const index = rampToday(r, now, r.heldAt).day - 1;
      const state = input.action === 'pause' ? 'paused' : 'active';
      await tx.execute(sql`
        update coldoutbox.mailbox_ramps
           set state = ${state}, progress_days = ${index},
               running_since = case when ${state} = 'active' then ${new Date(now).toISOString()}::timestamptz end,
               updated_by = ${input.userId}, updated_at = now()
         where workspace_id = ${input.workspaceId} and mailbox_key = ${r.mailboxKey}`);
    }
    changed += 1;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Test recipients
// ---------------------------------------------------------------------------

export interface TestRecipientRow {
  id: string;
  address: string;
  label: string | null;
  addedAt: string;
  consentAt: string | null;
  disabledAt: string | null;
  lastTestedAt: string | null;
  /** On the do-not-contact list (they asked to stop, or the address failed). Never written to. */
  blocked: boolean;
  isLead: boolean;
}

export async function listTestRecipients(tx: Transaction, workspaceId: string): Promise<TestRecipientRow[]> {
  const rows = await tx.execute<{
    id: string;
    address: string;
    label: string | null;
    added_at: string;
    consent_at: string | null;
    disabled_at: string | null;
    last_tested_at: string | null;
    is_lead: boolean;
  }>(sql`
    with last as (
      select recipient_email, max(coalesce(submitted_at, due_at, created_at)) as at from coldoutbox.send_intents
       where workspace_id = ${workspaceId} and kind = 'placement_test' and status not in ('cancelled', 'failed')
       group by recipient_email)
    select a.id, a.address, a.label, a.added_at::text as added_at, a.consent_at::text as consent_at,
           a.disabled_at::text as disabled_at, last.at::text as last_tested_at,
           exists (select 1 from coldoutbox.leads l where l.workspace_id = a.workspace_id and l.email_key = a.address) as is_lead
      from coldoutbox.placement_test_addresses a left join last on last.recipient_email = a.address
     where a.workspace_id = ${workspaceId} and a.removed_at is null
     order by a.address`);
  const hashes = rows.rows.map((r) => emailHash(workspaceId, r.address));
  const blocked = hashes.length
    ? await tx.execute<{ email_hash: string }>(sql`
        select email_hash from coldoutbox.suppressions
         where workspace_id = ${workspaceId} and withdrawn_at is null and email_hash = any(${textArray(hashes)})`)
    : { rows: [] };
  const off = new Set(blocked.rows.map((r) => r.email_hash));
  return rows.rows.map((r) => ({
    id: r.id,
    address: r.address,
    label: r.label,
    addedAt: iso(r.added_at) ?? '',
    consentAt: iso(r.consent_at),
    disabledAt: iso(r.disabled_at),
    lastTestedAt: iso(r.last_tested_at),
    blocked: off.has(emailHash(workspaceId, r.address)),
    isLead: r.is_lead,
  }));
}

/** Add a consenting recipient, or record consent on one already listed. */
export async function addTestRecipient(
  tx: Transaction,
  input: { workspaceId: string; userId: string; address: string; label: string | null },
): Promise<void> {
  await tx.execute(sql`
    insert into coldoutbox.placement_test_addresses (workspace_id, address, added_by, label, consent_at, consent_by)
    values (${input.workspaceId}, ${input.address}, ${input.userId}, ${input.label}, now(), ${input.userId})
    on conflict (workspace_id, address) where removed_at is null
    do update set label = excluded.label, consent_at = now(), consent_by = excluded.consent_by, disabled_at = null`);
}

export async function updateTestRecipient(
  tx: Transaction,
  input: { workspaceId: string; id: string; label?: string | null; enabled?: boolean },
): Promise<string | null> {
  const label = input.label === undefined ? sql`label` : sql`${input.label}`;
  const disabled =
    input.enabled === undefined ? sql`disabled_at` : input.enabled ? sql`null` : sql`coalesce(disabled_at, now())`;
  const res = await tx.execute<{ address: string }>(sql`
    update coldoutbox.placement_test_addresses set label = ${label}, disabled_at = ${disabled}
     where workspace_id = ${input.workspaceId} and id = ${input.id} and removed_at is null
     returning address`);
  return res.rows[0]?.address ?? null;
}

/** Whether the address is an enabled test recipient, and whether their consent is recorded. */
export async function testRecipientState(
  tx: Transaction,
  workspaceId: string,
  address: string,
): Promise<{ enabled: boolean; consented: boolean }> {
  const rows = await tx.execute<{ consented: boolean }>(sql`
    select consent_at is not null as consented from coldoutbox.placement_test_addresses
     where workspace_id = ${workspaceId} and address = ${address} and removed_at is null and disabled_at is null`);
  return { enabled: rows.rows.length > 0, consented: rows.rows[0]?.consented ?? false };
}

/** Personal Gmail is allowed for a delivery test only with recorded consent. */
export async function mayTestAddress(tx: Transaction, workspaceId: string, address: string): Promise<boolean> {
  const state = await testRecipientState(tx, workspaceId, address);
  return state.enabled && (state.consented || !isPersonalGoogleAddress(address));
}

// ---------------------------------------------------------------------------
// The test schedule
// ---------------------------------------------------------------------------

export interface WarmupScheduleRow extends TestScheduleConfig {
  state: 'off' | 'active' | 'paused';
  revision: number;
  activatedBy: string | null;
  activatedAt: string | null;
}

export async function getWarmupSchedule(tx: Transaction, workspaceId: string): Promise<WarmupScheduleRow | null> {
  const rows = await tx.execute<{
    state: WarmupScheduleRow['state'];
    revision: number;
    mailbox_ids: string[];
    tests_per_mailbox: number;
    recipient_gap_days: number;
    send_days: number[];
    window_start: number;
    window_end: number;
    time_zone: string;
    subject: string;
    body: string;
    activated_by: string | null;
    activated_at: string | null;
  }>(sql`
    select state, revision, mailbox_ids, tests_per_mailbox, recipient_gap_days, send_days, window_start, window_end,
           time_zone, subject, body, activated_by, activated_at::text as activated_at
      from coldoutbox.warmup_schedules where workspace_id = ${workspaceId}`);
  const r = rows.rows[0];
  return r
    ? {
        state: r.state,
        revision: r.revision,
        mailboxIds: r.mailbox_ids,
        testsPerMailbox: r.tests_per_mailbox,
        recipientGapDays: r.recipient_gap_days,
        sendDays: r.send_days.map(Number),
        windowStart: r.window_start,
        windowEnd: r.window_end,
        timeZone: r.time_zone,
        subject: r.subject,
        body: r.body,
        activatedBy: r.activated_by,
        activatedAt: iso(r.activated_at),
      }
    : null;
}

/** Cancel every queued scheduled test (nothing handed to the provider is touched). */
export async function cancelScheduledTests(tx: Transaction, workspaceId: string): Promise<number> {
  const res = await tx.execute<{ id: string }>(sql`
    update coldoutbox.send_intents i set status = 'cancelled', reason = 'test_schedule_changed', updated_at = now()
      from coldoutbox.placement_tests t
     where i.workspace_id = ${workspaceId} and t.workspace_id = i.workspace_id and t.intent_id = i.id
       and t.schedule_revision is not null and i.status in ('waiting', 'scheduled', 'held')
     returning i.id`);
  const ids = res.rows.map((r) => r.id);
  if (ids.length > 0)
    await tx.execute(sql`
      delete from coldoutbox.send_schedule where workspace_id = ${workspaceId} and intent_id = any(${uuidArray(ids)})`);
  return ids.length;
}

/** Save the schedule. It is off afterwards: a changed schedule or message needs a new confirmation. */
export async function saveWarmupSchedule(
  tx: Transaction,
  input: { workspaceId: string; userId: string; config: TestScheduleConfig },
): Promise<void> {
  const c = input.config;
  await lockReservations(tx, input.workspaceId);
  await cancelScheduledTests(tx, input.workspaceId);
  await tx.execute(sql`
    insert into coldoutbox.warmup_schedules (workspace_id, mailbox_ids, tests_per_mailbox, recipient_gap_days,
      send_days, window_start, window_end, time_zone, subject, body, updated_by)
    values (${input.workspaceId}, ${uuidArray(c.mailboxIds)}, ${c.testsPerMailbox}, ${c.recipientGapDays},
      ${intArray(c.sendDays)}, ${c.windowStart}, ${c.windowEnd}, ${c.timeZone}, ${c.subject}, ${c.body}, ${input.userId})
    on conflict (workspace_id) do update set state = 'off', revision = coldoutbox.warmup_schedules.revision + 1,
      mailbox_ids = excluded.mailbox_ids, tests_per_mailbox = excluded.tests_per_mailbox,
      recipient_gap_days = excluded.recipient_gap_days, send_days = excluded.send_days,
      window_start = excluded.window_start, window_end = excluded.window_end, time_zone = excluded.time_zone,
      subject = excluded.subject, body = excluded.body, activated_by = null, activated_at = null,
      updated_by = excluded.updated_by, updated_at = now()`);
}

/** Activate (confirming this exact revision), pause or stop. False when the revision is no longer current. */
export async function setWarmupScheduleState(
  tx: Transaction,
  input: { workspaceId: string; userId: string; action: 'activate' | 'pause' | 'stop'; revision?: number },
): Promise<boolean> {
  await lockReservations(tx, input.workspaceId);
  if (input.action === 'activate') {
    const res = await tx.execute(sql`
      update coldoutbox.warmup_schedules set state = 'active', activated_by = ${input.userId}, activated_at = now(),
             updated_by = ${input.userId}, updated_at = now()
       where workspace_id = ${input.workspaceId} and revision = ${input.revision ?? -1}`);
    return (res.rowCount ?? 0) > 0;
  }
  await cancelScheduledTests(tx, input.workspaceId);
  const state = input.action === 'pause' ? 'paused' : 'off';
  const res = await tx.execute(sql`
    update coldoutbox.warmup_schedules set state = ${state}, updated_by = ${input.userId}, updated_at = now()
     where workspace_id = ${input.workspaceId} and ${input.action === 'pause' ? sql`state = 'active'` : sql`state <> 'off'`}`);
  return (res.rowCount ?? 0) > 0;
}

/** Workspaces with an active test schedule (scheduler context: IDs only). */
export async function activeWarmupWorkspaces(tx: Transaction): Promise<string[]> {
  const rows = await tx.execute<{ workspace_id: string }>(sql`
    select workspace_id from coldoutbox.warmup_schedules where state = 'active'`);
  return rows.rows.map((r) => r.workspace_id);
}

/** The worker's final check for one scheduled test, under the reservation lock. Null: it may go. */
export async function scheduledTestProblem(
  tx: Transaction,
  input: {
    workspaceId: string;
    intentId: string;
    mailboxId: string;
    address: string;
    dueAt: string | null;
    now: number;
  },
): Promise<
  | { scheduled: false }
  | {
      scheduled: true;
      cancel: 'test_schedule_changed' | 'test_window_passed' | 'test_recipient_not_due' | null;
      /** Earliest time the mailbox gap allows. */
      notBefore: number;
    }
> {
  const rows = await tx.execute<{ schedule_revision: number | null }>(sql`
    select schedule_revision from coldoutbox.placement_tests
     where workspace_id = ${input.workspaceId} and intent_id = ${input.intentId}`);
  const revision = rows.rows[0]?.schedule_revision ?? null;
  if (revision === null) return { scheduled: false };
  const done = (cancel: 'test_schedule_changed' | 'test_window_passed' | 'test_recipient_not_due') => ({
    scheduled: true as const,
    cancel,
    notBefore: 0,
  });
  const s = await getWarmupSchedule(tx, input.workspaceId);
  if (!s || s.state !== 'active' || s.revision !== revision || !s.mailboxIds.includes(input.mailboxId))
    return done('test_schedule_changed');
  const now = wallTime(s.timeZone, input.now);
  const due = input.dueAt ? wallTime(s.timeZone, Date.parse(input.dueAt)).date : now.date;
  if (due !== now.date || now.minutes < s.windowStart || now.minutes >= s.windowEnd) return done('test_window_passed');
  const state = await testRecipientState(tx, input.workspaceId, input.address);
  if (!state.enabled || !state.consented) return done('test_recipient_not_due');
  const recent = await tx.execute<{ at: string }>(sql`
    select coalesce(submitted_at, reserved_at)::text as at from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and kind = 'placement_test' and recipient_email = ${input.address}
       and id <> ${input.intentId} and reserved_at is not null
     order by reserved_at desc limit 1`);
  const last = recent.rows[0]?.at;
  if (last) {
    const lastDay = wallTime(s.timeZone, Date.parse(last)).date;
    if ((Date.parse(now.date) - Date.parse(lastDay)) / 86_400_000 < s.recipientGapDays)
      return done('test_recipient_not_due');
  }
  // Scheduled tests keep the mailbox's gap after any message, so they never leave in a burst.
  const box = await tx.execute<{ at: string | null }>(sql`
    select max(reserved_at)::text as at from coldoutbox.send_intents
     where workspace_id = ${input.workspaceId} and mailbox_id = ${input.mailboxId} and id <> ${input.intentId}
       and reserved_at > now() - interval '24 hours'`);
  const at = box.rows[0]?.at;
  return { scheduled: true, cancel: null, notBefore: at ? Date.parse(at) + MIN_GAP_MS : 0 };
}

/**
 * Queue today's scheduled tests of one workspace, inside its sending window. Safe to call repeatedly and
 * from several workers: a recipient has one operation key per local day. Nothing is queued for a day that
 * has passed, and nothing is queued just to use an allowance. Returns how many were queued.
 */
export async function queueWarmupTests(
  tx: Transaction,
  workspaceId: string,
  input: { now: number; simulated: boolean },
): Promise<number> {
  await lockReservations(tx, workspaceId);
  const s = await getWarmupSchedule(tx, workspaceId);
  if (!s || s.state !== 'active' || !s.activatedBy) return 0;
  if ((await getSendingState(tx, workspaceId)).stoppedAt) return 0;
  const { date, minutes } = wallTime(s.timeZone, input.now);
  if (!s.sendDays.includes(isoWeekday(date)) || minutes < s.windowStart || minutes >= s.windowEnd) return 0;

  const planned = await tx.execute<{ mailbox_id: string; n: number }>(sql`
    select mailbox_id, count(*)::int as n from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and kind = 'placement_test' and operation_key like ${`warmup:${date}:%`}
     group by mailbox_id`);
  const used = new Map(planned.rows.map((r) => [r.mailbox_id, r.n]));
  const mailboxes = new Map<string, NonNullable<Awaited<ReturnType<typeof mailboxForSending>>>>();
  for (const id of s.mailboxIds) {
    if (s.testsPerMailbox - (used.get(id) ?? 0) <= 0) continue;
    const m = await mailboxForSending(tx, workspaceId, id);
    if (!m || m.status !== 'connected' || !m.canSend || m.held || m.domainHeld || m.simulated !== input.simulated)
      continue;
    const member = await memberMaySend(tx, workspaceId, s.activatedBy, id);
    if (!member || !isRole(member.role) || !can(member.role, 'placement.test')) continue;
    mailboxes.set(id, m);
  }
  if (mailboxes.size === 0) return 0;

  const recipients = (await listTestRecipients(tx, workspaceId)).filter(
    (r) => r.consentAt && !r.disabledAt && !r.blocked && !r.isLead,
  );
  const picks = pickTestRecipients({
    room: [...mailboxes.keys()].map((id) => ({ mailboxId: id, room: s.testsPerMailbox - (used.get(id) ?? 0) })),
    recipients: recipients.map((r) => ({
      address: r.address,
      lastTested: r.lastTestedAt ? wallTime(s.timeZone, Date.parse(r.lastTestedAt)).date : null,
    })),
    today: date,
    gapDays: s.recipientGapDays,
  });
  if (picks.length === 0) return 0;

  // Spread each mailbox's messages evenly over what is left of the window.
  const total = new Map<string, number>();
  for (const p of picks) total.set(p.mailboxId, (total.get(p.mailboxId) ?? 0) + 1);
  const slot = new Map<string, number>();
  const end = localToUtc(date, s.windowEnd, s.timeZone).at;
  let queued = 0;
  for (const pick of picks) {
    const m = mailboxes.get(pick.mailboxId);
    if (!m) continue;
    const k = slot.get(m.id) ?? 0;
    slot.set(m.id, k + 1);
    const due = new Date(input.now + Math.floor((Math.max(0, end - input.now) * k) / (total.get(m.id) ?? 1)));
    const hash = emailHash(workspaceId, pick.address);
    const [id] = await insertIntents(tx, workspaceId, [
      {
        kind: 'placement_test',
        operationKey: `warmup:${date}:${hash.slice(0, 32)}`,
        requestedBy: s.activatedBy,
        mailboxId: m.id,
        senderEmail: m.email,
        senderDomain: m.domain,
        recipientEmail: pick.address,
        emailHash: hash,
        subject: s.subject.replace(/[\r\n]+/g, ' ').trim(),
        body: withOptOutFooter(s.body),
        status: 'scheduled',
        dueAt: due,
        simulated: m.simulated,
      },
    ]);
    if (!id) continue;
    await insertPlacementTest(tx, {
      workspaceId,
      intentId: id,
      mailboxId: m.id,
      senderDomain: domainLimitKey(m.domain),
      address: pick.address,
      userId: s.activatedBy,
      scheduleRevision: s.revision,
    });
    await armIntent(tx, workspaceId, id, due);
    queued += 1;
  }
  return queued;
}

// ---------------------------------------------------------------------------
// Results per mailbox
// ---------------------------------------------------------------------------

export interface TestSummaryRow {
  mailboxId: string;
  inbox: number;
  promotions: number;
  otherTab: number;
  spam: number;
  notReceived: number;
  pending: number;
}

/** What people recorded, per sending mailbox. Pending: accepted by the provider, not yet recorded. */
export async function testSummary(tx: Transaction, workspaceId: string): Promise<TestSummaryRow[]> {
  const rows = await tx.execute<{
    mailbox_id: string;
    inbox: number;
    promotions: number;
    other_tab: number;
    spam: number;
    not_received: number;
    pending: number;
  }>(sql`
    select t.mailbox_id,
           count(*) filter (where t.observed_folder in ('inbox', 'primary'))::int as inbox,
           count(*) filter (where t.observed_folder = 'promotions')::int as promotions,
           count(*) filter (where t.observed_folder = 'other_tab')::int as other_tab,
           count(*) filter (where t.observed_folder = 'spam')::int as spam,
           count(*) filter (where t.observed_folder = 'not_found')::int as not_received,
           count(*) filter (where t.observed_folder is null and i.status in ('accepted', 'sent'))::int as pending
      from coldoutbox.placement_tests t
      join coldoutbox.send_intents i on i.workspace_id = t.workspace_id and i.id = t.intent_id
     where t.workspace_id = ${workspaceId}
     group by t.mailbox_id`);
  return rows.rows.map((r) => ({
    mailboxId: r.mailbox_id,
    inbox: r.inbox,
    promotions: r.promotions,
    otherTab: r.other_tab,
    spam: r.spam,
    notReceived: r.not_received,
    pending: r.pending,
  }));
}

export async function mailboxSentLast24h(tx: Transaction, workspaceId: string): Promise<Map<string, number>> {
  const rows = await tx.execute<{ sender: string; n: number }>(sql`
    select lower(sender_email) as sender, count(*)::int as n from coldoutbox.send_intents
     where workspace_id = ${workspaceId} and reserved_at > now() - interval '24 hours'
     group by 1`);
  return new Map(rows.rows.map((r) => [r.sender, r.n]));
}
