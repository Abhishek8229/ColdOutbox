/**
 * A live-rules sending world with one healthy and one or more unauthenticated sending domains, for backlog
 * tests. Real launch, dispatch and domain health job against the local provider double and a scripted DNS
 * resolver; synthetic .test addresses only, nothing real is reachable.
 */
import { claimDueIntentToken, dueIntents, withDbContext } from '@coldoutbox/db';
import { fixtureResolver, type DomainResolver } from '@coldoutbox/providers';
import { dispatchIntent, type DispatchDeps, type DispatchOutcome } from '../../apps/worker/src/jobs/dispatch.ts';
import { createSenderDomainHandler } from '../../apps/worker/src/jobs/sender-domain-health.ts';
import type { ClusterInfo } from './db-harness.ts';
import { silentLogger } from './db-harness.ts';
import { OutreachWorld } from './outreach-world.ts';

export interface PassResult {
  outcomes: Partial<Record<DispatchOutcome, number>>;
  /** Due rows the pass fetched. */
  fetched: number;
  seconds?: number;
}

export class BacklogWorld extends OutreachWorld {
  /** Sending domains that publish neither SPF nor DKIM right now. */
  readonly broken = new Set<string>();
  /** The worker's live rules, with the same local provider double. */
  live!: DispatchDeps;
  private readonly resolver: DomainResolver;

  constructor(cluster: ClusterInfo, senders: string[]) {
    super(cluster, senders, { API_RATE_LIMIT_PER_MINUTE: '100000' });
    const fixed = fixtureResolver();
    this.resolver = {
      mode: 'fixture',
      mx: (domain) => fixed.mx(domain),
      address: (domain, family) => fixed.address(domain, family),
      txt: (name) => {
        const broken = [...this.broken].some((d) => name === d || name.endsWith(`._domainkey.${d}`));
        return broken ? Promise.resolve({ kind: 'not_found' }) : fixed.txt(name);
      },
    };
  }

  async startLive(label: string): Promise<void> {
    await this.start(label);
    this.live = { ...this.deps, settings: { ...this.deps.settings, outbound: 'live' }, domainChecks: true };
    const limits = await this.ok('GET', '/sending/limits');
    await this.ok('PUT', '/sending/limits', {
      expectedVersion: limits.version,
      mailboxes: this.senders.map((email) => ({ email, limit: 100 })),
    });
  }

  /** Run the domain health check, as the worker does. */
  async checkDomains(): Promise<void> {
    await createSenderDomainHandler(
      this.h.db,
      this.resolver,
      silentLogger,
    )([{ id: 'test', data: { workspaceId: this.owner.ws }, signal: new AbortController().signal }] as never);
    await this.sql(`delete from pgboss.job where name = 'sender-domain-health'`);
  }

