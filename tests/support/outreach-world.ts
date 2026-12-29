/**
 * A small sending workspace for safety tests: the real API in process, the real dispatch and mailbox sync
 * against a disposable database and the local mailbox provider double. Synthetic .test addresses only.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import pg from 'pg';
import { createMailProviders } from '@coldoutbox/providers';
import { afterMailboxSync, dispatchIntent, type DispatchDeps } from '../../apps/worker/src/jobs/dispatch.ts';
import { TestBrowser, adminQuery, apiHarness, attest, type ApiHarness } from './api-harness.ts';
import { createTestDatabase, silentLogger, type ClusterInfo, type TestDatabase } from './db-harness.ts';
import { syntheticIdentity } from './fake-google.ts';
import {
  followCallback,
  mailEnv,
  settingsFor,
  startSimulator,
  syncDeps,
  syncUntilIdle,
  testKeys,
} from './mail-harness.ts';
import type { MailSimulator, SimMessage } from './mail-simulator.ts';

export interface Member {
  browser: TestBrowser;
  ws: string;
  userId: string;
  email: string;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A response body as tests read it: JSON with unknown shape, checked by the assertions. */
export interface Reply {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface CampaignOptions {
  name: string;
  leadIds: string[];
  mailboxes?: string[];
  followUps?: 0 | 1 | 2;
  body?: string;
  approvalMode?: 'individual' | 'batch' | 'campaign';
}

/** Senders on .outlook.test use the simulated Microsoft provider, all others Google. */
const providerOf = (email: string) => (email.endsWith('.outlook.test') ? 'microsoft' : 'google');

export class OutreachWorld {
  database!: TestDatabase;
  sim!: MailSimulator;
  h!: ApiHarness;
  env!: Record<string, string>;
  deps!: DispatchDeps;
  owner!: Member;
  readonly mailboxIds = new Map<string, string>();
  private readonly cluster: ClusterInfo;
  readonly senders: string[];

  private readonly extraEnv: Record<string, string>;

  constructor(
    cluster: ClusterInfo,
    senders: string[] = ['one@alpha.test', 'two@alpha.test', 'one@beta.test'],
    extraEnv: Record<string, string> = {},
  ) {
    this.cluster = cluster;
    this.senders = senders;
    this.extraEnv = extraEnv;
  }

  async start(label: string): Promise<void> {
    this.database = await createTestDatabase(this.cluster);
    this.sim = await startSimulator();
    for (const email of this.senders) this.sim.addMailbox(providerOf(email), email, { displayName: 'Sam Sender' });
    this.env = mailEnv(this.sim, testKeys(), { OUTBOUND_SENDING: 'simulated', ...this.extraEnv });
    this.h = await apiHarness(this.database.url, { env: this.env });
    this.owner = await this.signIn(`${label}-owner`);
    for (const email of this.senders) {
      const start = await this.ok('POST', '/mailboxes/connect', { provider: providerOf(email), sending: true });
      this.sim.nextConsent = { account: email };
      const consent = await fetch(start.authorizationUrl, { redirect: 'manual' });
      const back = new URL(consent.headers.get('location') ?? '');
      const connected = await followCallback(this.owner.browser, `${back.pathname}${back.search}`);
      expect(connected.result).toBe('connected');
      this.mailboxIds.set(email, connected.mailboxId ?? '');
    }
    const settings = settingsFor(this.env);
    const providers = createMailProviders(settings);
    if (!providers) throw new Error('providers off');
    const sync = syncDeps(this.h.db, this.h.boss, this.env);
    sync.afterSync = (ws, mb) => afterMailboxSync({ db: this.h.db, logger: silentLogger }, ws, mb);
    this.deps = {
      db: this.h.db,
      boss: this.h.boss,
      providers,
      settings,
      logger: silentLogger,
      workerId: randomUUID(),
      publicOrigin: 'http://127.0.0.1:4310',
      sync,
    };
    for (const email of this.senders) await this.sync(email);
  }

  async stop(): Promise<void> {
    await this.h.close();
    await this.sim.stop();
    await this.database.drop();
  }

  sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> =>
    (await adminQuery<T>(this.cluster.adminUrl, this.database.name, text, values)).rows;

