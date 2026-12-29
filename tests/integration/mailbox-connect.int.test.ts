/**
 * Mailbox connections (S03: 1.01, 1.02, 1.04, 2.18) through the real API and
 * the local provider double: separate consent from sign-in, state and
 * browser binding, single use, PKCE, least permission, personal accounts
 * refused, aliases, one workspace per mailbox, nine mailboxes on three
 * domains, disconnection with revocation, reconnection, message access
 * grants, and credentials that never appear in clear anywhere.
 */
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createdInvitation, errorBody, invitationAccepted } from '@coldoutbox/contracts';
import { inject } from 'vitest';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';
import { NINE_MAILBOXES, type MailSimulator } from '../support/mail-simulator.ts';
import { connectMailbox, followCallback, mailEnv, overview, startSimulator } from '../support/mail-harness.ts';
import { createLogger } from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
let sim: MailSimulator;
const logLines: string[] = [];

const error = (res: { json: () => unknown }) => errorBody.parse(res.json()).error;

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, ws: signed.activeWorkspaceId ?? '', userId: signed.userId };
}

async function join(owner: Awaited<ReturnType<typeof signIn>>, role: 'operator' | 'reviewer', label: string) {
  const member = await signIn(label);
  const { secret } = createdInvitation.parse(
    (
      await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
        payload: { email: member.who.email, role },
      })
    ).json(),
  );
  const res = await member.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
  member.browser.csrfToken = invitationAccepted.parse(res.json()).session.csrfToken;
  return member;
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  sim = await startSimulator();
  for (const m of NINE_MAILBOXES) sim.addMailbox(m.provider, m.email, { aliases: [] });
  sim.addMailbox('google', 'aliased@alpha.test', { aliases: ['sales@alpha.test', 'jobs@alpha.test'] });
  sim.addMailbox('google', 'person@gmail.com');
  sim.addMailbox('microsoft', 'someone@outlook.test', { tenantId: '9188040d-6c67-4c5b-b112-36a304b66dad' });
  sim.addMailbox('google', 'other@delta.test');
  sim.addMailbox('google', 'sales@alpha.test');
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      logLines.push(chunk.toString('utf8'));
      done();
    },
  });
  const logger = createLogger({ service: 'test', level: 'info', version: 'test', destination: sink });
  h = await apiHarness(database.url, { env: mailEnv(sim), logger });
});

afterAll(async () => {
  await h.close();
  await sim.stop();
  await database.drop();
});

