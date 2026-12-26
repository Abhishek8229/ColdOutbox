import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_LABELS,
  ALL_PERMISSIONS,
  activityReason,
  decideInvitationResponse,
  invitationState,
  INVITABLE_ROLES,
  ROLES,
  can,
  checkWorkspaceName,
  decideOwnershipTransfer,
  decideRemoval,
  decideRoleChange,
  defaultWorkspaceName,
  displayNameFrom,
  isPlausibleEmail,
  maskEmail,
  normalizeEmail,
  normalizeWorkspaceName,
  permissionsFor,
  sameEmail,
} from './index.ts';

describe('permissions', () => {
  it('matches the documented roles exactly', () => {
    const table = Object.fromEntries(ROLES.map((role) => [role, permissionsFor(role)]));
    expect(table).toEqual({
      owner: [
        'workspace.view',
        'workspace.rename',
        'members.view',
        'members.manage',
        'ownership.transfer',
        'activity.view',
        'leads.view',
        'leads.edit',
        'leads.import',
        'leads.export',
        'leads.suppress',
        'leads.unsuppress',
        'mailboxes.view',
        'mailboxes.manage',
        'inbox.read',
        'deliverability.view',
        'deliverability.check',
        'deliverability.manage',
        'holds.manage',
        'campaigns.view',
        'campaigns.edit',
        'campaigns.approve',
        'permissions.record',
        'sending.view',
        'campaigns.launch',
        'sending.stop',
        'sending.resume',
        'sending.limits',
        'inbox.reply',
        'placement.test',
        'compose.send',
        'notifications.view',
        'results.view',
        'ai.generate',
        'ai.manage',
        'samples.manage',
        'research.run',
        'outcomes.record',
        'credits.view',
        'credits.spend',
        'billing.manage',
      ],
      operator: [
        'workspace.view',
        'members.view',
        'activity.view',
        'leads.view',
        'leads.edit',
        'leads.import',
        'leads.export',
        'leads.suppress',
        'mailboxes.view',
        'inbox.read',
        'deliverability.view',
        'deliverability.check',
        'holds.manage',
        'campaigns.view',
        'campaigns.edit',
        'campaigns.approve',
        'permissions.record',
        'sending.view',
        'campaigns.launch',
        'sending.stop',
        'sending.resume',
        'inbox.reply',
        'placement.test',
        'compose.send',
        'notifications.view',
        'results.view',
        'ai.generate',
        'samples.manage',
        'research.run',
        'outcomes.record',
        'credits.view',
        'credits.spend',
      ],
      reviewer: [
        'workspace.view',
        'members.view',
        'leads.view',
        'campaigns.view',
        'campaigns.approve',
        'sending.view',
        'results.view',
      ],
      viewer: ['workspace.view', 'members.view', 'results.view'],
    });
  });

  it('keeps leads away from viewers and imports, exports and edits with owners and operators', () => {
    expect(ROLES.filter((r) => can(r, 'leads.view'))).toEqual(['owner', 'operator', 'reviewer']);
    for (const p of ['leads.edit', 'leads.import', 'leads.export', 'leads.suppress'] as const) {
      expect(ROLES.filter((r) => can(r, p))).toEqual(['owner', 'operator']);
    }
    expect(ROLES.filter((r) => can(r, 'leads.unsuppress'))).toEqual(['owner']);
  });

  it('gives owners every permission and only owners manage the team', () => {
    expect(ALL_PERMISSIONS.every((p) => can('owner', p))).toBe(true);
    expect(ROLES.filter((r) => can(r, 'members.manage'))).toEqual(['owner']);
    expect(ROLES.filter((r) => can(r, 'ownership.transfer'))).toEqual(['owner']);
    expect(ROLES.filter((r) => can(r, 'workspace.rename'))).toEqual(['owner']);
    expect(ROLES.filter((r) => can(r, 'mailboxes.manage'))).toEqual(['owner']);
    // Reviewers and viewers never read mailbox content.
    expect(ROLES.filter((r) => can(r, 'inbox.read'))).toEqual(['owner', 'operator']);
  });

  it('never invites straight into ownership', () => {
    expect(INVITABLE_ROLES).not.toContain('owner');
  });
});

