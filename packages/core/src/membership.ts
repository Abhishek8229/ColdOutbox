import { can, type Role } from './roles.ts';

/**
 * Membership changes as pure decisions. The API locks the workspace, reads the
 * current facts, asks these functions what is allowed and then writes. A
 * database trigger enforces the last-owner rule again at commit.
 */

export type MembershipRefusal =
  | 'permission_denied'
  | 'not_a_member'
  | 'last_owner'
  | 'same_role'
  | 'cannot_target_self'
  | 'target_not_owner_candidate';

export type Decision = { allowed: true } | { allowed: false; reason: MembershipRefusal };

const allow: Decision = { allowed: true };
const refuse = (reason: MembershipRefusal): Decision => ({ allowed: false, reason });

export interface MemberFacts {
  userId: string;
  role: Role;
}

export interface WorkspaceFacts {
  /** Number of owners right now, read under the workspace lock. */
  ownerCount: number;
}

/** An owner changes another member's role (or their own, if another owner remains). */
export function decideRoleChange(
  actor: MemberFacts,
  target: MemberFacts | null,
  newRole: Role,
  workspace: WorkspaceFacts,
): Decision {
  if (!can(actor.role, 'members.manage')) return refuse('permission_denied');
  if (target === null) return refuse('not_a_member');
  if (target.role === newRole) return refuse('same_role');
  if (target.role === 'owner' && workspace.ownerCount <= 1) return refuse('last_owner');
  return allow;
}

/** An owner removes a member, or any member leaves (actor and target are the same person). */
export function decideRemoval(actor: MemberFacts, target: MemberFacts | null, workspace: WorkspaceFacts): Decision {
  if (target === null) return refuse('not_a_member');
  const leaving = actor.userId === target.userId;
  if (!leaving && !can(actor.role, 'members.manage')) return refuse('permission_denied');
  if (target.role === 'owner' && workspace.ownerCount <= 1) return refuse('last_owner');
  return allow;
}

/** An owner hands ownership to another member and takes a non-owner role in the same step. */
export function decideOwnershipTransfer(
  actor: MemberFacts,
  target: MemberFacts | null,
  newRoleForActor: Role,
): Decision {
  if (!can(actor.role, 'ownership.transfer')) return refuse('permission_denied');
  if (target === null) return refuse('not_a_member');
  if (target.userId === actor.userId) return refuse('cannot_target_self');
  if (target.role === 'owner') return refuse('target_not_owner_candidate');
  if (newRoleForActor === 'owner') return refuse('same_role');
  return allow;
}

export const MEMBERSHIP_REFUSAL_MESSAGES: Record<MembershipRefusal, string> = {
  permission_denied: 'Your role does not allow this.',
  not_a_member: 'That person is not a member of this workspace.',
  last_owner: 'A workspace needs at least one owner. Make another member an owner first.',
  same_role: 'That member already has this role.',
  cannot_target_self: 'Choose another member to receive ownership.',
  target_not_owner_candidate: 'That member is already an owner.',
};
