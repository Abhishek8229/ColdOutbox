import { sql } from 'drizzle-orm';
import type { Transaction } from './client.ts';
import { genuine, genuineMailbox } from './context.ts';

/**
 * One contact's history in order (1.32): imports, campaign enrollment,
 * draft versions, approval decisions, every send step's handover and
 * outcome, replies and automatic answers, delivery reports, do-not-contact
 * entries, reply labels, interested handoffs and recorded outcomes. Each
 * event carries fixed codes and names, never message text. Mail events are
 * limited to the mailboxes the person may read.
 */

export type TimelineKind =
  | 'imported'
  | 'enrolled'
  | 'draft_version'
  | 'decision'
  | 'send'
  | 'reply'
  | 'automatic_reply'
  | 'delivery_report'
  | 'do_not_contact'
  | 'label'
  | 'handoff'
  | 'outcome';

export interface TimelineEvent {
  at: string;
  kind: TimelineKind;
  /** A fixed code describing the event (a status, decision, label or outcome). */
  code: string;
  step: string | null;
  campaignId: string | null;
  campaignName: string | null;
  actorName: string | null;
  detail: string | null;
}

export async function leadTimeline(
  tx: Transaction,
  input: { workspaceId: string; leadId: string; readableMailboxIds: string[]; limit?: number },
): Promise<TimelineEvent[]> {
  const ws = input.workspaceId;
  const lead = input.leadId;
  const mailboxes = sql`${sql.param(input.readableMailboxIds)}::uuid[]`;
  const rows = await tx.execute<{
    at: string;
    kind: TimelineKind;
    code: string;
    step: string | null;
    campaign_id: string | null;
    campaign_name: string | null;
    actor_name: string | null;
    detail: string | null;
  }>(sql`
    with l as (select id, email_hash, email_key from coldoutbox.leads where workspace_id = ${ws} and id = ${lead})
    select * from (
      select r.added_at as at, 'imported'::text as kind, 'imported' as code, null::text as step,
             null::uuid as campaign_id, null::text as campaign_name, null::text as actor_name, src.name as detail
        from coldoutbox.lead_source_rows r
        left join coldoutbox.sources src on src.workspace_id = r.workspace_id and src.id = r.source_id
       where r.workspace_id = ${ws} and r.lead_id = ${lead}
      union all
      select e.added_at, 'enrolled', case when e.removed_at is null then 'enrolled' else 'removed_later' end, null,
             e.campaign_id, c.name, u.display_name, e.source
        from coldoutbox.campaign_enrollments e
        join coldoutbox.campaigns c on c.workspace_id = e.workspace_id and c.id = e.campaign_id
        left join coldoutbox.users u on u.id = e.added_by
       where e.workspace_id = ${ws} and e.lead_id = ${lead}
      union all
      select d.created_at, 'draft_version', case when d.reverted then 'reverted' else d.origin end, d.step,
             d.campaign_id, c.name, u.display_name, null
        from coldoutbox.campaign_draft_edits d
        join coldoutbox.campaigns c on c.workspace_id = d.workspace_id and c.id = d.campaign_id
        left join coldoutbox.users u on u.id = d.created_by
       where d.workspace_id = ${ws} and d.lead_id = ${lead}
      union all
      select d.decided_at, 'decision', d.decision, d.step, d.campaign_id, c.name, u.display_name,
             case when d.batch_id is not null then 'batch' else d.mode end
        from coldoutbox.campaign_decisions d
        join coldoutbox.campaigns c on c.workspace_id = d.workspace_id and c.id = d.campaign_id
        left join coldoutbox.users u on u.id = d.decided_by
       where d.workspace_id = ${ws} and d.lead_id = ${lead} and d.scope = 'message'
      union all
      select coalesce(i.sent_at, i.accepted_at, i.submitted_at, i.updated_at), 'send', i.status, i.step, i.campaign_id,
             c.name, null, i.sender_email || coalesce(' · variant ' || upper(i.variant), '')
        from coldoutbox.send_intents i
        left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
       where i.workspace_id = ${ws} and i.kind = 'campaign' and i.lead_id = ${lead} and ${genuine(sql`i.simulated`)}
         and (i.submitted_at is not null or i.status in ('cancelled', 'held', 'unknown', 'failed'))
      union all
      select i.submitted_at, 'send', 'submitted', i.step, i.campaign_id, c.name, null, i.sender_email
        from coldoutbox.send_intents i
        left join coldoutbox.campaigns c on c.workspace_id = i.workspace_id and c.id = i.campaign_id
       where i.workspace_id = ${ws} and i.kind = 'campaign' and i.lead_id = ${lead} and i.submitted_at is not null and ${genuine(sql`i.simulated`)}
         and i.status in ('accepted', 'sent')
      union all
      select m.received_at, case when m.auto_kind is null then 'reply' when m.auto_kind = 'delivery_report' then 'delivery_report' else 'automatic_reply' end,
             coalesce(m.auto_kind, 'human'), null, null, null, null, mb.email
        from coldoutbox.mail_messages m
        join l on true
        join coldoutbox.mailboxes mb on mb.workspace_id = m.workspace_id and mb.id = m.mailbox_id
       where m.workspace_id = ${ws} and m.direction = 'inbound' and m.removed_at is null and ${genuine(sql`mb.simulated`)}
         and m.mailbox_id = any(${mailboxes})
         and (m.from_address = l.email_key or exists (select 1 from coldoutbox.conversation_leads cl
               where cl.workspace_id = m.workspace_id and cl.conversation_id = m.conversation_id and cl.lead_id = l.id))
      union all
      select re.occurred_at, 'delivery_report', coalesce(re.category, re.kind), null, null, null, null, re.status_code
        from coldoutbox.recipient_events re join l on true
       where re.workspace_id = ${ws} and re.recipient_hash = l.email_hash and re.kind = 'delivery_failure' and ${genuineMailbox(sql`re.mailbox_id`)}
      union all
      select s.created_at, 'do_not_contact', s.reason, null, null, null, u.display_name,
             case when s.withdrawn_at is not null then 'withdrawn' else null end
        from coldoutbox.suppressions s join l on true
        left join coldoutbox.users u on u.id = s.created_by
       where s.workspace_id = ${ws} and s.email_hash = l.email_hash
      union all
      select r.created_at, 'label', r.label, null, null, null, u.display_name, r.source
        from coldoutbox.reply_labels r
        left join coldoutbox.users u on u.id = r.set_by
       where r.workspace_id = ${ws} and r.lead_id = ${lead} and r.mailbox_id = any(${mailboxes})
      union all
      select h.marked_at, 'handoff', 'interested', null, null, null, u.display_name, null
        from coldoutbox.conversation_handoffs h
        left join coldoutbox.users u on u.id = h.marked_by
       where h.workspace_id = ${ws} and h.lead_id = ${lead} and h.mailbox_id = any(${mailboxes})
      union all
      select o.recorded_at, 'outcome', o.outcome, null, o.campaign_id, c.name, u.display_name,
             case when o.withdrawn_at is not null then 'withdrawn' else null end
        from coldoutbox.contact_outcomes o
        left join coldoutbox.campaigns c on c.workspace_id = o.workspace_id and c.id = o.campaign_id
        left join coldoutbox.users u on u.id = o.recorded_by
       where o.workspace_id = ${ws} and o.lead_id = ${lead}
    ) t
    where t.at is not null
    order by t.at, t.kind
    limit ${input.limit ?? 300}`);
  return rows.rows.map((r) => ({
    at: new Date(r.at).toISOString(),
    kind: r.kind,
    code: r.code,
    step: r.step,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    actorName: r.actor_name,
    detail: r.detail,
  }));
}