describe('membership decisions', () => {
  const owner = { userId: 'o', role: 'owner' as const };
  const operator = { userId: 'p', role: 'operator' as const };
  const viewer = { userId: 'v', role: 'viewer' as const };

  it('lets an owner change roles but protects the last owner', () => {
    expect(decideRoleChange(owner, operator, 'viewer', { ownerCount: 1 })).toEqual({ allowed: true });
    expect(decideRoleChange(owner, owner, 'operator', { ownerCount: 1 })).toEqual({
      allowed: false,
      reason: 'last_owner',
    });
    expect(decideRoleChange(owner, owner, 'operator', { ownerCount: 2 })).toEqual({ allowed: true });
    expect(decideRoleChange(owner, operator, 'operator', { ownerCount: 1 })).toMatchObject({ reason: 'same_role' });
  });

  it('refuses role changes by anyone but an owner', () => {
    for (const actor of [operator, viewer, { userId: 'r', role: 'reviewer' as const }]) {
      expect(decideRoleChange(actor, viewer, 'operator', { ownerCount: 1 })).toMatchObject({
        reason: 'permission_denied',
      });
    }
    expect(decideRoleChange(owner, null, 'viewer', { ownerCount: 1 })).toMatchObject({ reason: 'not_a_member' });
  });

  it('lets anyone leave except the last owner, and only owners remove others', () => {
    expect(decideRemoval(viewer, viewer, { ownerCount: 1 })).toEqual({ allowed: true });
    expect(decideRemoval(owner, owner, { ownerCount: 1 })).toMatchObject({ reason: 'last_owner' });
    expect(decideRemoval(owner, owner, { ownerCount: 2 })).toEqual({ allowed: true });
    expect(decideRemoval(operator, viewer, { ownerCount: 1 })).toMatchObject({ reason: 'permission_denied' });
    expect(decideRemoval(owner, viewer, { ownerCount: 1 })).toEqual({ allowed: true });
    expect(decideRemoval(owner, null, { ownerCount: 1 })).toMatchObject({ reason: 'not_a_member' });
  });

  it('transfers ownership only from an owner to another non-owner member', () => {
    expect(decideOwnershipTransfer(owner, operator, 'operator')).toEqual({ allowed: true });
    expect(decideOwnershipTransfer(operator, viewer, 'viewer')).toMatchObject({ reason: 'permission_denied' });
    expect(decideOwnershipTransfer(owner, owner, 'operator')).toMatchObject({ reason: 'cannot_target_self' });
    expect(decideOwnershipTransfer(owner, { userId: 'x', role: 'owner' }, 'operator')).toMatchObject({
      reason: 'target_not_owner_candidate',
    });
    expect(decideOwnershipTransfer(owner, operator, 'owner')).toMatchObject({ reason: 'same_role' });
  });
});

describe('identity helpers', () => {
  it('normalises case and spaces only, keeping dots and plus tags', () => {
    expect(normalizeEmail('  Jane.Doe+Jobs@Example.COM ')).toBe('jane.doe+jobs@example.com');
    expect(sameEmail('A@Example.com', 'a@example.com')).toBe(true);
    expect(sameEmail('jane.doe@example.com', 'janedoe@example.com')).toBe(false);
    expect(sameEmail('jane@example.com', 'jane@example.org')).toBe(false);
  });

  it.each([
    ['jane@example.com', true],
    ['jane@example', false],
    ['jane@.example.com', false],
    ['no-at-sign.example.com', false],
    ['two@@example.com', false],
    ['spa ce@example.com', false],
  ])('checks %s plausibility', (email, ok) => {
    expect(isPlausibleEmail(email)).toBe(ok);
  });

  it('masks an address so it can be recognised but not read', () => {
    expect(maskEmail('Jane.Doe@Example.com')).toBe('j•••@example.com');
    expect(maskEmail('broken')).toBe('•••');
  });

  it('derives readable names without control characters', () => {
    expect(displayNameFrom({ name: 'Ada\u0000 Lovelace' })).toBe('Ada Lovelace');
    // Never derived from the address: names are stored in the activity history.
    expect(displayNameFrom({})).toBe('Google user');
    expect(displayNameFrom({ name: 'x'.repeat(300) })).toHaveLength(100);
    expect(defaultWorkspaceName({ givenName: 'Ada' })).toBe("Ada's workspace");
    expect(defaultWorkspaceName({ givenName: 'Charles' })).toBe("Charles' workspace");
    expect(defaultWorkspaceName({ name: 'Grace Hopper' })).toBe("Grace's workspace");
    expect(defaultWorkspaceName({})).toBe('My workspace');
    expect(defaultWorkspaceName({ givenName: 'y'.repeat(200) }).length).toBeLessThanOrEqual(80);
    expect(normalizeWorkspaceName('  Team   One ')).toBe('Team One');
    expect(normalizeWorkspaceName('   ')).toBeNull();
    expect(checkWorkspaceName('  Acme \u0007 Hiring  ')).toEqual({ ok: true, name: 'Acme Hiring' });
    expect(checkWorkspaceName('\t\n')).toEqual({ ok: false, problem: 'empty' });
    expect(checkWorkspaceName('x'.repeat(80))).toMatchObject({ ok: true });
    expect(checkWorkspaceName('x'.repeat(81))).toEqual({ ok: false, problem: 'too_long' });
    expect(activityReason.renamed('Old', 'New')).toBe('Renamed from "Old" to "New" by an owner.');
  });
});