  /**
   * Launch `people` through the real API (leads are bulk-inserted by SQL), then treat the mailbox and messages
   * as real. Every message is scheduled and none has been looked at.
   */
  async backlog(tag: string, sender: string, people: number, companyDaily?: number): Promise<string> {
    await this.arrange(`update coldoutbox.mailboxes set simulated = true`);
    const template = await this.addLead(`p0@${tag}.test`, { firstName: 'Pat' });
    // Every stored column except the generated ones, copied from the template lead.
    const [columns] = await this.sql<{ list: string }>(
      `select string_agg(quote_ident(column_name), ', ' order by ordinal_position) as list
         from information_schema.columns
        where table_schema = 'coldoutbox' and table_name = 'leads' and is_generated = 'NEVER'`,
    );
    const list = columns?.list ?? '';
    await this.sql(
      `insert into coldoutbox.leads (${list})
       select ${list
         .split(', ')
         .map((c) => `r.${c}`)
         .join(', ')}
         from coldoutbox.leads l,
              (select 'p' || n || '@' || $2::text || '.test' as email from generate_series(1, $3::int) n) v,
              lateral jsonb_populate_record(l, jsonb_build_object(
                'id', gen_random_uuid(), 'email', v.email, 'email_key', v.email,
                'email_hash', encode(sha256(convert_to(v.email, 'UTF8')), 'hex'))) r
        where l.id = $1`,
      [template, tag, people - 1],
    );
    const ids = (
      await this.sql<{ id: string }>(`select id from coldoutbox.leads where email like $1 order by email`, [
        `%@${tag}.test`,
      ])
    ).map((r) => r.id);
    const c = await this.campaign({
      name: tag,
      leadIds: ids.slice(0, 1000),
      mailboxes: [sender],
      followUps: 0,
    });
    for (let i = 1000; i < ids.length; i += 1000) {
      const d = await this.ok('GET', c.base);
      await this.ok('POST', `${c.base}/audience`, {
        expectedRevision: d.revision,
        addLeadIds: ids.slice(i, i + 1000),
      });
    }
    if (companyDaily !== undefined) {
      const d = await this.ok('GET', c.base);
      d.settings.limits.companyDaily = companyDaily;
      await this.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: d.settings });
    }
    await this.run(c.base);
    await this.arrange(
      `update coldoutbox.mailboxes set simulated = false;
       update coldoutbox.send_intents set simulated = false where campaign_id = '${c.id}'`,
    );
    return c.id;
  }

  /** Arrange time only: make these campaigns' scheduled messages due `secondsAgo` seconds ago. */
  async due(campaignIds: string[], secondsAgo: number, limit: number | null = null): Promise<void> {
    const list = campaignIds.map((id) => `'${id}'`).join(',');
    await this.arrange(
      `with picked as (
         select id from coldoutbox.send_intents where campaign_id in (${list}) and status = 'scheduled'
          order by due_at, id ${limit === null ? '' : `limit ${String(limit)}`}
       ), moved as (
         update coldoutbox.send_intents set due_at = now() - interval '${String(secondsAgo)} seconds'
          where id in (select id from picked) returning id
       )
       update coldoutbox.send_schedule set due_at = now() - interval '${String(secondsAgo)} seconds'
        where intent_id in (select id from moved)`,
    );
  }

  /** Arrange time only: earlier reservations leave the rolling windows and the mailbox gap. */
  async restCapacity(): Promise<void> {
    await this.arrange(
      `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null`,
    );
  }

  /** One dispatcher pass, as startDispatcher makes it. */
  async pass(deps: DispatchDeps = this.live): Promise<PassResult> {
    const due = await withDbContext(deps.db, { scheduler: 'on' }, (tx) => dueIntents(tx, 25));
    const outcomes: PassResult['outcomes'] = {};
    for (const d of due) {
      const claim = await withDbContext(deps.db, { workspaceId: d.workspaceId }, (tx) =>
        claimDueIntentToken(tx, d.workspaceId, d.intentId, 120),
      );
      if (claim === null) continue;
      const outcome = await dispatchIntent(deps, d.workspaceId, d.intentId, claim);
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    }
    return { outcomes, fetched: due.length };
  }

  /** Submissions so far from one sender. */
  submittedBy = (sender: string): Promise<number> =>
    this.count(`sender_email = '${sender}' and submitted_at is not null`);

  /** Passes until one more message from this sender is submitted. */
  async passesUntilSent(sender: string, passes: PassResult[] = []): Promise<PassResult[]> {
    const before = await this.submittedBy(sender);
    for (;;) {
      const started = performance.now();
      const r = await this.pass();
      passes.push({ ...r, seconds: (performance.now() - started) / 1000 });
      if (r.outcomes.accepted && (await this.submittedBy(sender)) > before) return passes;
      if (r.fetched === 0 || passes.length > 2000) throw new Error(`nothing more was sent from ${sender}`);
    }
  }

  async count(where: string): Promise<number> {
    const [row] = await this.sql<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents where ${where}`,
    );
    return row?.n ?? 0;
  }
}