describe('connecting mailboxes', () => {
  it('connects nine mailboxes on three domains, from both providers, each shown once', async () => {
    const owner = await signIn('nine');
    for (const m of NINE_MAILBOXES) {
      const out = await connectMailbox(owner.browser, owner.ws, sim, m.provider, { account: m.email });
      expect(out.result, m.email).toBe('connected');
      expect(out.location).toBe(`/w/${owner.ws}/mailboxes?connect=connected&mailbox=${out.mailboxId ?? ''}`);
    }
    // Connecting one of them again shows it once, with fresh authorization.
    const again = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: 'ana@alpha.test' });
    expect(again.result).toBe('reconnected');

    const view = await overview(owner.browser, owner.ws);
    expect(view.total).toBe(9);
    expect(view.connected).toBe(9);
    expect(view.domains.map((d) => [d.domain, d.mailboxes.length])).toEqual([
      ['alpha.test', 3],
      ['beta.test', 3],
      ['gamma.test', 3],
    ]);
    const gamma = view.domains.find((d) => d.domain === 'gamma.test');
    expect(gamma?.mailboxes.every((m) => m.provider === 'microsoft')).toBe(true);
    expect(view.domains.flatMap((d) => d.mailboxes).every((m) => m.simulated && m.canRead && m.connectedByYou)).toBe(
      true,
    );
    expect(view.settings).toMatchObject({ mode: 'simulated' });

    // Only read permissions were asked for: no send permission in S03.
    const scopes = await adminQuery<{ granted_scopes: string[] }>(
      cluster.adminUrl,
      database.name,
      'select granted_scopes from coldoutbox.mailboxes',
    );
    for (const row of scopes.rows) {
      expect(row.granted_scopes.join(' ')).not.toMatch(/send/i);
    }
  });

  it('keeps aliases with their mailbox and refuses connecting an alias as another mailbox', async () => {
    const owner = await signIn('alias');
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: 'aliased@alpha.test' });
    expect(out.result).toBe('connected');
    const view = await overview(owner.browser, owner.ws);
    expect(view.total).toBe(1);
    expect(view.domains[0]?.mailboxes[0]?.aliases).toEqual(['jobs@alpha.test', 'sales@alpha.test']);
    // sales@alpha.test exists at the provider as its own account, but here it is an alias.
    const alias = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: 'sales@alpha.test' });
    expect(alias.result).toBe('alias_of_existing');
    expect((await overview(owner.browser, owner.ws)).total).toBe(1);
  });

  it('refuses personal Gmail and personal Microsoft accounts', async () => {
    const owner = await signIn('personal');
    expect((await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: 'person@gmail.com' })).result).toBe(
      'personal_account',
    );
    expect(
      (await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: 'someone@outlook.test' })).result,
    ).toBe('personal_account');
    expect((await overview(owner.browser, owner.ws)).total).toBe(0);
  });

  it('refuses consent without the mail permission, and a denied consent', async () => {
    const owner = await signIn('partial');
    const google = await connectMailbox(owner.browser, owner.ws, sim, 'google', {
      account: 'other@delta.test',
      withoutMail: true,
    });
    expect(google.result).toBe('missing_permission');
    const microsoft = await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', {
      account: 'gus@gamma.test',
      withoutMail: true,
    });
    expect(microsoft.result).toBe('missing_permission');
    const denied = await connectMailbox(owner.browser, owner.ws, sim, 'google', {
      account: 'other@delta.test',
      deny: true,
    });
    expect(denied.result).toBe('denied');
    expect((await overview(owner.browser, owner.ws)).total).toBe(0);
  });

  it('keeps a mailbox in one workspace only, without revealing the other', async () => {
    const first = await signIn('first');
    const second = await signIn('second');
    expect((await connectMailbox(first.browser, first.ws, sim, 'google', { account: 'other@delta.test' })).result).toBe(
      'connected',
    );
    const out = await connectMailbox(second.browser, second.ws, sim, 'google', { account: 'other@delta.test' });
    expect(out.result).toBe('connected_elsewhere');
    expect(out.location).not.toContain(first.ws);
    expect((await overview(second.browser, second.ws)).total).toBe(0);
    // The first workspace's authorization still works: nothing was revoked.
    expect(sim.isRevoked('other@delta.test')).toBe(false);
  });
});

describe('the consent callback', () => {
  it('works once: a replayed callback is refused and changes nothing', async () => {
    const owner = await signIn('replay');
    sim.addMailbox('google', 'replay@epsilon.test');
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: 'replay@epsilon.test' });
    expect(out.result).toBe('connected');
    const replay = await followCallback(owner.browser, out.callback);
    expect(replay.result).toBe('replayed');
    expect(replay.location).toBe('/mailbox-connection?connect=replayed');
    expect((await overview(owner.browser, owner.ws)).total).toBe(1);
  });

  it('refuses an unknown or malformed state, and a callback from another browser', async () => {
    const owner = await signIn('state');
    const bad = await followCallback(owner.browser, '/api/v1/mailbox-oauth/google/callback?state=nope&code=abc');
    expect(bad.result).toBe('invalid');
    const unknown = await followCallback(
      owner.browser,
      `/api/v1/mailbox-oauth/google/callback?state=${'A'.repeat(43)}&code=abc`,
    );
    expect(unknown.result).toBe('invalid');

    // A started consent completed in a browser without the binding cookie (a link sent to someone else).
    sim.addMailbox('google', 'stolen@epsilon.test');
    const start = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'google' },
    });
    sim.nextConsent = { account: 'stolen@epsilon.test' };
    const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location') ?? '');
    const attacker = (await signIn('attacker')).browser;
    const stolen = await followCallback(attacker, `${back.pathname}${back.search}`);
    expect(stolen.result).toBe('invalid');
    expect(stolen.location).not.toContain(owner.ws);
    expect((await overview(owner.browser, owner.ws)).total).toBe(0);
    // The attempt was spent by the refused callback: the right browser cannot use it later either.
    const late = await followCallback(owner.browser, `${back.pathname}${back.search}`);
    expect(late.result).toBe('replayed');
  });

  it('refuses a callback on the other provider path and an expired attempt', async () => {
    const owner = await signIn('expiry');
    sim.addMailbox('google', 'late@epsilon.test');
    const start = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'google' },
    });
    sim.nextConsent = { account: 'late@epsilon.test' };
    const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location') ?? '');
    const wrong = await followCallback(owner.browser, `/api/v1/mailbox-oauth/microsoft/callback${back.search}`);
    expect(wrong.result).toBe('invalid');

    const start2 = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'google' },
    });
    sim.nextConsent = { account: 'late@epsilon.test' };
    const consent2 = await fetch(start2.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
    const back2 = new URL(consent2.headers.get('location') ?? '');
    await adminQuery(
      cluster.adminUrl,
      database.name,
      `update coldoutbox.mailbox_connect_attempts set expires_at = now() - interval '1 minute' where consumed_at is null`,
    );
    const expired = await followCallback(owner.browser, `${back2.pathname}${back2.search}`);
    expect(expired.result).toBe('expired');
    expect((await overview(owner.browser, owner.ws)).total).toBe(0);
  });

  it('refuses the callback when the person lost the right to connect mailboxes meanwhile', async () => {
    const owner = await signIn('demoted-owner');
    const second = await join(owner, 'operator', 'second-owner');
    sim.addMailbox('google', 'demoted@epsilon.test');
    const promote = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/members/${second.userId}`, {
      payload: { role: 'owner' },
    });
    expect(promote.statusCode).toBe(204);
    const start = await second.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'google' },
    });
    expect(start.statusCode).toBe(200);
    sim.nextConsent = { account: 'demoted@epsilon.test' };
    const consent = await fetch(start.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location') ?? '');
    // Demoted while on the provider's screen.
    await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}/members/${second.userId}`, {
      payload: { role: 'operator' },
    });
    const out = await followCallback(second.browser, `${back.pathname}${back.search}`);
    expect(out.result).toBe('not_allowed');
    expect((await overview(owner.browser, owner.ws)).total).toBe(0);
    const operatorStart = await second.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'google' },
    });
    expect(operatorStart.statusCode).toBe(403);
    expect(error(operatorStart).code).toBe('permission_denied');
  });

  it('never writes the code or state to the logs', () => {
    const joined = logLines.join('');
    expect(joined).toContain('/api/v1/mailbox-oauth/google/callback');
    expect(joined).not.toMatch(/[?&]code=code\./);
    expect(joined).not.toMatch(/[?&]state=[A-Za-z0-9_-]{43}/);
    expect(joined).not.toMatch(/\brt\.[A-Za-z0-9_-]{20,}/);
    expect(joined).not.toMatch(/\bat\.[A-Za-z0-9_-]{20,}/);
  });
});

