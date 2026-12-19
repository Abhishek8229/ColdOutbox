import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  INVITABLE_ROLES,
  ROLES,
  can,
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
      owner: ['workspace.view', 'members.view', 'members.manage', 'ownership.transfer', 'activity.view'],
      operator: ['workspace.view', 'members.view', 'activity.view'],
      reviewer: ['workspace.view', 'members.view'],
      viewer: ['workspace.view', 'members.view'],
    });
  });

  it('gives owners every permission and only owners manage the team', () => {
    expect(ALL_PERMISSIONS.every((p) => can('owner', p))).toBe(true);
    expect(ROLES.filter((r) => can(r, 'members.manage'))).toEqual(['owner']);
    expect(ROLES.filter((r) => can(r, 'ownership.transfer'))).toEqual(['owner']);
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
    expect(displayNameFrom({ name: 'Ada\u0000 Lovelace', email: 'ada@example.com' })).toBe('Ada Lovelace');
    expect(displayNameFrom({ email: 'grace@example.com' })).toBe('grace');
    expect(displayNameFrom({ name: 'x'.repeat(300), email: 'a@example.com' })).toHaveLength(100);
    expect(defaultWorkspaceName({ givenName: 'Ada' })).toBe("Ada's workspace");
    expect(defaultWorkspaceName({ givenName: 'Charles' })).toBe("Charles' workspace");
    expect(defaultWorkspaceName({ name: 'Grace Hopper' })).toBe("Grace's workspace");
    expect(defaultWorkspaceName({})).toBe('My workspace');
    expect(defaultWorkspaceName({ givenName: 'y'.repeat(200) }).length).toBeLessThanOrEqual(80);
    expect(normalizeWorkspaceName('  Team   One ')).toBe('Team One');
    expect(normalizeWorkspaceName('   ')).toBeNull();
  });
});
