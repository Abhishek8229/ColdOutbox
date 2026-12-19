/**
 * Workspace roles and what each may do. This is the single permission table.
 * The API checks it on every request; the web app only displays the result.
 *
 * ARCHITECTURE.md, "Identity and boundaries between customers", item 4:
 * - Owner manages membership, billing, connections and deletion, and can also operate.
 * - Operator manages leads, campaigns, approvals and permitted inboxes.
 * - Reviewer reads permitted drafts, comments and approves, without launching or spending.
 * - Viewer sees allowed results only.
 *
 * S01 implements the permissions that exist so far. Later stages add theirs here.
 */

export const ROLES = ['owner', 'operator', 'reviewer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

/** Roles an invitation may grant. Ownership is given to an existing member, never by link. */
export const INVITABLE_ROLES = ['operator', 'reviewer', 'viewer'] as const satisfies readonly Role[];
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

export const PERMISSIONS = {
  /** Open the workspace and see its name and your own role. */
  'workspace.view': ['owner', 'operator', 'reviewer', 'viewer'],
  /** Change the workspace's name. */
  'workspace.rename': ['owner'],
  /** See who belongs to the workspace and their roles. */
  'members.view': ['owner', 'operator', 'reviewer', 'viewer'],
  /** Invite, revoke invitations, change roles and remove members. */
  'members.manage': ['owner'],
  /** Hand ownership to another member. */
  'ownership.transfer': ['owner'],
  /** Read the workspace activity history. */
  'activity.view': ['owner', 'operator'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function can(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export function permissionsFor(role: Role): Permission[] {
  return ALL_PERMISSIONS.filter((permission) => can(role, permission));
}

export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  operator: 'Operator',
  reviewer: 'Reviewer',
  viewer: 'Viewer',
};

/** One-line descriptions shown when choosing a role. Present tense, no promises about unbuilt features. */
export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  owner: 'Manages the team and ownership, and can do everything an operator can.',
  operator: 'Runs the workspace day to day and can read the activity history.',
  reviewer: 'Reviews and approves work. Cannot launch, spend or manage the team.',
  viewer: 'Can see the workspace and its results only.',
};