describe('credentials', () => {
  it('stores authorizations only sealed, never returns them, and binds them to their row', async () => {
    const owner = await signIn('sealed');
    sim.addMailbox('microsoft', 'vault@zeta.test');
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: 'vault@zeta.test' });
    expect(out.result).toBe('connected');
    const rows = await adminQuery<{ sealed: Buffer; key_id: string }>(
      cluster.adminUrl,
      database.name,
      `select c.sealed, c.key_id from coldoutbox.mailbox_credentials c
         join coldoutbox.mailboxes m on m.id = c.mailbox_id where m.email = 'vault@zeta.test'`,
    );
    const sealed = rows.rows[0]?.sealed ?? Buffer.alloc(0);
    expect(rows.rows[0]?.key_id).toBe('k1');
    expect(sealed.length).toBeGreaterThan(100);
    const text = sealed.toString('latin1');
    expect(text).not.toMatch(/rt\.|at\.|refresh|secret|homeAccountId/i);
    // The whole database dump of mailbox tables holds no token in clear.
    const dump = await adminQuery<{ t: string }>(
      cluster.adminUrl,
      database.name,
      `select (select string_agg(row_to_json(m)::text, ' ') from coldoutbox.mailboxes m)
           || coalesce((select string_agg(row_to_json(a)::text, ' ') from coldoutbox.mailbox_connect_attempts a), '') as t`,
    );
    expect(dump.rows[0]?.t ?? '').not.toMatch(/\b(rt|at|code)\.[A-Za-z0-9_-]{20,}/);
    const view = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/mailboxes`);
    expect(view.body).not.toMatch(/\b(rt|at|code)\.[A-Za-z0-9_-]{20,}/);
    expect(view.body).not.toMatch(/"sealed"|credential|verifier/i);
  });
});

describe('permissions and isolation', () => {
  it('lets only owners connect, operators see, reviewers and viewers nothing', async () => {
    const owner = await signIn('perm-owner');
    const operator = await join(owner, 'operator', 'perm-operator');
    const reviewer = await join(owner, 'reviewer', 'perm-reviewer');
    const connect = await operator.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
      payload: { provider: 'google' },
    });
    expect(connect.statusCode).toBe(403);
    expect((await operator.browser.request('GET', `/api/v1/workspaces/${owner.ws}/mailboxes`)).statusCode).toBe(200);
    expect((await reviewer.browser.request('GET', `/api/v1/workspaces/${owner.ws}/mailboxes`)).statusCode).toBe(403);
    expect(
      (await reviewer.browser.request('GET', `/api/v1/workspaces/${owner.ws}/inbox/conversations`)).statusCode,
    ).toBe(403);
  });

  it('hides another workspace mailbox behind 404', async () => {
    const a = await signIn('iso-a');
    const b = await signIn('iso-b');
    sim.addMailbox('google', 'iso@eta.test');
    const out = await connectMailbox(a.browser, a.ws, sim, 'google', { account: 'iso@eta.test' });
    const id = out.mailboxId ?? '';
    for (const [method, url] of [
      ['POST', `/api/v1/workspaces/${b.ws}/mailboxes/${id}/disconnect`],
      ['DELETE', `/api/v1/workspaces/${b.ws}/mailboxes/${id}`],
      ['POST', `/api/v1/workspaces/${b.ws}/mailboxes/${id}/sync`],
    ] as const) {
      const res = await b.browser.request(method, url);
      expect(res.statusCode, url).toBe(404);
    }
    // And through A's workspace ID, B is not a member.
    expect((await b.browser.request('GET', `/api/v1/workspaces/${a.ws}/mailboxes`)).statusCode).toBe(404);
    expect((await overview(b.browser, b.ws)).total).toBe(0);
  });

  it('gives message access only by the connecting person, and only to owners and operators', async () => {
    const owner = await signIn('grant-owner');
    const operator = await join(owner, 'operator', 'grant-operator');
    const reviewer = await join(owner, 'reviewer', 'grant-reviewer');
    sim.addMailbox('google', 'grant@theta.test');
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: 'grant@theta.test' });
    const id = out.mailboxId ?? '';
    let view = await overview(operator.browser, owner.ws);
    expect(view.domains[0]?.mailboxes[0]).toMatchObject({ canRead: false, activity: null, access: null });

    const toReviewer = await owner.browser.request('PUT', `/api/v1/workspaces/${owner.ws}/mailboxes/${id}/access`, {
      payload: { userId: reviewer.userId },
    });
    expect(toReviewer.statusCode).toBe(409);
    const byOperator = await operator.browser.request('PUT', `/api/v1/workspaces/${owner.ws}/mailboxes/${id}/access`, {
      payload: { userId: operator.userId },
    });
    expect(byOperator.statusCode).toBe(403);
    const granted = await owner.browser.request('PUT', `/api/v1/workspaces/${owner.ws}/mailboxes/${id}/access`, {
      payload: { userId: operator.userId },
    });
    expect(granted.statusCode).toBe(204);
    view = await overview(operator.browser, owner.ws);
    expect(view.domains[0]?.mailboxes[0]?.canRead).toBe(true);
    // The operator may give up their own access.
    const left = await operator.browser.request(
      'DELETE',
      `/api/v1/workspaces/${owner.ws}/mailboxes/${id}/access/${operator.userId}`,
    );
    expect(left.statusCode).toBe(204);
    expect((await overview(operator.browser, owner.ws)).domains[0]?.mailboxes[0]?.canRead).toBe(false);
  });
});

describe('disconnecting and reconnecting', () => {
  it('revokes at Google, deletes the credential, stops scheduling, and reconnects the same mailbox', async () => {
    const owner = await signIn('disconnect');
    sim.addMailbox('google', 'cut@iota.test');
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'google', { account: 'cut@iota.test' });
    const id = out.mailboxId ?? '';
    const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/${id}/disconnect`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revocation: 'revoked' });
    expect(sim.isRevoked('cut@iota.test')).toBe(true);
    const left = await adminQuery<{ creds: number; scheduled: number; status: string }>(
      cluster.adminUrl,
      database.name,
      `select (select count(*)::int from coldoutbox.mailbox_credentials where mailbox_id = $1) as creds,
              (select count(*)::int from coldoutbox.mailbox_sync_schedule where mailbox_id = $1 and next_sync_at is not null) as scheduled,
              (select status from coldoutbox.mailboxes where id = $1) as status`,
      [id],
    );
    expect(left.rows[0]).toEqual({ creds: 0, scheduled: 0, status: 'disconnected' });
    const view = await overview(owner.browser, owner.ws);
    expect(view.domains[0]?.mailboxes[0]).toMatchObject({
      status: 'disconnected',
      statusReason: 'disconnected_by_user',
    });

    // Reconnecting with another account is refused; with the same account it comes back.
    sim.addMailbox('google', 'someone-else@iota.test');
    const mismatch = await connectMailbox(
      owner.browser,
      owner.ws,
      sim,
      'google',
      { account: 'someone-else@iota.test' },
      { reconnectMailboxId: id },
    );
    expect(mismatch.result).toBe('account_mismatch');
    const back = await connectMailbox(
      owner.browser,
      owner.ws,
      sim,
      'google',
      { account: 'cut@iota.test' },
      { reconnectMailboxId: id },
    );
    expect(back.result).toBe('reconnected');
    expect(back.mailboxId).toBe(id);
    expect((await overview(owner.browser, owner.ws)).domains[0]?.mailboxes[0]?.status).toBe('connected');
  });

  it('says when Microsoft has no revocation, and removes a mailbox with its data', async () => {
    const owner = await signIn('remove');
    sim.addMailbox('microsoft', 'gone@kappa.test');
    const out = await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: 'gone@kappa.test' });
    const id = out.mailboxId ?? '';
    const res = await owner.browser.request('DELETE', `/api/v1/workspaces/${owner.ws}/mailboxes/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ revocation: 'not_supported' });
    expect((await overview(owner.browser, owner.ws)).total).toBe(0);
    // Removed, so the account can be connected again (here or elsewhere).
    expect(
      (await connectMailbox(owner.browser, owner.ws, sim, 'microsoft', { account: 'gone@kappa.test' })).result,
    ).toBe('connected');
    const activity = await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`);
    const actions = activity.json<{ entries: { action: string; reason: string }[] }>().entries.map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['mailbox.connected', 'mailbox.removed']));
    expect(activity.body).not.toContain('gone@kappa.test');
  });
});

