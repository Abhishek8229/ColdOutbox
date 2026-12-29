/**
 * What "Launch" and "Apply approvals" put on the schedule: exactly the confirmed messages (H10), an edited
 * follow-up can be approved and applied after the initial email went out (M02), and held messages meet the
 * same domain authentication gate as new ones (M03). Real API, dispatch and sync against the local provider
 * double; synthetic .test addresses only.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call */
import { createMailProviders } from '@coldoutbox/providers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { buildApp } from '../../apps/api/src/app.ts';
import { loadApiConfig } from '../../apps/api/src/config.ts';
import { TestBrowser } from '../support/api-harness.ts';
import { silentLogger } from '../support/db-harness.ts';
import { TEST_GOOGLE_CLIENT_ID, publicKeysJson } from '../support/fake-google.ts';
import { settingsFor } from '../support/mail-harness.ts';
import { OutreachWorld, type Member } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test', 'one@beta.test']);
beforeAll(async () => {
  await world.start('fix-apply');
}, 180_000);
afterAll(async () => {
  await world.stop();
});

const view = async (base: string, who?: Member) => world.ok('GET', `${base}/sending`, undefined, who);

/** Confirm what `shown` displayed, as the dialog does. */
const apply = async (base: string, shown: any, extra: Record<string, unknown> = {}, who?: Member) => {
  const d = await world.ok('GET', base, undefined, who);
  return world.call(
    'POST',
    `${base}/launch`,
    { expectedRevision: d.revision, confirmPeople: shown.readiness.ready, ...extra },
    who,
  );
};
const confirmed = (shown: any) => ({ confirmPlan: shown.readiness.planDigest });

const steps = async (campaignId: string, leadId: string) => {
  const rows = await world.sql<{ step: string; status: string }>(
    `select step, status from coldoutbox.send_intents where campaign_id = $1 and lead_id = $2`,
    [campaignId, leadId],
  );
  return Object.fromEntries(rows.map((r) => [r.step, r.status]));
};

const hold = (leadId: string) => world.ok('POST', `/leads/${leadId}/holds`, { note: 'Waiting for a colleague.' });
const releaseHolds = async () => {
  const overview = await world.ok('GET', '/protection');
  for (const h of (overview.holds as { id: string; releasedAt: string | null }[]).filter((x) => !x.releasedAt))
    await world.ok('POST', `/holds/${h.id}/release`, { note: 'Checked.' });
};
/** Put a launched person on hold and let dispatch park their messages. */
const park = async (campaignId: string, leadId: string, step = 'initial') => {
  await hold(leadId);
  expect(await world.dispatchNow((await world.intent(campaignId, leadId, step)).id)).toBe('held');
};

async function editAndReapprove(base: string, edit: (sequence: any) => void) {
  const d = await world.ok('GET', base);
  const s = structuredClone(d.settings);
  edit(s.sequence);
  await world.ok('PUT', base, { expectedRevision: d.revision, name: d.name, settings: s });
  await world.acknowledgeTemplates(base);
  const approval = await world.approvePlan(base);
  expect(approval.status, JSON.stringify(approval.body)).toBe(200);
}