describe('invitations', () => {
  const now = new Date('2026-12-19T12:00:00Z');
  const base = {
    email: 'guest@example.com',
    acceptedAt: null,
    declinedAt: null,
    revokedAt: null,
    expiresAt: new Date('2026-12-26T12:00:00Z'),
  };
  const account = { email: 'Guest@Example.com', isMember: false };

  it('reports each state', () => {
    expect(invitationState(base, now)).toBe('pending');
    expect(invitationState({ ...base, expiresAt: now }, now)).toBe('expired');
    expect(invitationState({ ...base, acceptedAt: now }, now)).toBe('accepted');
    expect(invitationState({ ...base, declinedAt: now }, now)).toBe('declined');
    expect(invitationState({ ...base, revokedAt: now }, now)).toBe('revoked');
  });

  it('allows only the intended account, once, before expiry', () => {
    expect(decideInvitationResponse(base, account, now)).toEqual({ allowed: true });
    expect(decideInvitationResponse(base, { ...account, email: 'other@example.com' }, now)).toMatchObject({
      reason: 'invitation_wrong_account',
    });
    expect(decideInvitationResponse(base, { ...account, isMember: true }, now)).toMatchObject({
      reason: 'already_member',
    });
    expect(decideInvitationResponse({ ...base, acceptedAt: now }, account, now)).toMatchObject({
      reason: 'invitation_used',
    });
    expect(decideInvitationResponse({ ...base, declinedAt: now }, account, now)).toMatchObject({
      reason: 'invitation_used',
    });
    expect(decideInvitationResponse({ ...base, revokedAt: now }, account, now)).toMatchObject({
      reason: 'invitation_revoked',
    });
    expect(decideInvitationResponse({ ...base, expiresAt: now }, account, now)).toMatchObject({
      reason: 'invitation_expired',
    });
  });
});

describe('activity vocabulary', () => {
  it('labels every action and keeps reasons free of addresses', () => {
    for (const action of ACTIVITY_ACTIONS) expect(ACTIVITY_LABELS[action]).toBeTruthy();
    const reasons = [
      activityReason.workspaceCreatedAtSignIn(),
      activityReason.workspaceCreatedOnRequest(),
      activityReason.invited('viewer'),
      activityReason.replacedByNewInvitation(),
      activityReason.withdrawnByOwner(),
      activityReason.accepted('operator'),
      activityReason.declined(),
      activityReason.roleChanged('viewer', 'owner'),
      activityReason.removed('reviewer'),
      activityReason.left('viewer'),
      activityReason.transferred('operator'),
    ];
    for (const reason of reasons) {
      expect(reason).not.toMatch(/@|https?:/);
      expect(reason.length).toBeLessThanOrEqual(300);
    }
    expect(activityReason.roleChanged('viewer', 'owner')).toBe('Changed from Viewer to Owner by an owner.');
  });
});