describe('review fixes', () => {
  it('frees a mailbox disconnected in one workspace for another, and refuses taking it back meanwhile', async () => {
    const first = await signIn('free-first');
    const second = await signIn('free-second');
    sim.addMailbox('google', 'moving@lambda.test');
    const out = await connectMailbox(first.browser, first.ws, sim, 'google', { account: 'moving@lambda.test' });
    const id = out.mailboxId ?? '';
    await first.browser.request('POST', `/api/v1/workspaces/${first.ws}/mailboxes/${id}/disconnect`);
    expect(
      (await connectMailbox(second.browser, second.ws, sim, 'google', { account: 'moving@lambda.test' })).result,
    ).toBe('connected');
    // Reconnecting it in the first workspace now finds it connected elsewhere; nothing changes there.
    const back = await connectMailbox(
      first.browser,
      first.ws,
      sim,
      'google',
      { account: 'moving@lambda.test' },
      { reconnectMailboxId: id },
    );
    expect(back.result).toBe('connected_elsewhere');
    expect((await overview(first.browser, first.ws)).domains[0]?.mailboxes[0]?.status).toBe('disconnected');
    expect((await overview(second.browser, second.ws)).connected).toBe(1);
  });

  it('keeps a second consent in another tab working when the first finishes', async () => {
    const owner = await signIn('two-tabs');
    sim.addMailbox('google', 'tab1@mu.test');
    sim.addMailbox('microsoft', 'tab2@mu.test');
    const start = async (provider: 'google' | 'microsoft', account: string) => {
      const res = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
        payload: { provider },
      });
      sim.nextConsent = { account };
      const consent = await fetch(res.json<{ authorizationUrl: string }>().authorizationUrl, { redirect: 'manual' });
      const back = new URL(consent.headers.get('location') ?? '');
      return `${back.pathname}${back.search}`;
    };
    const one = await start('google', 'tab1@mu.test');
    const two = await start('microsoft', 'tab2@mu.test');
    expect((await followCallback(owner.browser, one)).result).toBe('connected');
    expect((await followCallback(owner.browser, two)).result).toBe('connected');
    expect((await overview(owner.browser, owner.ws)).total).toBe(2);
  });
});

describe('provider errors on the callback', () => {
  it('tells a cancelled consent from a policy refusal', async () => {
    const owner = await signIn('callback-errors');
    for (const [error, expected] of [
      ['access_denied', 'denied'],
      ['consent_required', 'admin_policy'],
      ['server_error', 'failed'],
    ] as const) {
      const start = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/mailboxes/connect`, {
        payload: { provider: 'microsoft' },
      });
      const state =
        new URL(start.json<{ authorizationUrl: string }>().authorizationUrl).searchParams.get('state') ?? '';
      const out = await followCallback(
        owner.browser,
        `/api/v1/mailbox-oauth/microsoft/callback?state=${state}&error=${error}`,
      );
      expect(out.result, error).toBe(expected);
    }
  });
});
