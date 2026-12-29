/**
 * Renaming a workspace (owners only), and plain error messages for refused or
 * unreadable requests.
 */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  activityPage,
  createdInvitation,
  errorBody,
  invitationAccepted,
  invitationPreview,
  sessionStatus,
  workspaceDetail,
} from '@coldoutbox/contracts';
import { TestBrowser, apiHarness, type ApiHarness } from '../support/api-harness.ts';
import { createTestDatabase, type TestDatabase } from '../support/db-harness.ts';
import { syntheticIdentity } from '../support/fake-google.ts';

const cluster = inject('testCluster');

let database: TestDatabase;
let h: ApiHarness;

const error = (res: { json: () => unknown }) => errorBody.parse(res.json()).error;

async function signIn(label: string) {
  const who = syntheticIdentity(label);
  const browser = new TestBrowser(h.app);
  const signed = await browser.signIn(h.keys, who);
  return { who, browser, signed, ws: signed.activeWorkspaceId ?? '' };
}

async function join(
  owner: Awaited<ReturnType<typeof signIn>>,
  role: 'operator' | 'reviewer' | 'viewer',
  label: string,
) {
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
  h = await apiHarness(database.url);
});

afterAll(async () => {
  await h.close();
  await database.drop();
});

describe('renaming a workspace', () => {
  it('lets an owner rename it, tidies the name and shows it everywhere', async () => {
    const owner = await signIn('rhea');
    const member = await join(owner, 'viewer', 'sol');
    const pending = createdInvitation.parse(
      (
        await owner.browser.request('POST', `/api/v1/workspaces/${owner.ws}/invitations`, {
          payload: { email: 'later.person@example.com', role: 'viewer' },
        })
      ).json(),
    );

    const res = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, {
      payload: { name: '  Rhea   Job Search \u0007 ' },
    });
    expect(res.statusCode).toBe(200);
    expect(workspaceDetail.parse(res.json())).toMatchObject({ name: 'Rhea Job Search', role: 'owner' });

    // Persisted, and every view reads the new name.
    const reread = workspaceDetail.parse((await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}`)).json());
    expect(reread.name).toBe('Rhea Job Search');
    const memberSession = sessionStatus.parse((await member.browser.request('GET', '/api/v1/session')).json());
    expect(memberSession.session?.workspaces.find((w) => w.id === owner.ws)?.name).toBe('Rhea Job Search');
    // A person holding an unused invitation sees the current name.
    const invitee = new TestBrowser(h.app);
    await invitee.signIn(h.keys, { ...syntheticIdentity('later'), email: 'later.person@example.com' });
    const preview = invitationPreview.parse(
      (await invitee.request('POST', '/api/v1/invitations/preview', { payload: { secret: pending.secret } })).json(),
    );
    expect(preview.workspaceName).toBe('Rhea Job Search');

    const history = activityPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json(),
    );
    expect(history.entries[0]).toMatchObject({
      action: 'workspace.renamed',
      actionLabel: 'Workspace renamed',
      actor: 'Rhea Example',
      subjectType: 'workspace',
      subjectLabel: 'Rhea Job Search',
      reason: 'Renamed from "Rhea\'s workspace" to "Rhea Job Search" by an owner.',
      correlationId: res.headers['x-request-id'],
    });
  });

  it('records nothing when the name does not change', async () => {
    const owner = await signIn('tess');
    const before = activityPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json(),
    );
    const current = workspaceDetail.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}`)).json(),
    );
    // Extra spaces tidy away to the same name, so nothing changes.
    const res = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, {
      payload: { name: `  ${current.name}  ` },
    });
    expect(res.statusCode).toBe(200);
    const after = activityPage.parse(
      (await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}/activity`)).json(),
    );
    expect(after.entries.map((e) => [e.action, e.reason])).toEqual(before.entries.map((e) => [e.action, e.reason]));
  });

  it.each([
    ['an empty name', '', 'Enter a name for the workspace.'],
    ['only spaces', '   \t ', 'Enter a name for the workspace.'],
    ['a name over 80 characters', 'x'.repeat(81), 'Use 80 characters or fewer.'],
  ])('refuses %s with a plain reason', async (_label, name, message) => {
    const owner = await signIn('uma');
    const res = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, { payload: { name } });
    expect(res.statusCode).toBe(422);
    expect(error(res)).toMatchObject({ code: 'invalid_workspace_name', message });
    const reread = workspaceDetail.parse((await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}`)).json());
    expect(reread.name).toBe("Uma's workspace");
  });

  it.each(['operator', 'reviewer', 'viewer'] as const)('refuses a %s', async (role) => {
    const owner = await signIn('vera');
    const member = await join(owner, role, `${role}x`);
    const res = await member.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, {
      payload: { name: 'Taken over' },
    });
    expect([res.statusCode, error(res).code]).toEqual([403, 'permission_denied']);
  });

  it('refuses another workspace, a missing CSRF token and another origin', async () => {
    const owner = await signIn('wren');
    const outsider = await signIn('xena');
    const other = await outsider.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, {
      payload: { name: 'Mine now' },
    });
    expect([other.statusCode, error(other).code]).toEqual([404, 'workspace_not_found']);
    const noCsrf = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, {
      payload: { name: 'No token' },
      csrf: false,
    });
    expect(error(noCsrf).code).toBe('csrf_failed');
    const crossSite = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, {
      payload: { name: 'Cross site' },
      headers: { origin: 'https://evil.example.com' },
    });
    expect(error(crossSite).code).toBe('origin_rejected');
    const reread = workspaceDetail.parse((await owner.browser.request('GET', `/api/v1/workspaces/${owner.ws}`)).json());
    expect(reread.name).toBe("Wren's workspace");
  });
});

describe('plain error messages', () => {
  it('explains a refused request without validator jargon', async () => {
    const owner = await signIn('yuri');
    const res = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, { payload: { name: 42 } });
    expect(res.statusCode).toBe(422);
    expect(error(res)).toMatchObject({
      code: 'invalid_request',
      message: 'Some of the details sent were not accepted. Check them and try again.',
    });
    expect(res.body).not.toMatch(/body\/|must be/);
  });

  it('explains an unreadable request without parser internals', async () => {
    const owner = await signIn('zara');
    const res = await owner.browser.request('PATCH', `/api/v1/workspaces/${owner.ws}`, {
      payload: '<name>xml</name>',
      headers: { 'content-type': 'application/xml' },
    });
    expect(res.statusCode).toBe(415);
    expect(error(res).message).toBe('ColdOutbox could not read that request. Reload the page and try again.');
    expect(res.body).not.toMatch(/Unsupported Media Type|application\/xml/);
  });
});