describe('confirmed messages (H10)', () => {
  it('discloses held messages and schedules them only after exactly that set was confirmed', async () => {
    const ann = await world.addLead('ann@h10-a.test', { firstName: 'Ann' });
    const bob = await world.addLead('bob@h10-b.test', { firstName: 'Bob' });
    const c = await world.campaign({ name: 'Held then applied', leadIds: [ann, bob] });
    await world.run(c.base);
    await park(c.id, ann);
    await park(c.id, bob);
    await releaseHolds();
    await hold(bob);
    const first = await view(c.base);
    expect(first.readiness).toMatchObject({ ready: 0, messages: 2, refreshMessages: 2, refreshPeople: 1 });

    // Nothing is put back without the confirmation of the exact set.
    for (const extra of [{}, { confirmPlan: 'not-what-was-shown' }]) {
      const refused = await apply(c.base, first, extra);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('launch_changed');
    }
    // The same number of people and messages, but other people: the first confirmation no longer applies.
    await releaseHolds();
    await hold(ann);
    const swapped = await view(c.base);
    expect(swapped.readiness).toMatchObject({ ready: 0, messages: 2, refreshMessages: 2 });
    const stale = await apply(c.base, first, confirmed(first));
    expect(stale.status).toBe(409);
    expect((await steps(c.id, ann)).initial).toBe('held');
    expect((await steps(c.id, bob)).initial).toBe('held');

    const applied = await apply(c.base, swapped, confirmed(swapped));
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.refreshed).toBe(2);
    expect(await steps(c.id, bob)).toEqual({ initial: 'scheduled', follow_up_1: 'waiting' });
    expect(await steps(c.id, ann)).toEqual({ initial: 'held', follow_up_1: 'held' });
    await releaseHolds();
  });

  it('counts new people and held messages together', async () => {
    const cat = await world.addLead('cat@h10-c.test', { firstName: 'Cat' });
    const c = await world.campaign({ name: 'Mixed apply', leadIds: [cat] });
    await world.run(c.base);
    await park(c.id, cat);
    await releaseHolds();
    const dee = await world.addLead('dee@h10-d.test', { firstName: 'Dee' });
    const d = await world.ok('GET', c.base);
    await world.ok('POST', `${c.base}/audience`, { expectedRevision: d.revision, addLeadIds: [dee] });
    expect((await world.permit(c.base)).status).toBe(200);
    expect((await world.approvePlan(c.base)).status).toBe(200);
    const shown = await view(c.base);
    expect(shown.readiness).toMatchObject({ ready: 1, messages: 4, refreshMessages: 2, refreshPeople: 1 });
    const applied = await apply(c.base, shown, confirmed(shown));
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body).toMatchObject({ added: 1, refreshed: 2 });
  });
});

describe('an edited follow-up after the initial email (M02)', () => {
  /** Initial email sent, then the follow-ups edited, approved again and held by dispatch for the old text. */
  async function edited(tag: string, followUps: 1 | 2 = 1) {
    const id = await world.addLead(`fay@${tag}.test`, { firstName: 'Fay' });
    const c = await world.campaign({ name: `Edit ${tag}`, leadIds: [id], followUps });
    if (followUps === 2) {
      const d = await world.ok('GET', c.base);
      const s = structuredClone(d.settings);
      s.sequence.followUp2 = { subject: '', body: 'A last short note.', delayDays: 2 };
      await world.ok('PUT', c.base, { expectedRevision: d.revision, name: d.name, settings: s });
    }
    await world.run(c.base);
    await world.sendInitial(c.id, id);
    await editAndReapprove(c.base, (seq) => {
      seq.followUp1.body = 'A new follow-up text.';
    });
    const followUp = await world.intent(c.id, id, 'follow_up_1');
    await world.arrange(
      `update coldoutbox.send_intents set status = 'scheduled', due_at = now() where id = '${followUp.id}'`,
    );
    expect(await world.dispatchNow(followUp.id)).toBe('held');
    return { ...c, leadId: id };
  }

  it('is approved and applied again, after its delay, and Follow-up 2 still waits for Follow-up 1', async () => {
    const c = await edited('m02-go', 2);
    const shown = await view(c.base);
    expect(shown.readiness).toMatchObject({ ready: 0, messages: 2, refreshMessages: 2 });
    const applied = await apply(c.base, shown, confirmed(shown));
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(await steps(c.id, c.leadId)).toEqual({ initial: 'sent', follow_up_1: 'scheduled', follow_up_2: 'waiting' });
    const [row] = await world.sql<{ body: string; hours: number }>(
      `select f.body, (extract(epoch from f.due_at - i.sent_at) / 3600)::float8 as hours
         from coldoutbox.send_intents i join coldoutbox.send_intents f
           on f.campaign_id = i.campaign_id and f.lead_id = i.lead_id and f.step = 'follow_up_1'
        where i.campaign_id = $1 and i.step = 'initial'`,
      [c.id],
    );
    expect(row?.body).toContain('A new follow-up text.');
    // One day after the initial email, to the minute the sending calendar works in.
    expect(row?.hours).toBeGreaterThan(23.9);
  });

  it('stays held for a person on hold', async () => {
    const c = await edited('m02-hold');
    await hold(c.leadId);
    const shown = await view(c.base);
    expect(shown.readiness).toMatchObject({ messages: 0, refreshMessages: 0 });
    expect((await apply(c.base, shown, confirmed(shown))).status).toBe(409);
    expect((await steps(c.id, c.leadId)).follow_up_1).toBe('held');
    await releaseHolds();
  });

  it('is neither approvable nor applied after the person opted out', async () => {
    const c = await edited('m02-optout');
    await world.ok('POST', '/do-not-contact', { email: 'fay@m02-optout.test', reason: 'recipient_request' });
    const plan = await world.ok('GET', `${c.base}/plan`);
    expect(plan.approvable).toBe(false);
    expect((await view(c.base)).readiness.refreshMessages).toBe(0);
  });
});

