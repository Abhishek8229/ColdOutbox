/**
 * Teams (2.20) and permissions on real PostgreSQL: invitations by private link,
 * roles, removal, ownership transfer, the last-owner rule under concurrency,
 * and immediate loss of access for existing sessions.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  createdInvitation,
  errorBody,
  invitationAccepted,
  invitationList,
  invitationPreview,
  memberList,
  sessionStatus,
  workspaceDetail,
} from '@coldoutbox/contracts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness, type SignedIn } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity, type SyntheticIdentity } from '../support/fake-google.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values);
const code = (res: { json: () => unknown }) => errorBody.parse(res.json()).error.code;

interface Person {
  who: SyntheticIdentity;
  browser: TestBrowser;
  signed: SignedIn;
}

async function person(label: string, options: { deferWorkspace?: boolean } = {}): Promise<Person> {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who, options);
  return { who, browser, signed };
}

const ws = (p: Person) => p.signed.activeWorkspaceId ?? '';

async function invite(owner: Person, email: string, role: 'operator' | 'reviewer' | 'viewer' = 'operator') {
  const res = await owner.browser.request('POST', `/api/v1/workspaces/${ws(owner)}/invitations`, {
    payload: { email, role },
  });
  expect(res.statusCode, res.body).toBe(201);
  return createdInvitation.parse(res.json());
}

async function join(owner: Person, member: Person, role: 'operator' | 'reviewer' | 'viewer' = 'operator') {
  const { secret } = await invite(owner, member.who.email, role);
  const res = await member.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
  expect(res.statusCode, res.body).toBe(200);
  member.browser.csrfToken = invitationAccepted.parse(res.json()).session.csrfToken;
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  h = await apiHarness(database.url);
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('invitations by private link', () => {
  it('lets the intended account preview and accept, once, and rotates its session', async () => {
    const owner = await person('olivia');
    const guest = await person('gus');
    const { invitation, secret } = await invite(owner, guest.who.email.toUpperCase(), 'reviewer');
    expect(invitation).toMatchObject({ email: guest.who.email, role: 'reviewer', state: 'pending' });
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const preview = invitationPreview.parse(
      (await guest.browser.request('POST', '/api/v1/invitations/preview', { payload: { secret } })).json(),
    );
    expect(preview).toMatchObject({
      workspaceName: "Olivia's workspace",
      invitedBy: 'Olivia Example',
      role: 'reviewer',
      state: 'pending',
      forThisAccount: true,
      alreadyMember: false,
    });
    expect(preview.intendedFor).toBe(`g•••@example.com`);

    const oldCookie = guest.browser.cookies.get('co_session') ?? '';
    const accepted = await guest.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
    expect(accepted.statusCode).toBe(200);
    const body = invitationAccepted.parse(accepted.json());
    expect(body.workspaceId).toBe(ws(owner));
    expect(body.session.workspaces.map((w) => [w.name, w.role]).sort()).toEqual([
      ["Gus' workspace", 'owner'],
      ["Olivia's workspace", 'reviewer'],
    ]);

    // The session was replaced: the old cookie no longer works, the new one does.
    expect(guest.browser.cookies.get('co_session')).not.toBe(oldCookie);
    const stale = new TestBrowser(h.app);
    stale.cookies.set('co_session', oldCookie);
    expect(sessionStatus.parse((await stale.request('GET', '/api/v1/session')).json()).session).toBeNull();
    guest.browser.csrfToken = body.session.csrfToken;
    const detail = workspaceDetail.parse(
      (await guest.browser.request('GET', `/api/v1/workspaces/${ws(owner)}`)).json(),
    );
    expect(detail).toMatchObject({ role: 'reviewer', memberCount: 2 });

    // Single use.
    const again = await guest.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
    expect(again.statusCode).toBe(410);
    expect(code(again)).toBe('invitation_used');
    const list = invitationList.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${ws(owner)}/invitations`)).json(),
    );
    expect(list.invitations.find((i) => i.id === invitation.id)?.state).toBe('accepted');
  });

  it('refuses another account, even on the same email domain, without using the invitation up', async () => {
    const owner = await person('otto');
    const intended = syntheticIdentity('ingrid');
    const { secret } = await invite(owner, intended.email);
    const sameDomain = await person('mallory');
    const preview = invitationPreview.parse(
      (await sameDomain.browser.request('POST', '/api/v1/invitations/preview', { payload: { secret } })).json(),
    );
    expect(preview.forThisAccount).toBe(false);
    for (const action of ['accept', 'decline']) {
      const res = await sameDomain.browser.request('POST', `/api/v1/invitations/${action}`, { payload: { secret } });
      expect(res.statusCode).toBe(403);
      expect(code(res)).toBe('invitation_wrong_account');
    }
    // Sharing the domain grants nothing.
    expect((await sameDomain.browser.request('GET', `/api/v1/workspaces/${ws(owner)}`)).statusCode).toBe(404);
    // The intended person can still use it.
    const browser = new TestBrowser(h.app);
    await browser.signIn(h.keys, intended);
    expect((await browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } })).statusCode).toBe(200);
  });

  it('refuses expired, withdrawn, replaced, unknown and malformed links', async () => {
    const owner = await person('oscar');
    const guest = await person('gwen');

    const expired = await invite(owner, guest.who.email);
    await admin(`update coldoutbox.invitations set expires_at = now() - interval '1 second' where id = $1`, [
      expired.invitation.id,
    ]);
    const expiredRes = await guest.browser.request('POST', '/api/v1/invitations/accept', {
      payload: { secret: expired.secret },
    });
    expect([expiredRes.statusCode, code(expiredRes)]).toEqual([410, 'invitation_expired']);

    const first = await invite(owner, guest.who.email);
    const second = await invite(owner, guest.who.email, 'viewer');
    const replaced = await guest.browser.request('POST', '/api/v1/invitations/accept', {
      payload: { secret: first.secret },
    });
    expect([replaced.statusCode, code(replaced)]).toEqual([410, 'invitation_revoked']);

    const revoke = await owner.browser.request(
      'DELETE',
      `/api/v1/workspaces/${ws(owner)}/invitations/${second.invitation.id}`,
    );
    expect(revoke.statusCode).toBe(204);
    const revokedRes = await guest.browser.request('POST', '/api/v1/invitations/accept', {
      payload: { secret: second.secret },
    });
    expect([revokedRes.statusCode, code(revokedRes)]).toEqual([410, 'invitation_revoked']);
    const revokeAgain = await owner.browser.request(
      'DELETE',
      `/api/v1/workspaces/${ws(owner)}/invitations/${second.invitation.id}`,
    );
    expect(revokeAgain.statusCode).toBe(409);

    const unknown = await guest.browser.request('POST', '/api/v1/invitations/accept', {
      payload: { secret: 'A'.repeat(43) },
    });
    expect([unknown.statusCode, code(unknown)]).toEqual([404, 'invitation_not_found']);
    const malformed = await guest.browser.request('POST', '/api/v1/invitations/accept', {
      payload: { secret: 'short' },
    });
    expect(malformed.statusCode).toBe(422);
    expect((await guest.browser.request('GET', `/api/v1/workspaces/${ws(owner)}`)).statusCode).toBe(404);
  });

  it('requires sign-in to open a link', async () => {
    const owner = await person('opal');
    const { secret } = await invite(owner, 'someone@example.com');
    const anonymous = new TestBrowser(h.app);
    const res = await anonymous.request('POST', '/api/v1/invitations/preview', { payload: { secret } });
    expect(res.statusCode).toBe(401);
  });

  it('lets a new account join without creating a private workspace, or decline and get one', async () => {
    const owner = await person('orla');
    const joiner = syntheticIdentity('nina');
    const decliner = syntheticIdentity('ned');
    const joinLink = await invite(owner, joiner.email);
    const declineLink = await invite(owner, decliner.email);

    const joinBrowser = new TestBrowser(h.app);
    const joined = await joinBrowser.signIn(h.keys, joiner, { deferWorkspace: true });
    expect(joined.body).toMatchObject({ provisioned: false, workspaces: [] });
    const accepted = invitationAccepted.parse(
      (
        await joinBrowser.request('POST', '/api/v1/invitations/accept', { payload: { secret: joinLink.secret } })
      ).json(),
    );
    expect(accepted.session).toMatchObject({ provisioned: true, workspaces: [{ id: ws(owner), role: 'operator' }] });

    const declineBrowser = new TestBrowser(h.app);
    await declineBrowser.signIn(h.keys, decliner, { deferWorkspace: true });
    const declined = await declineBrowser.request('POST', '/api/v1/invitations/decline', {
      payload: { secret: declineLink.secret },
    });
    expect(declined.statusCode).toBe(200);
    const { workspaceId } = declined.json<{ workspaceId: string }>();
    expect(workspaceId).not.toBe(ws(owner));
    const session = sessionStatus.parse((await declineBrowser.request('GET', '/api/v1/session')).json()).session;
    expect(session?.workspaces).toEqual([{ id: workspaceId, name: "Ned's workspace", role: 'owner' }]);
  });

  it('accepts once when the same person accepts in two tabs at the same time', async () => {
    const owner = await person('ophelia');
    const who = syntheticIdentity('twin');
    const tabA = new TestBrowser(h.app);
    const tabB = new TestBrowser(h.app);
    await tabA.signIn(h.keys, who);
    await tabB.signIn(h.keys, who);
    const { secret } = await invite(owner, who.email);
    const results = await Promise.all([
      tabA.request('POST', '/api/v1/invitations/accept', { payload: { secret } }),
      tabB.request('POST', '/api/v1/invitations/accept', { payload: { secret } }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 410]);
    const members = await admin<{ n: number }>(
      'select count(*)::int as n from coldoutbox.memberships where workspace_id = $1',
      [ws(owner)],
    );
    expect(members.rows[0]?.n).toBe(2);
  });

  it('handles accept, withdraw and re-invite of one invitation at the same moment without a deadlock', async () => {
    for (let round = 0; round < 5; round += 1) {
      const owner = await person(`race${String(round)}`);
      const guest = await person(`racer${String(round)}`);
      const { invitation, secret } = await invite(owner, guest.who.email);
      const [accept, withdraw, reinvite] = await Promise.all([
        guest.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } }),
        owner.browser.request('DELETE', `/api/v1/workspaces/${ws(owner)}/invitations/${invitation.id}`),
        owner.browser.request('POST', `/api/v1/workspaces/${ws(owner)}/invitations`, {
          payload: { email: guest.who.email, role: 'viewer' },
        }),
      ]);
      // Never a server error: each request either wins or is refused with a reason.
      for (const res of [accept, withdraw, reinvite]) expect(res.statusCode, res.body).toBeLessThan(500);
      const joined = accept.statusCode === 200;
      const members = await admin<{ n: number }>(
        'select count(*)::int as n from coldoutbox.memberships where workspace_id = $1',
        [ws(owner)],
      );
      expect(members.rows[0]?.n).toBe(joined ? 2 : 1);
    }
  });

  it('refuses to invite an existing member or a malformed address', async () => {
    const owner = await person('omar');
    const member = await person('mia');
    await join(owner, member);
    const res = await owner.browser.request('POST', `/api/v1/workspaces/${ws(owner)}/invitations`, {
      payload: { email: member.who.email, role: 'viewer' },
    });
    expect([res.statusCode, code(res)]).toEqual([409, 'already_member']);
    const bad = await owner.browser.request('POST', `/api/v1/workspaces/${ws(owner)}/invitations`, {
      payload: { email: 'not-an-address', role: 'viewer' },
    });
    expect(bad.statusCode).toBe(422);
    const ownerRole = await owner.browser.request('POST', `/api/v1/workspaces/${ws(owner)}/invitations`, {
      payload: { email: 'new@example.com', role: 'owner' },
    });
    expect(ownerRole.statusCode).toBe(422);
  });
});

describe('roles and permissions', () => {
  it.each(['operator', 'reviewer', 'viewer'] as const)('a %s can see the team but cannot manage it', async (role) => {
    const owner = await person('owen');
    const member = await person(role);
    await join(owner, member, role);
    const path = `/api/v1/workspaces/${ws(owner)}`;
    expect((await member.browser.request('GET', `${path}/members`)).statusCode).toBe(200);
    const attempts = await Promise.all([
      member.browser.request('GET', `${path}/invitations`),
      member.browser.request('POST', `${path}/invitations`, { payload: { email: 'x@example.com', role: 'viewer' } }),
      member.browser.request('PATCH', `${path}/members/${owner.signed.userId}`, { payload: { role: 'viewer' } }),
      member.browser.request('DELETE', `${path}/members/${owner.signed.userId}`),
      member.browser.request('POST', `${path}/ownership-transfer`, {
        payload: { userId: member.signed.userId, newRole: 'viewer' },
      }),
    ]);
    expect(attempts.map((r) => r.statusCode)).toEqual([403, 403, 403, 403, 403]);
    expect(attempts.every((r) => code(r) === 'permission_denied')).toBe(true);
  });

  it('applies a role change to an existing session at once, both up and down', async () => {
    const owner = await person('ruth');
    const member = await person('sam');
    await join(owner, member, 'viewer');
    const invitations = `/api/v1/workspaces/${ws(owner)}/invitations`;
    expect((await member.browser.request('GET', invitations)).statusCode).toBe(403);

    const promote = await owner.browser.request(
      'PATCH',
      `/api/v1/workspaces/${ws(owner)}/members/${member.signed.userId}`,
      {
        payload: { role: 'owner' },
      },
    );
    expect(promote.statusCode).toBe(204);
    expect((await member.browser.request('GET', invitations)).statusCode).toBe(200);

    const demote = await owner.browser.request(
      'PATCH',
      `/api/v1/workspaces/${ws(owner)}/members/${member.signed.userId}`,
      {
        payload: { role: 'viewer' },
      },
    );
    expect(demote.statusCode).toBe(204);
    const after = await member.browser.request('GET', invitations);
    expect([after.statusCode, code(after)]).toEqual([403, 'permission_denied']);
    expect(
      workspaceDetail.parse((await member.browser.request('GET', `/api/v1/workspaces/${ws(owner)}`)).json()).role,
    ).toBe('viewer');
  });

  it('removes a member and their existing session loses access immediately', async () => {
    const owner = await person('rita');
    const member = await person('ravi');
    await join(owner, member);
    expect((await member.browser.request('GET', `/api/v1/workspaces/${ws(owner)}/members`)).statusCode).toBe(200);

    const removed = await owner.browser.request(
      'DELETE',
      `/api/v1/workspaces/${ws(owner)}/members/${member.signed.userId}`,
    );
    expect(removed.statusCode).toBe(204);
    for (const path of ['', '/members']) {
      const res = await member.browser.request('GET', `/api/v1/workspaces/${ws(owner)}${path}`);
      expect([res.statusCode, code(res)]).toEqual([404, 'workspace_not_found']);
    }
    const session = sessionStatus.parse((await member.browser.request('GET', '/api/v1/session')).json()).session;
    expect(session?.workspaces.map((w) => w.id)).toEqual([ws(member)]);
  });

  it('lets a member leave, but not the last owner', async () => {
    const owner = await person('lena');
    const member = await person('leo');
    await join(owner, member, 'viewer');
    const leave = await member.browser.request(
      'DELETE',
      `/api/v1/workspaces/${ws(owner)}/members/${member.signed.userId}`,
    );
    expect(leave.statusCode).toBe(204);
    const ownerLeaves = await owner.browser.request(
      'DELETE',
      `/api/v1/workspaces/${ws(owner)}/members/${owner.signed.userId}`,
    );
    expect([ownerLeaves.statusCode, code(ownerLeaves)]).toEqual([409, 'last_owner']);
    const ownerDemotes = await owner.browser.request(
      'PATCH',
      `/api/v1/workspaces/${ws(owner)}/members/${owner.signed.userId}`,
      {
        payload: { role: 'operator' },
      },
    );
    expect([ownerDemotes.statusCode, code(ownerDemotes)]).toEqual([409, 'last_owner']);
  });

  it('keeps one owner when two owners demote or remove each other at the same moment', async () => {
    for (const kind of ['demote', 'remove', 'leave'] as const) {
      const a = await person(`alpha${kind}`);
      const b = await person(`beta${kind}`);
      await join(a, b);
      await a.browser.request('PATCH', `/api/v1/workspaces/${ws(a)}/members/${b.signed.userId}`, {
        payload: { role: 'owner' },
      });
      const path = (actor: Person, target: Person) =>
        `/api/v1/workspaces/${ws(a)}/members/${(kind === 'leave' ? actor : target).signed.userId}`;
      const act = (actor: Person, target: Person) =>
        kind === 'demote'
          ? actor.browser.request('PATCH', path(actor, target), { payload: { role: 'viewer' } })
          : actor.browser.request('DELETE', path(actor, target));
      const results = await Promise.all([act(a, b), act(b, a)]);
      // One change wins. The other is refused: the loser is no longer an owner (403), no longer a
      // member (404), or would be the last owner (409).
      const codes = results.map((r) => r.statusCode).sort();
      expect(codes[0], kind).toBe(204);
      expect([403, 404, 409], kind).toContain(codes[1]);
      const owners = await admin<{ n: number }>(
        `select count(*)::int as n from coldoutbox.memberships where workspace_id = $1 and role = 'owner'`,
        [ws(a)],
      );
      expect(owners.rows[0]?.n, kind).toBe(1);
    }
  });

  it('transfers ownership in one step and rotates the previous owner session', async () => {
    const owner = await person('tara');
    const member = await person('tom');
    await join(owner, member, 'reviewer');
    const oldCookie = owner.browser.cookies.get('co_session');
    const res = await owner.browser.request('POST', `/api/v1/workspaces/${ws(owner)}/ownership-transfer`, {
      payload: { userId: member.signed.userId, newRole: 'operator' },
    });
    expect(res.statusCode).toBe(204);
    expect(owner.browser.cookies.get('co_session')).not.toBe(oldCookie);
    const session = sessionStatus.parse((await owner.browser.request('GET', '/api/v1/session')).json()).session;
    owner.browser.csrfToken = session?.csrfToken ?? null;
    const members = memberList.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${ws(owner)}/members`)).json(),
    );
    expect(Object.fromEntries(members.members.map((m) => [m.displayName, m.role]))).toEqual({
      'Tara Example': 'operator',
      'Tom Example': 'owner',
    });
    const noLonger = await owner.browser.request('GET', `/api/v1/workspaces/${ws(owner)}/invitations`);
    expect(noLonger.statusCode).toBe(403);
    const toSelf = await member.browser.request('POST', `/api/v1/workspaces/${ws(owner)}/ownership-transfer`, {
      payload: { userId: member.signed.userId, newRole: 'operator' },
    });
    expect(code(toSelf)).toBe('cannot_target_self');
  });

  it("cannot reach another workspace's invitations or members by ID", async () => {
    const a = await person('ana');
    const b = await person('bea');
    const { invitation } = await invite(b, 'someone.else@example.com');
    const attempts = await Promise.all([
      a.browser.request('DELETE', `/api/v1/workspaces/${ws(a)}/invitations/${invitation.id}`),
      a.browser.request('DELETE', `/api/v1/workspaces/${ws(b)}/invitations/${invitation.id}`),
      a.browser.request('PATCH', `/api/v1/workspaces/${ws(a)}/members/${b.signed.userId}`, {
        payload: { role: 'viewer' },
      }),
      a.browser.request('PATCH', `/api/v1/workspaces/${ws(b)}/members/${b.signed.userId}`, {
        payload: { role: 'viewer' },
      }),
      a.browser.request('DELETE', `/api/v1/workspaces/${ws(b)}/members/${b.signed.userId}`),
      a.browser.request('GET', `/api/v1/workspaces/${ws(b)}/invitations`),
      a.browser.request('DELETE', `/api/v1/workspaces/${ws(a)}/invitations/${randomUUID()}`),
    ]);
    expect(attempts.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    const still = await admin<{ revoked_at: Date | null }>(
      'select revoked_at from coldoutbox.invitations where id = $1',
      [invitation.id],
    );
    expect(still.rows[0]?.revoked_at).toBeNull();
  });
});

describe('database backstop', () => {
  it('refuses at commit to leave a workspace without an owner, even when the API check is skipped', async () => {
    const owner = await person('solo');
    const pg = await import('pg');
    const client = new pg.default.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query('begin');
      await client.query(
        `select set_config('coldoutbox.user_id', $1, true), set_config('coldoutbox.workspace_id', $2, true)`,
        [owner.signed.userId, ws(owner)],
      );
      await client.query(`update coldoutbox.memberships set role = 'viewer' where workspace_id = $1`, [ws(owner)]);
      await expect(client.query('commit')).rejects.toThrow(/at least one owner/);
    } finally {
      await client.end();
    }
    const roles = await admin<{ role: string }>('select role from coldoutbox.memberships where workspace_id = $1', [
      ws(owner),
    ]);
    expect(roles.rows).toEqual([{ role: 'owner' }]);
  });

  it('refuses an owner change whose transaction dropped the workspace context before commit', async () => {
    const a = await person('ctxa');
    const b = await person('ctxb');
    await join(a, b);
    await a.browser.request('PATCH', `/api/v1/workspaces/${ws(a)}/members/${b.signed.userId}`, {
      payload: { role: 'owner' },
    });
    const pg = await import('pg');
    const client = new pg.default.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query('begin');
      await client.query(
        `select set_config('coldoutbox.user_id', $1, true), set_config('coldoutbox.workspace_id', $2, true)`,
        [a.signed.userId, ws(a)],
      );
      // Demote both owners, then clear the context so the guard could no longer count owners.
      await client.query(`update coldoutbox.memberships set role = 'viewer' where workspace_id = $1`, [ws(a)]);
      await client.query(`select set_config('coldoutbox.workspace_id', '', true)`);
      await expect(client.query('commit')).rejects.toThrow(/without its workspace context/);
    } finally {
      await client.end();
    }
    const owners = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.memberships where workspace_id = $1 and role = 'owner'`,
      [ws(a)],
    );
    expect(owners.rows[0]?.n).toBe(2);
  });

  it('rolls an activity entry back with the change it describes', async () => {
    const owner = await person('rollback');
    const pg = await import('pg');
    const client = new pg.default.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query('begin');
      await client.query(
        `select set_config('coldoutbox.user_id', $1, true), set_config('coldoutbox.workspace_id', $2, true)`,
        [owner.signed.userId, ws(owner)],
      );
      // The same pair of writes a role change makes: the entry, then the change. The change fails at commit.
      await client.query(
        `insert into coldoutbox.activity_events
           (workspace_id, actor_user_id, actor_name, action, reason, subject_type, subject_id, subject_label, correlation_id)
         values ($1, $2, 'Rollback Example', 'member.role_changed', 'Changed by test.', 'member', $2, 'Rollback Example', 'rollback-test')`,
        [ws(owner), owner.signed.userId],
      );
      await client.query(`update coldoutbox.memberships set role = 'viewer' where workspace_id = $1`, [ws(owner)]);
      await expect(client.query('commit')).rejects.toThrow(/at least one owner/);
    } finally {
      await client.end();
    }
    const entries = await admin<{ n: number }>(
      `select count(*)::int as n from coldoutbox.activity_events where correlation_id = 'rollback-test'`,
    );
    expect(entries.rows[0]?.n).toBe(0);
  });

  it('keeps activity entries append-only for the runtime role', async () => {
    const owner = await person('ledger');
    const pg = await import('pg');
    const client = new pg.default.Client({ connectionString: database.url });
    await client.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [ws(owner)]);
      await expect(client.query(`update coldoutbox.activity_events set reason = 'x'`)).rejects.toThrow(
        /permission denied/,
      );
      await client.query('rollback');
      await client.query('begin');
      await client.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [ws(owner)]);
      await expect(client.query(`delete from coldoutbox.activity_events`)).rejects.toThrow(/permission denied/);
      await client.query('rollback');
    } finally {
      await client.end();
    }
  });
});
