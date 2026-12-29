/**
 * S09: a synthetic installation for recovery tests and the self-hosting
 * rehearsal. Two workspaces with leads, do-not-contact entries, nine
 * mailboxes, messages in every open state, AI requests, drafting units, a
 * paid and an unsettled order, a trial grant and a viewer membership. Only
 * reserved example domains and generated IDs; run by the administrator, so
 * row security does not apply. Returned as plain SQL so the same seed runs
 * through node-postgres in tests and through psql in a container.
 */
import { randomUUID } from 'node:crypto';

export interface SeedIds {
  ownerA: string;
  ownerB: string;
  workspaceA: string;
  workspaceB: string;
  campaignA: string;
  mailboxes: string[];
}

export function newSeedIds(): SeedIds {
  return {
    ownerA: randomUUID(),
    ownerB: randomUUID(),
    workspaceA: randomUUID(),
    workspaceB: randomUUID(),
    campaignA: randomUUID(),
    mailboxes: Array.from({ length: 9 }, () => randomUUID()),
  };
}

const q = (value: string) => `'${value.replace(/'/g, "''")}'`;

export function s09SeedSql(ids: SeedIds, options: { leadsA?: number; leadsB?: number } = {}): string {
  const leadsA = options.leadsA ?? 200;
  const leadsB = options.leadsB ?? 50;
  const a = q(ids.workspaceA);
  const b = q(ids.workspaceB);
  const ua = q(ids.ownerA);
  const ub = q(ids.ownerB);
  const c = q(ids.campaignA);
  const mailboxRows = ids.mailboxes
    .map(
      (id, i) =>
        `(${q(id)}, ${a}, 'google', 'sender${String(i + 1)}@sending.example.com', 'sender${String(i + 1)}@sending.example.com', 'sending.example.com', ${ua}, false)`,
    )
    .join(',\n  ');
  const m0 = q(ids.mailboxes[0] ?? '');
  return `
begin;
insert into coldoutbox.users (id, issuer, subject, email, display_name, provisioned_at) values
  (${ua}, 'https://accounts.google.com', 's09-a-${ids.ownerA.slice(0, 8)}', 'owner.a@example.com', 'Owner A', now()),
  (${ub}, 'https://accounts.google.com', 's09-b-${ids.ownerB.slice(0, 8)}', 'owner.b@example.com', 'Owner B', now());
insert into coldoutbox.workspaces (id, name, created_by) values (${a}, 'Rehearsal A', ${ua}), (${b}, 'Rehearsal B', ${ub});
insert into coldoutbox.memberships (workspace_id, user_id, role) values (${a}, ${ua}, 'owner'), (${b}, ${ub}, 'owner'), (${a}, ${ub}, 'operator');
insert into coldoutbox.workspace_sending (workspace_id) values (${a}), (${b});

insert into coldoutbox.leads (workspace_id, email, email_key, email_hash, email_domain, full_name, company, created_via)
select ${a}, e, e, encode(sha256(convert_to(e, 'UTF8')), 'hex'), split_part(e, '@', 2), 'Person ' || n, 'Company ' || (n % 50), 'manual'
  from (select n, 'person' || n || '@company' || (n % 50) || '.example.com' as e from generate_series(1, ${String(leadsA)}) n) s;
insert into coldoutbox.leads (workspace_id, email, email_key, email_hash, email_domain, full_name, created_via)
select ${b}, e, e, encode(sha256(convert_to(e, 'UTF8')), 'hex'), split_part(e, '@', 2), 'Contact ' || n, 'manual'
  from (select n, 'contact' || n || '@other.example.org' as e from generate_series(1, ${String(leadsB)}) n) s;

insert into coldoutbox.suppressions (workspace_id, email_hash, reason, created_by)
select ${a}, email_hash, 'manual', ${ua} from coldoutbox.leads where workspace_id = ${a} order by email limit 20;
insert into coldoutbox.suppressions (workspace_id, email_hash, reason)
select ${b}, email_hash, 'recipient_request' from coldoutbox.leads where workspace_id = ${b} order by email limit 5;

insert into coldoutbox.mailboxes (id, workspace_id, provider, provider_account_id, email, domain, connected_by, simulated) values
  ${mailboxRows};

insert into coldoutbox.campaigns (id, workspace_id, name, settings, created_by) values (${c}, ${a}, 'Rehearsal campaign', '{}'::jsonb, ${ua});

-- Messages in every open state: scheduled (armed), submitting (an open attempt), waiting follow-ups and finished ones.
insert into coldoutbox.send_intents (workspace_id, kind, campaign_id, lead_id, step, fingerprint, mailbox_id, sender_email, sender_domain,
  recipient_email, email_hash, subject, body, status, due_at, submitted_at)
select ${a}, 'campaign', ${c}, l.id, s.step, repeat('f', 64), ${m0}, 'sender1@sending.example.com', 'sending.example.com',
       l.email, l.email_hash, 'Hello', 'A short note.', s.status,
       case when s.status = 'scheduled' then now() - interval '1 minute' end,
       case when s.status in ('submitting', 'sent') then now() - interval '10 minutes' end
  from (select id, email, email_hash, row_number() over (order by email) as rn from coldoutbox.leads where workspace_id = ${a}) l
  join (values (1, 'initial', 'scheduled'), (2, 'initial', 'scheduled'), (3, 'initial', 'scheduled'), (4, 'initial', 'submitting'),
               (5, 'initial', 'sent'), (5, 'follow_up_1', 'waiting'), (6, 'initial', 'sent'), (6, 'follow_up_1', 'scheduled')) as s(rn, step, status)
    on s.rn = l.rn - 20;
insert into coldoutbox.send_schedule (intent_id, workspace_id, due_at)
select id, workspace_id, now() - interval '1 minute' from coldoutbox.send_intents where workspace_id = ${a} and status = 'scheduled';
insert into coldoutbox.send_attempts (workspace_id, intent_id, attempt_no, stop_version)
select workspace_id, id, 1, 0 from coldoutbox.send_intents where workspace_id = ${a} and status = 'submitting';
update coldoutbox.send_intents set sent_at = now() - interval '9 minutes' where workspace_id = ${a} and status = 'sent';

-- AI requests paid with the workspace's own key (no drafting units) waiting and running.
insert into coldoutbox.ai_tasks (workspace_id, kind, payer, provider, operation_key, campaign_id, lead_id, step, requested_by, status)
select ${a}, 'draft', 'personal_key', 'wiro', 'op_s09_seed_' || row_number() over (), ${c}, id, 'initial', ${ua}, st
  from (select id, (array['queued', 'running'])[1 + (row_number() over (order by email))::int % 2] as st
          from coldoutbox.leads where workspace_id = ${a} order by email offset 40 limit 2) l;

insert into coldoutbox.credit_balances (workspace_id, pool, available) values (${a}, 'purchased', 25);
insert into coldoutbox.payment_orders (workspace_id, operation_key, pack_id, units, amount_minor, currency, provider, environment,
  created_by, status, receipt_number) values
  (${a}, 'op_s09_seed_paid', 'sample', 25, 10000, 'INR', 'simulated', 'test', ${ua}, 'paid', 'CO-20261219-S09SEED1'),
  (${a}, 'op_s09_seed_open', 'sample', 25, 10000, 'INR', 'simulated', 'test', ${ua}, 'pending', null);
insert into coldoutbox.trial_grants (identity_key, network_key, network_expires_at, user_id, workspace_id, units, committed_micros)
values (encode(sha256(convert_to(${ua}, 'UTF8')), 'hex'), encode(sha256(convert_to('net-' || ${ua}, 'UTF8')), 'hex'),
        now() + interval '90 days', ${ua}, ${a}, 10, 200000);
commit;
`;
}
