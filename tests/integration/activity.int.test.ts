/**
 * Activity history (1.57): every important change writes one entry with its
 * database update, readable only by permitted members of that workspace, and
 * free of addresses, invitation links, secrets and credentials.
 */
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  activityPage,
  createdInvitation,
  errorBody,
  invitationAccepted,
  type ActivityPage,
} from '@coldoutbox/contracts';
import { TestBrowser, adminQuery, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { mintIdToken, syntheticIdentity, type SyntheticIdentity } from '../support/fake-google.ts';
import { createLogger } from '../support/workspace.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;
const logLines: string[] = [];

const admin = <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  adminQuery<T>(cluster.adminUrl, database.name, text, values);
const code = (res: { json: () => unknown }) => errorBody.parse(res.json()).error.code;

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, signed, ws: signed.activeWorkspaceId ?? '' };
}

async function activity(browser: TestBrowser, workspaceId: string, query = ''): Promise<ActivityPage> {
  const res = await browser.request('GET', `/api/v1/workspaces/${workspaceId}/activity${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return activityPage.parse(res.json());
}

beforeAll(async () => {
  database = await createTestDatabase(cluster);
  const logger = createLogger({
    service: 'test',
    level: 'info',
    version: 'test',
    destination: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logLines.push(chunk.toString('utf8'));
        callback();
      },
    }),
  });
  h = await apiHarness(database.url, { logger });
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('activity history', () => {
  it('records each team change with actor, action, time, reason, record and correlation ID', async () => {
    const owner = await signIn('anya');
    const guest = await signIn('boris');
    const invite = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
      payload: { email: guest.who.email, role: 'viewer' },
    });
    const { invitation, secret } = createdInvitation.parse(invite.json());
    const accept = await guest.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
    guest.browser.csrfToken = invitationAccepted.parse(accept.json()).session.csrfToken;
    const promote = await owner.browser.request(
      'PATCH',
      `/api/v1/workspaces/${owner.ws}/members/${guest.signed.userId}`,
      {
        payload: { role: 'operator' },
      },
    );
    const remove = await owner.browser.request(
      'DELETE',
      `/api/v1/workspaces/${owner.ws}/members/${guest.signed.userId}`,
    );

    const page = await activity(owner.browser, owner.ws);
    const summary = page.entries.map((e) => [e.action, e.actor, e.subjectType, e.subjectLabel, e.reason]);
    expect(summary).toEqual([
      ['member.removed', 'Anya Example', 'member', 'Boris Example', 'Removed by an owner. Previous role: Operator.'],
      [
        'member.role_changed',
        'Anya Example',
        'member',
        'Boris Example',
        'Changed from Viewer to Operator by an owner.',
      ],
      [
        'invitation.accepted',
        'Boris Example',
        'member',
        'Boris Example',
        'Joined as Viewer by accepting an invitation.',
      ],
      ['invitation.created', 'Anya Example', 'invitation', 'Invitation (viewer)', 'Invited by private link as Viewer.'],
      [
        'workspace.created',
        'Anya Example',
        'workspace',
        "Anya's workspace",
        'Private workspace created at first sign-in.',
      ],
    ]);
    expect(page.entries.map((e) => e.actionLabel)).toEqual([
      'Member removed',
      'Role changed',
      'Invitation accepted',
      'Invitation created',
      'Workspace created',
    ]);
    // The correlation ID is the request ID the API returned for that change.
    const byAction = Object.fromEntries(page.entries.map((e) => [e.action, e]));
    expect(byAction['invitation.created']?.correlationId).toBe(invite.headers['x-request-id']);
    expect(byAction['invitation.created']?.subjectId).toBe(invitation.id);
    expect(byAction['invitation.accepted']?.correlationId).toBe(accept.headers['x-request-id']);
    expect(byAction['member.role_changed']?.correlationId).toBe(promote.headers['x-request-id']);
    expect(byAction['member.removed']?.correlationId).toBe(remove.headers['x-request-id']);
    const times = page.entries.map((e) => Date.parse(e.occurredAt));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
  });

  it('writes nothing when a change is refused', async () => {
    const owner = await signIn('cleo');
    const before = (await activity(owner.browser, owner.ws)).entries.length;
    const refused = await owner.browser.request(
      'DELETE',
      `/api/v1/workspaces/${owner.ws}/members/${owner.signed.userId}`,
    );
    expect(code(refused)).toBe('last_owner');
    const bad = await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
      payload: { email: 'nope', role: 'viewer' },
    });
    expect(bad.statusCode).toBe(422);
    expect((await activity(owner.browser, owner.ws)).entries.length).toBe(before);
  });

  it('pages from newest to oldest with a cursor', async () => {
    const owner = await signIn('dara');
    for (let i = 0; i < 5; i += 1) {
      await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
        payload: { email: `person${String(i)}@example.com`, role: 'viewer' },
      });
    }
    const first = await activity(owner.browser, owner.ws, '?limit=4');
    expect(first.entries).toHaveLength(4);
    expect(first.nextCursor).not.toBeNull();
    const second = await activity(owner.browser, owner.ws, `?limit=4&before=${String(first.nextCursor)}`);
    expect(second.entries).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    const ids = [...first.entries, ...second.entries].map((e) => e.id);
    expect(new Set(ids).size).toBe(6);
    expect((await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity?limit=0`)).statusCode).toBe(
      422,
    );
    expect((await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity?before=x`)).statusCode).toBe(
      422,
    );
  });

  it.each(['reviewer', 'viewer'] as const)('is not shown to a %s', async (role) => {
    const owner = await signIn('ezra');
    const member = await signIn(role);
    const { secret } = createdInvitation.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
          payload: { email: member.who.email, role },
        })
      ).json(),
    );
    await member.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
    const res = await member.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`);
    expect([res.statusCode, code(res)]).toEqual([403, 'permission_denied']);
  });

  it('is shown to an operator, and never across workspaces', async () => {
    const owner = await signIn('fay');
    const operator = await signIn('gil');
    const outsider = await signIn('hal');
    const { secret } = createdInvitation.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
          payload: { email: operator.who.email, role: 'operator' },
        })
      ).json(),
    );
    const accepted = await operator.browser.request('POST', '/api/v1/invitations/accept', { payload: { secret } });
    operator.browser.csrfToken = invitationAccepted.parse(accepted.json()).session.csrfToken;
    expect((await activity(operator.browser, owner.ws)).entries.length).toBeGreaterThan(0);
    const other = await outsider.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`);
    expect([other.statusCode, code(other)]).toEqual([404, 'workspace_not_found']);
    const own = await activity(outsider.browser, outsider.ws);
    expect(own.entries.map((e) => e.action)).toEqual(['workspace.created']);
  });
});

describe('privacy', () => {
  it('keeps addresses, invitation secrets, tokens and cookies out of history and logs', async () => {
    const owner = await signIn('iris');
    const guestWho: SyntheticIdentity = syntheticIdentity('jules');
    const created = createdInvitation.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
          payload: { email: guestWho.email, role: 'reviewer' },
        })
      ).json(),
    );
    const guest = new TestBrowser(h.app);
    const nonce = await guest.startAttempt();
    const credential = mintIdToken(h.keys, guestWho, { nonce });
    await guest.postCredential(credential);
    await guest.request('POST', '/api/v1/invitations/preview', { payload: { secret: created.secret } });
    await guest.request('POST', '/api/v1/invitations/accept', { payload: { secret: created.secret } });

    const rows = await admin<{ row: string }>('select row_to_json(a)::text as row from coldoutbox.activity_events a');
    const history = rows.rows.map((r) => r.row).join('\n');
    const logs = logLines.join('');
    const secrets = [
      created.secret,
      credential,
      nonce,
      guestWho.email,
      owner.who.email,
      owner.browser.cookies.get('co_session') ?? 'missing',
      guest.cookies.get('co_session') ?? 'missing',
      owner.browser.csrfToken ?? 'missing',
    ];
    for (const secret of secrets) {
      expect(history).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
    expect(history).not.toMatch(/@/);
    expect(history).not.toMatch(/\/invite#/);
    expect(logs).toContain('invitation accepted');
  });
});