describe('domain authentication (M03)', () => {
  it('refuses to put held messages back when their sending domain has neither SPF nor DKIM', async () => {
    const hana = await world.addLead('hana@m03.test', { firstName: 'Hana' });
    const c = await world.campaign({
      name: 'Held before DNS change',
      leadIds: [hana],
      mailboxes: ['one@beta.test'],
      followUps: 0,
    });
    await world.run(c.base);
    await park(c.id, hana);
    await releaseHolds();

    // Only the outbound switch of this in-process API is "live"; the providers stay the local double.
    const settings = settingsFor(world.env);
    expect(settings.simulatorUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const app = await buildApp({
      config: loadApiConfig({
        APP_ENV: 'test',
        LOG_LEVEL: 'silent',
        DATABASE_URL: world.database.url,
        GOOGLE_CLIENT_ID: TEST_GOOGLE_CLIENT_ID,
        AUTH_TEST_IDP_KEYS: publicKeysJson(world.h.keys),
        AUTH_RATE_LIMIT_PER_MINUTE: '1000',
        API_RATE_LIMIT_PER_MINUTE: '10000',
        ...world.env,
      }),
      logger: silentLogger,
      pool: world.h.pool,
      db: world.h.db,
      boss: world.h.boss,
      webDist: null,
      mail: { settings: { ...settings, outbound: 'live' }, providers: createMailProviders(settings) },
    });
    try {
      const browser = new TestBrowser(app);
      for (const [k, v] of world.owner.browser.cookies) browser.cookies.set(k, v);
      browser.csrfToken = world.owner.browser.csrfToken;
      const live: Member = { ...world.owner, browser };

      const limits = await world.ok('GET', '/sending/limits');
      await world.ok('PUT', '/sending/limits', {
        expectedVersion: limits.version,
        mailboxes: [{ email: 'one@beta.test', limit: 20 }],
      });
      const health = JSON.stringify(['spf', 'dkim', 'dmarc'].map((check) => ({ check, status: 'missing' })));
      await world.arrange(
        `update coldoutbox.mailboxes set simulated = false;
         update coldoutbox.send_intents set simulated = false;
         insert into coldoutbox.sender_domains (workspace_id, domain, health, health_method, health_checked_at)
         values ('${world.owner.ws}', 'beta.test', '${health}'::jsonb, 'fixture', now())
         on conflict (workspace_id, domain) do update set health = excluded.health, health_checked_at = now()`,
      );
      const shown = await view(c.base, live);
      expect(shown.readiness.refreshMessages).toBe(1);
      expect(shown.readiness.blockers.join(' ')).toContain('beta.test has neither SPF nor DKIM');
      expect(shown.can.launch).toBe(false);
      const refused = await apply(c.base, shown, confirmed(shown), live);
      expect(refused.status).toBe(409);
      expect((await steps(c.id, hana)).initial).toBe('held');
    } finally {
      await app.close();
    }
  });
});
