import { followUpDueAt, normalizeSettings, type CampaignSettings, type SequenceStep } from '@coldoutbox/core';
import { sql } from 'drizzle-orm';
import type { Transaction } from './client.ts';
import { nextScheduledDueAt } from './sending.ts';

/**
 * The times of scheduled follow-ups as reads may show them. A follow-up can be on record for a time before
 * its delay has passed (stored by an earlier version); the worker corrects such a row only when it reaches it.
 * Read-only: nothing here writes, and the delay itself is the core rule the worker applies.
 */

/**
 * Only the follow-ups whose stored time must not be shown. The value is the earliest eligible instant, an
 * estimate (a sending pattern may place the message later), or null when none can be determined: the previous
 * email is not confirmed as sent, or the schedule ends before the delay does.
 */
export type FollowUpTimes = ReadonlyMap<string, string | null>;

/**
 * The calendar arithmetic is pure but costly, and open pages poll these reads. Results are kept under everything
 * they depend on (the schedule, then the delay and the previous send), so a changed campaign never meets an old one.
 */
const computed = new Map<string, Map<string, number | null>>();
const COMPUTED_LIMIT = 50_000;
let computedSize = 0;

function earliestFollowUp(
  settings: CampaignSettings,
  schedule: string,
  step: SequenceStep,
  sentAt: number,
): number | null {
  const { delayDays } = step === 'follow_up_2' ? settings.sequence.followUp2 : settings.sequence.followUp1;
  const key = `${String(delayDays)}|${String(sentAt)}`;
  const known = computed.get(schedule)?.get(key);
  if (known !== undefined) return known;
  const at = followUpDueAt(settings, step, sentAt);
  if (computedSize >= COMPUTED_LIMIT) {
    computed.clear();
    computedSize = 0;
  }
  const group = computed.get(schedule) ?? new Map<string, number | null>();
  computed.set(schedule, group.set(key, at));
  computedSize += 1;
  return at;
}

export async function followUpTimes(
  tx: Transaction,
  workspaceId: string,
  scope: { campaignId?: string; intentIds?: string[] } = {},
): Promise<FollowUpTimes> {
  const times = new Map<string, string | null>();
  if (scope.intentIds?.length === 0) return times;
  // One query for every follow-up in scope with its previous step: never one per message.
  const rows = await tx.execute<{
    id: string;
    campaign_id: string;
    step: SequenceStep;
    due_at: string | null;
    sent_at: string | null;
  }>(sql`
    select i.id, i.campaign_id, i.step, i.due_at::text as due_at, p.sent_at::text as sent_at
      from coldoutbox.send_intents i
      left join coldoutbox.send_intents p
        on p.workspace_id = i.workspace_id and p.campaign_id = i.campaign_id and p.lead_id = i.lead_id
       and p.kind = 'campaign' and p.status = 'sent'
       and p.step = (case i.step when 'follow_up_2' then 'follow_up_1' else 'initial' end)
     where i.workspace_id = ${workspaceId} and i.kind = 'campaign' and i.status = 'scheduled' and i.step <> 'initial'
       ${scope.campaignId ? sql`and i.campaign_id = ${scope.campaignId}::uuid` : sql``}
       ${scope.intentIds ? sql`and i.id = any(${sql.param(scope.intentIds)}::uuid[])` : sql``}`);
  if (rows.rows.length === 0) return times;
  const campaignIds = [...new Set(rows.rows.map((r) => r.campaign_id))];
  const campaigns = await tx.execute<{ id: string; settings: unknown }>(sql`
    select id, settings from coldoutbox.campaigns
     where workspace_id = ${workspaceId} and id = any(${sql.param(campaignIds)}::uuid[])`);
  const settings = new Map<string, CampaignSettings>(campaigns.rows.map((c) => [c.id, normalizeSettings(c.settings)]));
  const schedules = new Map([...settings].map(([id, s]) => [id, JSON.stringify(s.schedule)]));
  for (const r of rows.rows) {
    const s = settings.get(r.campaign_id);
    const earliest =
      s && r.sent_at ? earliestFollowUp(s, schedules.get(r.campaign_id) ?? '', r.step, Date.parse(r.sent_at)) : null;
    if (earliest !== null && r.due_at !== null && Date.parse(r.due_at) >= earliest) continue;
    times.set(r.id, earliest === null ? null : new Date(earliest).toISOString());
  }
  return times;
}

/** When the campaign's next scheduled message can go, and whether that is an estimate. */
export async function nextPlannedDue(
  tx: Transaction,
  workspaceId: string,
  campaignId: string,
): Promise<{ at: string | null; estimated: boolean }> {
  const times = await followUpTimes(tx, workspaceId, { campaignId });
  const stored = await nextScheduledDueAt(tx, workspaceId, campaignId, [...times.keys()]);
  let next = { at: stored, estimated: false };
  for (const at of times.values())
    if (at !== null && (next.at === null || at < next.at)) next = { at, estimated: true };
  return next;
}
