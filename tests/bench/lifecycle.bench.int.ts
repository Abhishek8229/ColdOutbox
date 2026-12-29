/**
 * A full simulated sending lifecycle at the target size: 12,000 invented contacts with 34 columns, nine
 * simulated mailboxes on three domains, and test-only limits of 20 per mailbox, 60 per domain and 180 per
 * workspace over a rolling 24 hours. Import, launch, limits, replies, a request to stop, a bounce, the
 * emergency stop, resumption and follow-ups, then the invariants. Run by hand: pnpm test:bench lifecycle.
 * Synthetic .test addresses and local provider doubles only.
 */
// Response bodies are untyped JSON here; each step asserts the values it reads.
import { mkdirSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dispatchIntent } from '../../apps/worker/src/jobs/dispatch.ts';
import { launchWorker, upload, waitForImport } from '../support/leads-harness.ts';
import { OutreachWorld } from '../support/outreach-world.ts';
import { importDetail } from '@coldoutbox/contracts';

const cluster = inject('testCluster');
const CONTACTS = 12_000;
const MAILBOXES = [
  'a1@alpha.test',
  'a2@alpha.test',
  'a3@alpha.test',
  'b1@beta.test',
  'b2@beta.test',
  'b3@beta.test',
  'c1@gamma.outlook.test',
  'c2@gamma.outlook.test',
  'c3@gamma.outlook.test',
];
const DOMAINS = ['alpha.test', 'beta.test', 'gamma.outlook.test'];
const world = new OutreachWorld(cluster, MAILBOXES, { API_RATE_LIMIT_PER_MINUTE: '100000' });
const timings: Record<string, number> = {};

async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const began = performance.now();
  try {
    return await run();
  } finally {
    timings[name] = Math.round(performance.now() - began);
  }
}

