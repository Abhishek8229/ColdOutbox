/**
 * M14: what the Sending page reads. Its poll checks no recipients, and neither it, the full view nor the
 * message list reads stored message text. Synthetic .test addresses only.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { campaignStatus } from '@coldoutbox/contracts';
import { OutreachWorld, type Member } from '../support/outreach-world.ts';

interface Read {
  sql: string;
  rows: Record<string, unknown>[];
}

/** Every statement the process runs while `reads` is set, with the rows it returned. */
let reads: Read[] | null = null;
const client = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
const realQuery = client.query;
const watchedQuery = function (this: unknown, ...args: unknown[]) {
  const sink = reads;
  if (!sink) return realQuery.apply(this, args);
  const first = args[0] as string | { text?: string };
  const text = typeof first === 'string' ? first : (first.text ?? '');
  const keep = (result: unknown) => {
    sink.push({ sql: text, rows: (result as { rows?: Read['rows'] } | undefined)?.rows ?? [] });
  };
  const done = args.at(-1);
  if (typeof done === 'function') {
    args[args.length - 1] = (error: unknown, result: unknown) => {
      keep(result);
      (done as (e: unknown, r: unknown) => void)(error, result);
    };
    return realQuery.apply(this, args);
  }
  return (realQuery.apply(this, args) as Promise<unknown>).then((result) => {
    keep(result);
    return result;
  });
};

describe('M14: the Sending page reads', () => {
  const world = new OutreachWorld(inject('testCluster'));
  let other: Member;
  let small: { id: string; base: string };
  let large: { id: string; base: string };
  const SMALL = 2;
  const LARGE = 20;

  const launched = async (name: string, from: number, count: number) => {
    const leadIds: string[] = [];
    for (let i = from; i < from + count; i += 1)
      leadIds.push(await world.addLead(`p${String(i)}@co${String(i)}.test`, { firstName: `Person${String(i)}` }));
    const campaign = await world.campaign({ name, leadIds });
    await world.run(campaign.base);
    return campaign;
  };

  const watched = async (path: string) => {
    const sink: Read[] = [];
    reads = sink;
    try {
      const reply = await world.call('GET', path);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      return { body: reply.body, reads: sink };
    } finally {
      reads = null;
    }
  };

  const expectNoMessageText = (seen: Read[]) => {
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) {
      if (r.sql.includes('send_intents'))
        for (const row of r.rows) expect(Object.keys(row), r.sql).not.toContain('body');
      // Stored messages render the first name; the campaign's own template still holds the placeholder.
      expect(JSON.stringify(r.rows), r.sql).not.toMatch(/Hi Person\d/);
    }
  };

  const rowsRead = (seen: Read[]) => seen.reduce((sum, r) => sum + r.rows.length, 0);

  beforeAll(async () => {
    await world.start('m14');
    other = await world.signIn('m14-other');
    small = await launched('Small', 0, SMALL);
    large = await launched('Large', 100, LARGE);
    client.query = watchedQuery;
  }, 600_000);

  afterAll(async () => {
    client.query = realQuery;
    await world.stop();
  });

  it('polls without checking recipients, so queries and rows do not grow with the audience', async () => {
    const one = await watched(`${small.base}/sending?readiness=none`);
    const many = await watched(`${large.base}/sending?readiness=none`);
    expectNoMessageText(many.reads);
    expect(many.reads.length).toBe(one.reads.length);
    expect(rowsRead(many.reads)).toBe(rowsRead(one.reads));
    const poll = campaignStatus.parse(many.body);
    expect(poll.readiness).toBeNull();
    expect(poll.can.launch).toBe(false);
    expect([poll.counts.scheduled, poll.counts.waiting]).toEqual([LARGE, LARGE]);

    // Everything else is what the full view says.
    const full = await watched(`${large.base}/sending`);
    expect(many.body).toEqual({ ...full.body, readiness: null, can: { ...full.body.can, launch: false } });
    expect(full.body.can.pause).toBe(true);
    expect(many.reads.length).toBeLessThan(full.reads.length);
    expect(rowsRead(many.reads)).toBeLessThan(rowsRead(full.reads));
  });

  it('gives the full view and the message list without reading stored message text', async () => {
    const full = await watched(`${large.base}/sending`);
    expectNoMessageText(full.reads);
    expect(full.body.readiness.alreadyLaunched).toBe(LARGE);
    const [due] = await world.sql<{ due: Date }>(
      `select min(due_at) as due from coldoutbox.send_intents where campaign_id = $1 and status = 'scheduled'`,
      [large.id],
    );
    expect(full.body.nextDueAt).toBe(due?.due.toISOString());

    const list = await watched(`${large.base}/sending/messages?status=all`);
    expectNoMessageText(list.reads);
    expect([list.body.total, list.body.rows.length]).toEqual([2 * LARGE, 2 * LARGE]);
    expect(list.body.rows[0]).toMatchObject({ kind: 'campaign', step: 'initial', status: 'scheduled' });
    expect(list.body.rows[0].subject).toMatch(/^Hello Person\d+$/);
    expect(list.body.rows[0].leadName).toMatch(/^Person\d+$/);
  });

  it('still offers and applies a held, approved message without reading its stored text', async () => {
    const [held] = await world.sql<{ id: string }>(
      `select id from coldoutbox.send_intents where campaign_id = $1 and step = 'initial' limit 1`,
      [small.id],
    );
    await world.arrange(
      `update coldoutbox.send_intents set status = 'held', reason = 'approval_changed' where id = '${held?.id ?? ''}'`,
    );
    const full = await watched(`${small.base}/sending`);
    expectNoMessageText(full.reads);
    expect(full.body.can.launch).toBe(true);
    const applied = await world.call('POST', `${small.base}/launch`, {
      expectedRevision: full.body.revision,
      confirmPeople: full.body.readiness.ready,
      confirmPlan: full.body.readiness.planDigest,
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect([applied.body.added, applied.body.refreshed]).toEqual([0, 1]);
  });

  it('refuses another workspace the poll, the view and the list', async () => {
    for (const suffix of ['/sending?readiness=none', '/sending', '/sending/messages']) {
      const theirs = await world.call(
        'GET',
        `/api/v1/workspaces/${world.owner.ws}${large.base}${suffix}`,
        undefined,
        other,
      );
      expect([403, 404], suffix).toContain(theirs.status);
      expect(theirs.body, suffix).not.toHaveProperty('counts');
      const own = await world.call('GET', `${large.base}${suffix}`, undefined, other);
      expect(own.status, suffix).toBe(404);
    }
  });
});
