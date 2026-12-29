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
  /** Read the activity history. */
  'activity.view': ['owner', 'operator'],
  /** See leads, imports, sources and checks. */
  'leads.view': ['owner', 'operator', 'reviewer'],
  /** Edit leads, tags, lists, stages and saved views, including bulk changes. */
  'leads.edit': ['owner', 'operator'],
  /** Upload, review and run imports. */
  'leads.import': ['owner', 'operator'],
  /** Download leads as CSV. */
  'leads.export': ['owner', 'operator'],
  /** Put addresses on the do-not-contact list. Any operator can stop contact. */
  'leads.suppress': ['owner', 'operator'],
  /** Withdraw a mistaken manual do-not-contact entry. */
  'leads.unsuppress': ['owner'],
  /** See connected mailboxes, their domains, status and last sync (S03). */
  'mailboxes.view': ['owner', 'operator'],
  /** Connect, reconnect, disconnect and remove mailboxes, and manage who may read each one. */
  'mailboxes.manage': ['owner'],
  /**
   * Read conversations in the unified inbox and on lead profiles. Each mailbox
   * also needs its own message access grant (mailbox_access), given by the
   * person who connected it.
   */
  'inbox.read': ['owner', 'operator'],
  /**
   * S04: see domain health, blocklist results, mailbox readiness, sending
   * holds and delivery reports. Message content is never part of it.
   */
  'deliverability.view': ['owner', 'operator'],
  /** Run domain health checks and read blocklist results now. */
  'deliverability.check': ['owner', 'operator'],
  /**
   * Connect blocklist monitoring, set DKIM selectors and release holds on a
   * sending mailbox or domain. A provider restriction is an owner's decision.
   */
  'deliverability.manage': ['owner'],
  /** Put a company on hold and release recipient and company holds, with a reason. */
  'holds.manage': ['owner', 'operator'],
  /** S05: see campaigns, their drafts, checks and forecasts. */
  'campaigns.view': ['owner', 'operator', 'reviewer'],
  /** Create, edit and archive campaigns, edit drafts and change the approval mode. Never sends in S05. */
  'campaigns.edit': ['owner', 'operator'],
  /** Approve or reject exact drafts or a frozen plan, and acknowledge quality warnings. */
  'campaigns.approve': ['owner', 'operator', 'reviewer'],
  /** Record or withdraw a person's permission evidence (basis and reference). */
  'permissions.record': ['owner', 'operator'],
  /** S06: see sending state, upcoming messages, holds and outcomes. Never message content of the inbox. */
  'sending.view': ['owner', 'operator', 'reviewer'],
  /** Launch, pause, resume and cancel a campaign's sending. Reviewers approve but never launch. */
  'campaigns.launch': ['owner', 'operator'],
  /** Use the emergency stop. Any operator can stop work immediately. */
  'sending.stop': ['owner', 'operator'],
  /** Resume after a stop or safety pause, once the cause is resolved. */
  'sending.resume': ['owner', 'operator'],
  /** Set the workspace's daily sending limit (never above the platform ceiling). */
  'sending.limits': ['owner'],
  /** Send a manually written reply from a mailbox the person may read. */
  'inbox.reply': ['owner', 'operator'],
  /** Send a manual inbox placement test to an authorized test address and record what was observed. */
  'placement.test': ['owner', 'operator'],
  /** Write, schedule and send one manual email (Compose) from a mailbox the person may use. */
  'compose.send': ['owner', 'operator'],
  /** See in-app notifications (replies, disconnected mailboxes, uncertain sends, safety pauses). */
  'notifications.view': ['owner', 'operator'],
  /** S07: campaign results and outcome counts. Contact lists inside results also need leads.view. */
  'results.view': ['owner', 'operator', 'reviewer', 'viewer'],
  /** Ask the AI writer for a draft (spends from the chosen payer). Reviewers never spend. */
  'ai.generate': ['owner', 'operator'],
  /** Save or remove the workspace's own provider key and choose whether replies may get AI suggestions. */
  'ai.manage': ['owner'],
  /** Add, read and remove writing samples supplied by the team. */
  'samples.manage': ['owner', 'operator'],
  /** Read a company's public page the user named and approve or reject the sentences found. */
  'research.run': ['owner', 'operator'],
  /** Set or correct reply labels and record outcomes such as a referral, interview or offer. */
  'outcomes.record': ['owner', 'operator'],
  /** S08: see the workspace's drafting-unit balances, reservations and usage history. */
  'credits.view': ['owner', 'operator'],
  /** S08: spend hosted-trial or purchased drafting units on AI drafts (with ai.generate). Reviewers never spend. */
  'credits.spend': ['owner', 'operator'],
  /** S08: claim the free trial, buy drafting units, see receipts and resolve held AI requests. */
  'billing.manage': ['owner'],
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
  owner: 'Manages the team, ownership and mailbox connections, and can do everything an operator can.',
  operator:
    'Runs the workspace day to day: leads, imports and exports, campaigns, approvals and launches, the emergency stop, the inbox and replies of mailboxes they were given access to, and the activity history.',
  reviewer:
    'Reviews and approves campaign drafts and can see leads and sending status. Cannot edit campaigns, import, export, launch, spend or manage the team.',
  viewer: 'Can see the workspace and its campaign results only.',
};