/** 12 standard columns and 22 Extra Information columns, 34 in all. */
function contactsFile(): string {
  const extras = Array.from({ length: 22 }, (_, i) => `Topic ${String(i + 1)}`);
  const lines = [
    [
      'first_name',
      'last_name',
      'email',
      'email_status',
      'job_title',
      'company_name',
      'company_domain',
      'person_linkedin_url',
      'country',
      'city',
      'industry',
      'company_size',
      ...extras,
    ].join(','),
  ];
  for (let i = 0; i < CONTACTS; i += 1) {
    const company = `co${String(i % 3000)}`;
    lines.push(
      [
        `First${String(i)}`,
        `Last${String(i)}`,
        `p${String(i)}@${company}.test`,
        'valid',
        'Engineering Manager',
        `Company ${String(i % 3000)}`,
        `${company}.test`,
        '',
        'Germany',
        'Berlin',
        'Software',
        '51-200',
        ...extras.map((_, k) => `v${String(k)}-${String(i % 97)}`),
      ].join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

const count = async (where: string): Promise<number> => {
  const [row] = await world.sql<{ n: number }>(`select count(*)::int as n from coldoutbox.send_intents where ${where}`);
  return row?.n ?? 0;
};

/** Scheduled intents of one step, `each` per mailbox, earliest first. */
const due = async (step: string, each: number) =>
  (
    await world.sql<{ id: string }>(
      `select id from (
         select id, row_number() over (partition by mailbox_id order by due_at, id) as n
           from coldoutbox.send_intents where step = $1 and status = 'scheduled') x
        where n <= $2`,
      [step, each],
    )
  ).map((r) => r.id);

/**
 * Makes the intents due and hands each to the real dispatch. Earlier reservations are aged by an hour, so the
 * gap between two sends from one mailbox has passed while they still count in the rolling 24 hours.
 */
async function dispatch(ids: string[]): Promise<Record<string, number>> {
  const outcomes: Record<string, number> = {};
  for (const id of ids) {
    await world.arrange(
      `update coldoutbox.send_intents set reserved_at = now() - interval '1 hour'
         where reserved_at > now() - interval '50 minutes';
       update coldoutbox.send_intents set due_at = now() where id = '${id}' and status = 'scheduled';
       update coldoutbox.send_schedule set due_at = now() where intent_id = '${id}'`,
    );
    const outcome = await dispatchIntent(world.deps, world.owner.ws, id);
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  return outcomes;
}

const syncAll = async () => {
  for (const email of MAILBOXES) await world.sync(email);
};

/** Accepted or sent messages in the last 24 hours, by mailbox and by domain. */
async function used(): Promise<{ total: number; perMailbox: number[]; perDomain: number[] }> {
  const rows = await world.sql<{ sender_email: string; n: number }>(
    `select sender_email, count(*)::int as n from coldoutbox.send_intents
      where reserved_at > now() - interval '24 hours' and status in ('sent', 'accepted', 'submitting', 'unknown')
      group by 1`,
  );
  const of = (email: string) => rows.find((r) => r.sender_email === email)?.n ?? 0;
  return {
    total: rows.reduce((a, r) => a + r.n, 0),
    perMailbox: MAILBOXES.map(of),
    perDomain: DOMAINS.map((d) => MAILBOXES.filter((m) => m.endsWith(`@${d}`)).reduce((a, m) => a + of(m), 0)),
  };
}

beforeAll(async () => {
  await world.start('lifecycle');
}, 300_000);

afterAll(async () => {
  await world.stop();
  mkdirSync('test-results/bench', { recursive: true });
  writeFileSync('test-results/bench/lifecycle.json', JSON.stringify(timings, null, 2));
});

describe('12,000 contacts, 9 mailboxes, 3 domains', () => {
  it('keeps every limit and every stop through a whole sending lifecycle', async () => {
    const list = await world.ok('POST', '/lists', { name: 'Lifecycle' });
    const worker = await launchWorker(world.database.url);
    await timed('importMs', async () => {
      const res = await upload(world.owner.browser, world.owner.ws, contactsFile(), 'lifecycle.csv');
      expect(res.statusCode, res.body).toBe(201);
      const detail = importDetail.parse(res.json());
      // The import adds every lead to the list the campaign uses as its audience.
      const started = await world.call('POST', `/imports/${detail.id}/confirm`, {
        mappingVersion: detail.mappingVersion,
        sourceName: 'Synthetic supplier',
        tags: [],
        policy: {},
        destination: { listId: list.id },
      });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const done = await waitForImport(world.owner.browser, world.owner.ws, detail.id);
      expect(done.summary?.created).toBe(CONTACTS);
    });
    await worker.stop(10_000);

    const limits = await world.ok('GET', '/sending/limits');
    await world.ok('PUT', '/sending/limits', {
      expectedVersion: limits.version,
      workspace: 180,
      domains: DOMAINS.map((domain) => ({ domain, limit: 60 })),
      mailboxes: MAILBOXES.map((email) => ({ email, limit: 20 })),
      confirmIncrease: true,
    });

    const created = await world.ok('POST', '/campaigns', { name: 'Lifecycle', approvalMode: 'campaign' });
    const base = `/campaigns/${String(created.id)}`;
    let d = await world.ok('GET', base);
    await timed('audienceMs', () =>
      world.ok('POST', `${base}/audience`, { expectedRevision: d.revision, listIds: [list.id] }),
    );
    d = await world.ok('GET', base);
    const s = structuredClone(d.settings);
    s.senders.mailboxIds = MAILBOXES.map((m) => world.mailbox(m));
    s.sequence.followUps = 1;
    s.sequence.initial = { subject: 'Hello {{first_name}}', body: 'Hi {{first_name}}, a short note.' };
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
    s.limits = { mailboxDaily: 20, domainDaily: 60, campaignDaily: 180, companyDaily: 20 };
    await world.ok('PUT', base, { expectedRevision: d.revision, name: d.name, settings: s });
    await timed('permitApproveMs', async () => {
      expect((await world.permit(base)).status).toBe(200);
      await world.acknowledgeTemplates(base);
      expect((await world.approvePlan(base)).status).toBe(200);
    });
    await timed('launchMs', async () => {
      const launched = await world.launch(base);
      expect(launched.status, JSON.stringify(launched.body)).toBe(200);
    });
    expect(await count(`true`)).toBe(2 * CONTACTS);
    const split = await world.sql<{ n: number }>(
      `select count(*)::int as n from coldoutbox.send_intents where step = 'initial' group by mailbox_id`,
    );
    expect(split).toHaveLength(9);
    expect(Math.max(...split.map((r) => r.n)) - Math.min(...split.map((r) => r.n))).toBeLessThanOrEqual(1);
    const [moved] = await world.sql<{ n: number }>(
      `select count(*)::int as n from (select lead_id from coldoutbox.send_intents group by lead_id
         having count(distinct mailbox_id) > 1) x`,
    );
    expect(moved?.n).toBe(0);

    // The first day: 30 per mailbox are tried, exactly the limits go out, the rest move later.
    const firstDay = await timed('dispatchDayOneMs', async () => dispatch(await due('initial', 30)));
    expect(firstDay.accepted).toBe(180);
    expect(world.sim.sent).toHaveLength(180);
    const day = await used();
    expect(day.total).toBe(180);
    expect(day.perMailbox).toEqual(Array(9).fill(20));
    expect(day.perDomain).toEqual([60, 60, 60]);

    await timed('syncMs', syncAll);
    expect(await count(`step = 'follow_up_1' and status = 'scheduled'`)).toBe(180);

    // One ordinary reply, one request to stop and one bounce.
    const [replied, stopper, bounced] = world.sim.sent.slice(0, 3).map((m) => m.to);
    if (!replied || !stopper || !bounced) throw new Error('nothing sent');
    world.reply(replied, 'Thanks, tell me more.');
    world.reply(stopper, 'Please stop emailing me.');
    world.sim.bounce(world.sim.sent[2]?.mailbox ?? '', bounced);
    await syncAll();
    for (const email of [replied, stopper, bounced]) {
      const [follow] = await world.sql<{ status: string }>(
        `select status from coldoutbox.send_intents where recipient_email = $1 and step = 'follow_up_1'`,
        [email],
      );
      expect([email, follow?.status]).toEqual([email, 'cancelled']);
    }
    expect(await world.suppressionReason(stopper)).toBe('recipient_request');
    expect(await world.suppressionReason(bounced)).toBe('delivery_failure');

    // The emergency stop: nothing more leaves, whatever is due.
    expect((await world.call('POST', '/sending/stop', {})).status).toBe(200);
    const before = world.sim.sent.length;
    const stopped = await dispatch((await due('follow_up_1', 2)).concat(await due('initial', 2)));
    expect(stopped.accepted ?? 0).toBe(0);
    expect(world.sim.sent).toHaveLength(before);
    expect((await world.call('POST', '/sending/resume', { confirm: true })).status).toBe(200);
    // Resuming re-plans; it never releases a backlog at once.
    expect(await count(`status = 'scheduled' and due_at <= now()`)).toBeLessThanOrEqual(180);

    // The next day: reservations leave the window, and follow-ups go first from the same mailboxes.
    await world.arrange(
      `update coldoutbox.send_intents set reserved_at = now() - interval '25 hours' where reserved_at is not null`,
    );
    // The follow-up delay is measured from the sent time, so that moves a day back too.
    await world.arrange(
      `update coldoutbox.send_intents set sent_at = sent_at - interval '25 hours' where sent_at is not null`,
    );
    const secondDay = await timed('dispatchDayTwoMs', async () => dispatch(await due('follow_up_1', 25)));
    expect(secondDay.accepted).toBeLessThanOrEqual(180);
    expect(secondDay.accepted).toBeGreaterThan(150);
    const next = await used();
    expect(next.total).toBeLessThanOrEqual(180);
    expect(Math.max(...next.perMailbox)).toBeLessThanOrEqual(20);
    expect(Math.max(...next.perDomain)).toBeLessThanOrEqual(60);
    await syncAll();

    // Invariants: one submission per person and step, the same sender, nothing uncertain.
    const perPerson = new Map<string, string[]>();
    for (const m of world.sim.sent) perPerson.set(m.to, [...(perPerson.get(m.to) ?? []), m.mailbox]);
    for (const [to, boxes] of perPerson) {
      expect(boxes.length, to).toBeLessThanOrEqual(2);
      expect(new Set(boxes).size, to).toBe(1);
    }
    for (const email of [replied, stopper, bounced]) expect(world.submissions(email)).toBe(1);
    expect(await count(`status = 'unknown'`)).toBe(0);
    expect(await count(`status in ('sent', 'accepted')`)).toBe(world.sim.sent.length);
    timings.submitted = world.sim.sent.length;
  });
});