  /**
   * Hold a lock in the disposable database until released, so a request that needs the table waits part-way
   * through, deterministically.
   */
  async lockTable(table: string): Promise<{ waiting: () => Promise<void>; release: () => Promise<void> }> {
    const url = new URL(this.cluster.adminUrl);
    url.pathname = `/${this.database.name}`;
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    await client.query('begin');
    await client.query(`lock table coldoutbox.${table} in exclusive mode`);
    return {
      waiting: async () => {
        for (let i = 0; i < 200; i += 1) {
          const [row] = await this.sql<{ n: number }>(
            `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
          );
          if ((row?.n ?? 0) > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error('nothing waited for the lock');
      },
      release: async () => {
        await client.query('rollback');
        await client.end();
      },
    };
  }

  /** Arrange time only: bypasses history guards, in the disposable database. */
  arrange = (text: string) => this.sql(`set session_replication_role = replica; ${text}`);

  async call(method: Method, path: string, payload?: unknown, who: Member = this.owner): Promise<Reply> {
    const url = path.startsWith('/api') ? path : `/api/v1/workspaces/${who.ws}${path}`;
    const res = await who.browser.request(method, url, payload === undefined ? {} : { payload });
    let body: unknown;
    try {
      body = res.json();
    } catch {
      body = res.body;
    }
    return { status: res.statusCode, body };
  }

  async ok(method: Method, path: string, payload?: unknown, who: Member = this.owner): Promise<Reply['body']> {
    const r = await this.call(method, path, payload, who);
    if (r.status >= 300) throw new Error(`${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body)}`);
    return r.body;
  }

  async signIn(label: string): Promise<Member> {
    const browser = new TestBrowser(this.h.app);
    const identity = syntheticIdentity(label);
    const signed = await browser.signIn(this.h.keys, identity);
    return { browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId, email: identity.email };
  }

  /** Invite a second person into the owner's workspace with a role. */
  async invite(role: 'manager' | 'operator' | 'reviewer' | 'viewer', label: string): Promise<Member> {
    const member = await this.signIn(label);
    const { secret } = await this.ok('POST', '/invitations', { email: member.email, role });
    const accepted = await member.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
    member.browser.csrfToken = accepted.json<{ session: { csrfToken: string } }>().session.csrfToken;
    return { ...member, ws: this.owner.ws };
  }

  mailbox(email: string): string {
    const id = this.mailboxIds.get(email);
    if (!id) throw new Error(`unknown mailbox ${email}`);
    return id;
  }

  async addLead(email: string, fields: Record<string, string> = {}): Promise<string> {
    const lead = await this.ok('POST', '/leads', { email, fields });
    return lead.id;
  }

  async sync(email: string): Promise<void> {
    await syncUntilIdle(this.deps.sync, this.owner.ws, this.mailbox(email));
  }

  async campaign(input: CampaignOptions): Promise<{ id: string; base: string }> {
    const created = await this.ok('POST', '/campaigns', {
      name: input.name,
      approvalMode: input.approvalMode ?? 'campaign',
    });
    const base = `/campaigns/${String(created.id)}`;
    let d = await this.ok('GET', base);
    await this.ok('POST', `${base}/audience`, { expectedRevision: d.revision, addLeadIds: input.leadIds });
    d = await this.ok('GET', base);
    const s = structuredClone(d.settings);
    s.senders.mailboxIds = (input.mailboxes ?? [this.senders[0] as string]).map((e) => this.mailbox(e));
    s.sequence.followUps = input.followUps ?? 1;
    s.sequence.initial = { subject: 'Hello {{first_name}}', body: input.body ?? 'Hi {{first_name}}, a short note.' };
    s.sequence.followUp1 = { subject: '', body: 'Following up on my note.', delayDays: 1 };
    s.sequence.signature = 'Sam';
    s.schedule = {
      ...s.schedule,
      timeZone: 'UTC',
      startDate: new Date().toISOString().slice(0, 10),
      endDate: null,
      days: [1, 2, 3, 4, 5, 6, 7],
      windowStart: '00:00',
      windowEnd: '23:59',
      excluded: [],
    };
    s.limits = { mailboxDaily: 200, domainDaily: 600, campaignDaily: 2000, companyDaily: 20 };
    await this.ok('PUT', base, { expectedRevision: d.revision, name: d.name, settings: s });
    return { id: String(created.id), base };
  }

  /** Record permission for everyone missing it, as the confirmation dialog does. */
  async permit(base: string): Promise<Reply> {
    const checks = await this.ok('GET', `${base}/checks`);
    return this.call('POST', `${base}/permissions`, {
      allMissing: true,
      basis: 'assessed',
      reference: 'Synthetic test evidence',
      audienceDigest: checks.permissionTargets?.digest,
    });
  }

  async approvePlan(base: string): Promise<Reply> {
    const plan = await this.ok('GET', `${base}/plan`);
    const d = await this.ok('GET', base);
    return this.call('POST', `${base}/plan-approval`, { fingerprint: plan.fingerprint, revision: d.revision });
  }

  async launch(base: string): Promise<Reply> {
    const view = await this.ok('GET', `${base}/sending`);
    const d = await this.ok('GET', base);
    return this.call('POST', `${base}/launch`, {
      expectedRevision: d.revision,
      confirmPeople: view.readiness.ready,
    });
  }

  async acknowledgeTemplates(base: string): Promise<void> {
    const detail = await this.ok('GET', base);
    for (const t of detail.templates ?? [])
      for (const f of t.findings ?? [])
        if (!f.blocking && !f.acknowledged)
          await this.ok('POST', `${base}/acknowledgments`, {
            step: t.step,
            leadId: null,
            fingerprint: t.fingerprint,
            code: f.code,
          });
  }

  /** Permission, plan approval and launch of a campaign-approval campaign. */
  async run(base: string): Promise<void> {
    expect((await this.permit(base)).status).toBe(200);
    await this.acknowledgeTemplates(base);
    const approval = await this.approvePlan(base);
    expect(approval.status, JSON.stringify(approval.body)).toBe(200);
    const launched = await this.launch(base);
    expect(launched.status, JSON.stringify(launched.body)).toBe(200);
  }

  async intent(campaignId: string, leadId: string, step: string) {
    const [row] = await this.sql<{ id: string; status: string; reason: string | null }>(
      `select id, status, reason from coldoutbox.send_intents where campaign_id = $1 and lead_id = $2 and step = $3`,
      [campaignId, leadId, step],
    );
    if (!row) throw new Error(`no ${step} intent`);
    return row;
  }

  /** Arrange time only: the earlier emails to this person went two days earlier, so a follow-up's delay has passed. */
  delayPassed = (followUpId: string) =>
    this.arrange(
      `update coldoutbox.send_intents p set sent_at = p.sent_at - interval '2 days' from coldoutbox.send_intents f
        where f.id = '${followUpId}' and p.campaign_id = f.campaign_id and p.lead_id = f.lead_id
          and p.sent_at is not null`,
    );

  /** Move reservations out of the rolling windows and make an intent due, then dispatch it. */
  async dispatchNow(intentId: string): Promise<string> {
    await this.arrange(
      `update coldoutbox.send_intents set reserved_at = now() - interval '3 days' where reserved_at is not null;
       update coldoutbox.send_intents set due_at = now() where id = '${intentId}' and status in ('scheduled', 'held');
       update coldoutbox.send_schedule set due_at = now() where intent_id = '${intentId}'`,
    );
    return dispatchIntent(this.deps, this.owner.ws, intentId);
  }

  /** Dispatch a launched person's initial email and confirm it from the Sent folder. */
  async sendInitial(campaignId: string, leadId: string, sender = this.senders[0] as string): Promise<void> {
    const initial = await this.intent(campaignId, leadId, 'initial');
    expect(await this.dispatchNow(initial.id)).toBe('accepted');
    await this.sync(sender);
  }

  /** The messages submitted to an address, oldest first, as the sending mailboxes hold them. */
  sentTo(recipient: string): { from: string; message: SimMessage }[] {
    return this.sim.sent
      .filter((m) => m.to === recipient)
      .map((m) => {
        const message = this.sim.mailbox(m.mailbox).messages.get(m.id);
        if (!message) throw new Error('sent message not found');
        return { from: m.mailbox, message };
      });
  }

  submissions(recipient: string): number {
    return this.sim.sent.filter((m) => m.to === recipient).length;
  }

  /** The person answers the last message written to them; the reply quotes it as mail programs do. */
  reply(from: string, text: string, options: { as?: string } = {}): void {
    const last = this.sentTo(from).at(-1);
    if (!last) throw new Error(`nothing was sent to ${from}`);
    const to = last.message;
    // Dated now, so it is after the message it answers, as with a real provider.
    this.sim.deliver(last.from, {
      from: { address: options.as ?? from },
      to: [to.from],
      subject: `Re: ${to.subject}`,
      text: `${text}\n\nOn Mon, Sam wrote:\n> Hello`,
      threadId: to.threadId,
      inReplyTo: to.messageIdHeader,
      references: [...(to.references ?? []), to.messageIdHeader],
      date: new Date(),
    });
  }

  /** Draft, preview and confirm a Compose email; returns the confirm response. */
  async compose(to: string, sender = this.senders[1] as string, who: Member = this.owner): Promise<Reply> {
    const content = {
      mailboxId: this.mailbox(sender),
      recipient: to,
      subject: 'Hello',
      body: 'A short personal note.',
      signature: 'Sam',
    };
    const draft = await this.ok('POST', '/compose/drafts', { content }, who);
    const preview = await this.ok('POST', '/compose/preview', { composeId: draft.id, content, schedule: null }, who);
    return this.call(
      'POST',
      '/compose/send',
      {
        composeId: draft.id,
        expectedRevision: draft.revision,
        content,
        schedule: null,
        fingerprint: preview.fingerprint,
        confirm: true,
        ...attest(preview),
      },
      who,
    );
  }

  async suppressionReason(email: string): Promise<string | null> {
    const r = await this.ok('POST', '/do-not-contact/check', { email });
    return r.reason;
  }
}
