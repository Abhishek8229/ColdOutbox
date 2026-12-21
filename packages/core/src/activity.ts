import { ROLE_LABELS, type Role } from './roles.ts';

/**
 * Activity history vocabulary (1.57). Each important change writes one entry in
 * the same transaction as the change: actor, action, time, reason, affected
 * record and correlation ID. Entries hold names and roles only. Never email
 * addresses, invitation links or tokens, credentials or message content.
 */

export const ACTIVITY_ACTIONS = [
  'workspace.created',
  'workspace.renamed',
  'invitation.created',
  'invitation.revoked',
  'invitation.accepted',
  'invitation.declined',
  'member.role_changed',
  'member.removed',
  'member.left',
  'ownership.transferred',
  'import.uploaded',
  'import.confirmed',
  'import.completed',
  'import.failed',
  'import.cancelled',
  'import.retried',
  'lead.created',
  'lead.updated',
  'lead.do_not_contact_withdrawn',
  'leads.bulk_changed',
  'leads.exported',
  'leads.do_not_contact',
  'leads.domain_checks_requested',
  'tag.renamed',
  'tag.deleted',
  'source.renamed',
  'list.created',
  'list.renamed',
  'list.deleted',
  'stage.created',
  'stage.renamed',
  'stage.deleted',
  'stage.reordered',
  'view.saved',
  'view.deleted',
  'mailbox.connected',
  'mailbox.reconnected',
  'mailbox.disconnected',
  'mailbox.removed',
  'mailbox.authorization_lost',
  'mailbox.history_rebuilt',
  'mailbox.access_granted',
  'mailbox.access_removed',
  'conversation.match_linked',
  'conversation.match_dismissed',
  'delivery.failure_recorded',
  'lead.auto_reply_recorded',
  'lead.opt_out_confirmed',
  'hold.created',
  'hold.released',
  'domain.selectors_changed',
  'integration.connected',
  'integration.removed',
  'blocklist.listing_found',
  'campaign.created',
  'campaign.saved',
  'campaign.audience_changed',
  'campaign.mode_changed',
  'campaign.archived',
  'campaign.restored',
  'draft.edited',
  'draft.reverted',
  'approval.approved',
  'approval.rejected',
  'approval.batch_approved',
  'approval.plan_approved',
  'warning.acknowledged',
  'permission.recorded',
  'permission.withdrawn',
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export const ACTIVITY_SUBJECTS = [
  'workspace',
  'invitation',
  'member',
  'import',
  'lead',
  'leads',
  'tag',
  'source',
  'list',
  'stage',
  'view',
  'mailbox',
  'conversation',
  'hold',
  'company',
  'domain',
  'integration',
  'campaign',
] as const;
export type ActivitySubject = (typeof ACTIVITY_SUBJECTS)[number];

export const ACTIVITY_LABELS: Record<ActivityAction, string> = {
  'workspace.created': 'Workspace created',
  'workspace.renamed': 'Workspace renamed',
  'invitation.created': 'Invitation created',
  'invitation.revoked': 'Invitation withdrawn',
  'invitation.accepted': 'Invitation accepted',
  'invitation.declined': 'Invitation declined',
  'member.role_changed': 'Role changed',
  'member.removed': 'Member removed',
  'member.left': 'Member left',
  'ownership.transferred': 'Ownership transferred',
  'import.uploaded': 'File uploaded for import',
  'import.confirmed': 'Import started',
  'import.completed': 'Import finished',
  'import.failed': 'Import failed',
  'import.cancelled': 'Import cancelled',
  'import.retried': 'Import retried',
  'lead.created': 'Lead added',
  'lead.updated': 'Lead edited',
  'lead.do_not_contact_withdrawn': 'Do-not-contact withdrawn',
  'leads.bulk_changed': 'Leads changed in bulk',
  'leads.exported': 'Leads exported',
  'leads.do_not_contact': 'Leads marked do not contact',
  'leads.domain_checks_requested': 'Domain checks requested',
  'tag.renamed': 'Tag renamed',
  'tag.deleted': 'Tag deleted',
  'source.renamed': 'Source renamed',
  'list.created': 'List created',
  'list.renamed': 'List renamed',
  'list.deleted': 'List deleted',
  'stage.created': 'Stage added',
  'stage.renamed': 'Stage renamed',
  'stage.deleted': 'Stage removed',
  'stage.reordered': 'Stages reordered',
  'view.saved': 'View saved',
  'view.deleted': 'View deleted',
  'mailbox.connected': 'Mailbox connected',
  'mailbox.reconnected': 'Mailbox reconnected',
  'mailbox.disconnected': 'Mailbox disconnected',
  'mailbox.removed': 'Mailbox removed',
  'mailbox.authorization_lost': 'Mailbox access lost',
  'mailbox.history_rebuilt': 'Mailbox history checked again',
  'mailbox.access_granted': 'Message access given',
  'mailbox.access_removed': 'Message access removed',
  'conversation.match_linked': 'Possible match linked',
  'conversation.match_dismissed': 'Possible match dismissed',
  'delivery.failure_recorded': 'Delivery report recorded',
  'lead.auto_reply_recorded': 'Automatic reply recorded',
  'lead.opt_out_confirmed': 'Opt-out confirmed',
  'hold.created': 'Hold added',
  'hold.released': 'Hold released',
  'domain.selectors_changed': 'DKIM selectors changed',
  'integration.connected': 'Blocklist monitoring connected',
  'integration.removed': 'Blocklist monitoring removed',
  'blocklist.listing_found': 'Blocklist listing found',
  'campaign.created': 'Campaign created',
  'campaign.saved': 'Campaign changed',
  'campaign.audience_changed': 'Campaign audience changed',
  'campaign.mode_changed': 'Approval mode changed',
  'campaign.archived': 'Campaign archived',
  'campaign.restored': 'Campaign restored',
  'draft.edited': 'Draft edited',
  'draft.reverted': 'Draft returned to the template',
  'approval.approved': 'Draft approved',
  'approval.rejected': 'Draft rejected',
  'approval.batch_approved': 'Drafts approved in a batch',
  'approval.plan_approved': 'Campaign plan approved',
  'warning.acknowledged': 'Quality warning acknowledged',
  'permission.recorded': 'Permission evidence recorded',
  'permission.withdrawn': 'Permission evidence withdrawn',
};

/** Fixed reasons, so no free text from a person or a provider ever reaches the history. */
export const activityReason = {
  workspaceCreatedAtSignIn: () => 'Private workspace created at first sign-in.',
  workspaceCreatedOnRequest: () => 'Private workspace created by its owner.',
  renamed: (from: string, to: string) => `Renamed from "${from}" to "${to}" by an owner.`,
  invited: (role: Role) => `Invited by private link as ${ROLE_LABELS[role]}.`,
  replacedByNewInvitation: () => 'Replaced by a new invitation for the same person.',
  withdrawnByOwner: () => 'Withdrawn by an owner before it was used.',
  accepted: (role: Role) => `Joined as ${ROLE_LABELS[role]} by accepting an invitation.`,
  declined: () => 'The invited person declined.',
  roleChanged: (from: Role, to: Role) => `Changed from ${ROLE_LABELS[from]} to ${ROLE_LABELS[to]} by an owner.`,
  removed: (role: Role) => `Removed by an owner. Previous role: ${ROLE_LABELS[role]}.`,
  left: (role: Role) => `Left the workspace. Previous role: ${ROLE_LABELS[role]}.`,
  transferred: (newRoleForPrevious: Role) =>
    `Ownership handed over. The previous owner is now ${ROLE_LABELS[newRoleForPrevious]}.`,
  importUploaded: (rows: number) => `${counted(rows, 'row')} staged for review. Nothing was imported yet.`,
  importConfirmed: (rows: number) => `A person reviewed the preview of ${counted(rows, 'row')} and started the import.`,
  importCompleted: (c: { created: number; updated: number; unchanged: number; notImported: number }) =>
    `${count(c.created)} new, ${count(c.updated)} updated, ${count(c.unchanged)} already present, ${counted(c.notImported, 'row')} not imported.`,
  importFailed: () => 'The import stopped with an error. No leads were changed.',
  importCancelled: () => 'Cancelled before importing. The staged rows were removed.',
  importRetried: () => 'Started again. Nothing from the earlier attempt had been kept.',
  leadCreated: () => 'Added by hand.',
  leadUpdated: (fields: readonly string[]) => `Changed: ${fields.join(', ')}.`,
  bulkChanged: (selected: number, changed: number, what: string) =>
    `${what} for ${count(changed)} of ${counted(selected, 'selected lead')}, after a preview of the same leads.`,
  exported: (n: number) => `${counted(n, 'lead')} exported to CSV with spreadsheet-safe values.`,
  doNotContact: (n: number) => `${counted(n, 'address', 'addresses')} added to the do-not-contact list.`,
  doNotContactWithdrawn: () => 'A manual do-not-contact entry was withdrawn by an owner, with a reason.',
  domainChecksRequested: (n: number) => `Domain checks queued for ${counted(n, 'domain')}.`,
  nameChanged: (from: string, to: string) => `Renamed from "${from}" to "${to}".`,
  created: (name: string) => `"${name}" created.`,
  deleted: (name: string, n: number) => `"${name}" removed from ${counted(n, 'lead')} and deleted.`,
  stageDeleted: (name: string, n: number, into: string) =>
    `"${name}" removed. ${counted(n, 'lead')} moved to "${into}".`,
  reordered: () => 'The order of stages changed.',
  stageKindChanged: (name: string, kind: string) => `"${name}" now counts as "${kind}".`,
  viewSaved: (name: string) => `Saved the view "${name}".`,
  listAdded: (name: string) => `Added to the list "${name}".`,
  listRemoved: (name: string) => `Removed from the list "${name}".`,
  mailboxConnected: (provider: string) =>
    `Connected with read-only access through ${provider}. Only conversations with leads are kept.`,
  mailboxReconnected: () => 'Authorization renewed by an owner. Sync continues from where it stopped.',
  mailboxDisconnected: (revoked: boolean) =>
    revoked
      ? 'Disconnected by an owner. Access was revoked at the provider and the stored authorization deleted.'
      : 'Disconnected by an owner. The stored authorization was deleted; the provider offers no revocation for it, so remove ColdOutbox in the account settings too.',
  mailboxRemoved: (conversations: number) =>
    `Removed by an owner with ${counted(conversations, 'stored conversation')}. Its authorization was deleted.`,
  mailboxAuthorizationLost: (reason: string) =>
    `The provider refused the authorization (${reason}). All sync work stopped.`,
  mailboxHistoryRebuilt: () =>
    'The provider no longer had the change history needed, so recent mail is checked again from the start.',
  accessGranted: (name: string) => `${name} may now read this mailbox's work conversations.`,
  accessRemoved: (name: string) => `${name} can no longer read this mailbox's conversations.`,
  matchLinked: () => 'A person confirmed a possible match. The message joined the lead’s conversations.',
  matchDismissed: () => 'A person said a possible match was not related. Its details were deleted.',
  deliveryFailure: (category: string, reason: string, effect: string) => `${category}: ${reason}. ${effect}`,
  autoReply: (outOfOffice: boolean, returnOn: string | null) =>
    outOfOffice
      ? `An automatic absence reply arrived${returnOn ? `, back on ${returnOn}` : ' with no clear return date'}. Reminders are held; it is not counted as a human reply.`
      : 'An automatic reply arrived. It is not counted as a human reply.',
  optOutConfirmed: () =>
    'A person confirmed the recipient asked to stop contact. The address is on the do-not-contact list for good.',
  holdCreated: (scope: string, reason: string) => `${scope} put on hold: ${reason}.`,
  holdCreatedAutomatically: (scope: string, reason: string) =>
    `${scope} put on hold automatically: ${reason}. A person must release it.`,
  holdReleased: (scope: string, reason: string) => `${scope} hold released (${reason}), with a reason.`,
  selectorsChanged: (n: number) => `DKIM selectors to check set to ${counted(n, 'selector')}.`,
  integrationConnected: () =>
    'An owner connected this workspace’s own HetrixTools account to read blacklist monitor results. The key is stored encrypted.',
  integrationRemoved: () => 'An owner removed the HetrixTools key. Earlier results stay, marked with their date.',
  listingFound: (n: number) => `HetrixTools reported the domain on ${counted(n, 'blocklist')}. The domain is on hold.`,
  campaignCreated: () => 'Campaign draft created. Nothing is scheduled or sent.',
  campaignSaved: (revision: number, sections: readonly string[]) =>
    `Saved as revision ${String(revision)}${sections.length > 0 ? `. Changed: ${sections.join(', ')}` : ''}. Affected approvals no longer count.`,
  audienceChanged: (added: number, removed: number, total: number) =>
    `${counted(added, 'person', 'people')} added and ${count(removed)} removed; ${counted(total, 'person', 'people')} in the audience. New people need their own approval.`,
  modeChanged: (from: string, to: string) =>
    `Approval mode changed from ${from} to ${to}. Earlier approvals stay in the history but no longer count.`,
  campaignArchived: () => 'Archived. Its drafts, revisions and approval history are kept.',
  campaignRestored: () =>
    'Restored from the archive as a draft. Earlier approvals still need to match the current drafts.',
  draftEdited: (step: string) => `${step} edited by hand for one person. The edited version needs its own approval.`,
  draftReverted: (step: string) => `${step} returned to the campaign template for one person.`,
  approved: (step: string, mode: string) => `${step} approved for one person (${mode}).`,
  rejected: (step: string) => `${step} rejected for one person, with a reason.`,
  batchApproved: (n: number, excluded: number) =>
    `${counted(n, 'exact draft version')} approved together. ${counted(excluded, 'draft')} awaiting approval were left out.`,
  planApproved: (revision: number, people: number) =>
    `The frozen plan of revision ${String(revision)} for ${counted(people, 'person', 'people')} approved. Any change returns it for approval.`,
  warningAcknowledged: (label: string, step: string) =>
    `"${label}" reviewed for this version of the ${step}. Safety rules are unchanged.`,
  permissionRecorded: (n: number, basis: string) =>
    `Permission evidence recorded for ${counted(n, 'address', 'addresses')}: ${basis}.`,
  permissionWithdrawn: () => 'Permission evidence withdrawn, with a reason.',
};

function count(n: number): string {
  return n.toLocaleString('en');
}

/** A count with its noun in the right number: 1 lead, 2 leads, 1 address, 3 addresses. */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}
