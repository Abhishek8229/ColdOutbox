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
  'leads.deleted',
  'leads.restored',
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
  'campaign.deleted',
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
  'sending.stopped',
  'sending.resumed',
  'sending.limit_changed',
  'sending.global_limit_changed',
  'sending.reporting_zone_changed',
  'campaign.launched',
  'campaign.approvals_applied',
  'campaign.paused',
  'campaign.resumed',
  'campaign.cancelled',
  'campaign.safety_paused',
  'campaign.outreach_resumed',
  'send.uncertain',
  'send.refused',
  'send.resolved',
  'reply.requested',
  'compose.requested',
  'compose.scheduled',
  'compose.updated',
  'compose.cancelled',
  'conversation.interested',
  'placement.address_added',
  'placement.address_removed',
  'placement.requested',
  'placement.observed',
  'warmup.ramp_changed',
  'warmup.recipient_changed',
  'warmup.schedule_changed',
  'lead.opted_out',
  'sample.added',
  'sample.removed',
  'ai.key_saved',
  'ai.key_removed',
  'ai.settings_changed',
  'draft.generation_requested',
  'draft.generated',
  'draft.generation_failed',
  'research.requested',
  'research.completed',
  'research.fact_decided',
  'reply.labelled',
  'outcome.recorded',
  'outcome.withdrawn',
  'trial.claimed',
  'order.created',
  'order.paid',
  'order.closed',
  'order.refunded',
  'order.disputed',
  'ai.task_resolved',
  'workspace.quarantined',
  'workspace.quarantine_released',
  'installation.restored',
  'postmaster.connected',
  'postmaster.disconnected',
  'postmaster.access_lost',
  'website.attribution_changed',
  'website.mailbox_link_changed',
  'stage.changed',
  'lead.list_added',
  'lead.list_removed',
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
  'workspace.quarantined': 'Workspace paused for a server review',
  'workspace.quarantine_released': 'Server review finished',
  'installation.restored': 'Restored from a backup',
  'postmaster.connected': 'Postmaster Tools connected',
  'postmaster.disconnected': 'Postmaster Tools disconnected',
  'postmaster.access_lost': 'Postmaster Tools needs reconnecting',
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
  'leads.deleted': 'Leads moved to the Recycle Bin',
  'leads.restored': 'Leads restored from the Recycle Bin',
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
  'campaign.deleted': 'Campaign deleted',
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
  'sending.stopped': 'Emergency stop',
  'sending.resumed': 'Sending resumed',
  'sending.limit_changed': 'Workspace daily limit changed',
  'sending.global_limit_changed': 'Global sending limit changed',
  'sending.reporting_zone_changed': 'Reporting time zone changed',
  'campaign.launched': 'Campaign launched',
  'campaign.approvals_applied': 'Approvals applied to a running campaign',
  'campaign.paused': 'Campaign sending paused',
  'campaign.resumed': 'Campaign sending resumed',
  'campaign.cancelled': 'Campaign sending cancelled',
  'campaign.safety_paused': 'Campaign paused by a safety rule',
  'campaign.outreach_resumed': 'Outreach resumed for a restored lead',
  'send.uncertain': 'Uncertain send held',
  'send.refused': 'Provider refused a message',
  'send.resolved': 'Uncertain send resolved',
  'reply.requested': 'Manual reply confirmed',
  'compose.requested': 'Manual email confirmed',
  'compose.scheduled': 'Manual email scheduled',
  'compose.updated': 'Scheduled manual email changed',
  'compose.cancelled': 'Scheduled manual email cancelled',
  'conversation.interested': 'Conversation marked interested',
  'placement.address_added': 'Test address authorized',
  'placement.address_removed': 'Test address removed',
  'placement.requested': 'Placement test confirmed',
  'placement.observed': 'Placement test result recorded',
  'warmup.ramp_changed': 'Warm-up ramp changed',
  'warmup.recipient_changed': 'Test recipient changed',
  'warmup.schedule_changed': 'Warm-up testing changed',
  'lead.opted_out': 'Recipient opted out',
  'sample.added': 'Writing sample added',
  'sample.removed': 'Writing sample removed',
  'ai.key_saved': 'AI provider key saved',
  'ai.key_removed': 'AI provider key removed',
  'ai.settings_changed': 'AI settings changed',
  'draft.generation_requested': 'AI draft requested',
  'draft.generated': 'AI draft written',
  'draft.generation_failed': 'AI draft not written',
  'research.requested': 'Company page read requested',
  'research.completed': 'Company page read',
  'research.fact_decided': 'Research fact reviewed',
  'reply.labelled': 'Reply labelled',
  'outcome.recorded': 'Outcome recorded',
  'outcome.withdrawn': 'Outcome withdrawn',
  'trial.claimed': 'Free trial drafts received',
  'order.created': 'Checkout started',
  'order.paid': 'Payment confirmed, units added',
  'order.closed': 'Checkout closed without payment',
  'order.refunded': 'Refund recorded',
  'order.disputed': 'Payment dispute recorded',
  'ai.task_resolved': 'Uncertain AI request closed',
  'website.attribution_changed': 'Website attribution changed',
  'website.mailbox_link_changed': 'Mailbox website link changed',
  'stage.changed': 'Stage changed',
  'lead.list_added': 'Added to a list',
  'lead.list_removed': 'Removed from a list',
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
  outreachResumed: (steps: number) =>
    `${counted(steps, 'cancelled step')} of a lead restored from the Recycle Bin resumed, each chosen by hand. Nothing sent before is sent again.`,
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
  refusalReceived: () =>
    'They asked to stop in a reply. The address is on the do-not-contact list for good and queued messages to it are stopped.',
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
  campaignDeleted: (cancelled: number) =>
    `Deleted. ${counted(cancelled, 'pending message')} cancelled; leads, lists, sent history and do-not-contact entries are kept.`,
  campaignRestored: () =>
    'Restored from the archive as a draft. Earlier approvals still need to match the current drafts.',
  draftEdited: (step: string) => `${step} edited by hand for one person. The edited version needs its own approval.`,
  draftsFilled: (versions: number, people: number) =>
    `${counted(versions, 'draft version')} for ${counted(people, 'person', 'people')} filled from the campaign structure, without AI. Each needs approval.`,
  draftsImported: (versions: number, people: number, batch: string) =>
    `${counted(versions, 'draft version')} for ${counted(people, 'person', 'people')} imported from an external AI answer (${batch}). Each needs approval.`,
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
  sendingStopped: (inFlight: number) =>
    `Emergency stop: no new message leaves this workspace. ${counted(inFlight, 'message')} already handed to a provider may still arrive.`,
  sendingResumed: (scheduled: number, unresolved: number) =>
    `Sending resumed after a stop. ${counted(scheduled, 'scheduled message')} will be checked again before each one goes out; ${counted(unresolved, 'uncertain message')} stay held.`,
  limitChanged: (limit: number) => `Workspace daily limit set to ${count(limit)} messages.`,
  globalLimitChanged: (scope: 'workspace' | 'domain' | 'mailbox', from: number | null, to: number | null) => {
    const what = scope === 'workspace' ? 'Workspace' : scope === 'domain' ? 'Sending domain' : 'Mailbox';
    const value = (v: number | null) =>
      v === null ? 'no custom limit (platform maximum)' : v === 0 ? '0 (paused)' : count(v);
    return `${what} global limit changed from ${value(from)} to ${value(to)} messages in any 24 hours.`;
  },
  reportingZoneChanged: (zone: string) => `Sending Activity now reports calendar days in ${zone.slice(0, 64)}.`,
  campaignLaunched: (people: number, messages: number) =>
    `Launched for ${counted(people, 'eligible, approved person', 'eligible, approved people')} (${counted(messages, 'planned message')}). Every message is checked again just before it goes out.`,
  approvalsApplied: (added: number, refreshed: number) =>
    `Approvals applied to the running campaign: ${counted(added, 'person', 'people')} added, ${counted(refreshed, 'held message')} returned to the schedule.`,
  campaignPaused: () => 'Sending paused by a person. Nothing more goes out until it is resumed.',
  campaignResumed: () => 'Sending resumed by a person. Every message is checked again before it goes out.',
  campaignCancelled: (cancelled: number) =>
    `Campaign sending cancelled. ${counted(cancelled, 'planned message')} will never be sent.`,
  safetyPaused: (failures: number, sample: number) =>
    `Paused automatically: ${counted(failures, 'permanent address failure')} among the last ${counted(sample, 'person', 'people')} contacted. A person must review it before resuming.`,
  sendUncertain: () =>
    'A message may or may not have reached the provider. It is held and never sent again automatically.',
  sendRefused: (reason: string) => `The provider refused a message (${reason}). Nothing was sent.`,
  sendResolved: (sent: boolean) =>
    sent
      ? 'An uncertain message was confirmed as sent by a person who checked the mailbox.'
      : 'An uncertain message was recorded as not sent by a person who checked the mailbox. It is never resent.',
  replyRequested: () => 'A manually written reply was confirmed and handed to the worker to send.',
  composeRequested: () => 'A manually written email was confirmed and handed to the worker to send now.',
  composeScheduled: (when: string) => `A manually written email was confirmed and scheduled for ${when}.`,
  composeUpdated: (when: string) => `A scheduled manual email was changed and confirmed again, for ${when}.`,
  composeCancelled: () => 'A scheduled manual email was cancelled before it was handed to the provider.',
  interested: (messages: number) =>
    `Marked as interested. One conversation (${counted(messages, 'message')}) opened for a person to forward in the provider's own interface. Nothing was forwarded automatically.`,
  placementAddressAdded: () => 'An authorized test address was added for manual inbox placement tests.',
  placementAddressRemoved: () => 'An authorized test address was removed.',
  placementRequested: () => 'A manual inbox placement test was confirmed and handed to the worker to send.',
  placementObserved: (folder: string) => `Placement test result recorded by a person: ${folder}.`,
  warmupRamp: (change: 'saved' | 'paused' | 'resumed' | 'stopped', mailboxes: number) =>
    `A warm-up ramp was ${change} for ${counted(mailboxes, 'mailbox', 'mailboxes')}.`,
  warmupRecipient: (change: 'added' | 'updated' | 'enabled' | 'disabled') =>
    `A consenting test recipient was ${change}.`,
  warmupSchedule: (change: 'saved' | 'activated' | 'paused' | 'stopped') =>
    change === 'activated'
      ? 'Scheduled delivery tests were confirmed and activated.'
      : `Scheduled delivery tests were ${change}. Nothing queued is sent.`,
  optedOut: () => 'The recipient asked to stop through the opt-out link. The address is on the do-not-contact list.',
  sampleAdded: () => 'A writing sample supplied by a member was added.',
  sampleRemoved: () => 'A writing sample was removed. Its text was deleted.',
  aiKeySaved: (provider: string) => `The workspace's own ${provider} key was saved, sealed on the server.`,
  aiKeyRemoved: (provider: string) => `The workspace's own ${provider} key was removed.`,
  aiSettingsChanged: (suggestions: boolean) =>
    suggestions
      ? 'AI label suggestions for replies were turned on by an owner. A person still confirms every label.'
      : 'AI label suggestions for replies were turned off. Labels are set by hand.',
  draftGenerationRequested: (step: string, payer: string) =>
    `An AI draft of the ${step} was requested (${payer}). It needs a person's approval like any edit.`,
  draftGenerated: (step: string) =>
    `An AI draft of the ${step} was written from the selected facts. Earlier approvals of this draft no longer count.`,
  draftGenerationFailed: (step: string) => `An AI draft of the ${step} was not written. Nothing was saved.`,
  researchRequested: () => 'A public company page named by a member was queued to be read.',
  researchCompleted: (facts: number) =>
    `A company page was read: ${counted(facts, 'sentence')} found, each waiting for a person's review.`,
  researchFactDecided: (approved: boolean) =>
    approved ? 'A research fact was approved for drafts.' : 'A research fact was rejected and will not be used.',
  replyLabelled: (label: string) =>
    `A reply was labelled "${label}" by a person. Labels never send replies or restart sequences.`,
  outcomeRecorded: (outcome: string) => `Outcome recorded by a person: ${outcome}.`,
  outcomeWithdrawn: () => 'A recorded outcome was withdrawn.',
  trialClaimed: (units: number) =>
    `The free trial was claimed by an owner: ${counted(units, 'hosted AI draft')} added. One trial per Google account and network.`,
  orderCreated: (units: number) =>
    `Checkout started for ${counted(units, 'drafting unit')}. No units are added until the provider confirms payment.`,
  orderPaid: (units: number) =>
    `The payment provider confirmed the payment: ${counted(units, 'drafting unit')} added once.`,
  orderClosed: (status: string) => `Checkout ended without payment (${status}). No units were added.`,
  orderRefunded: (units: number, unrecovered: number) =>
    `A refund was confirmed by the provider: ${counted(units, 'unit')} taken back${unrecovered > 0 ? `, ${counted(unrecovered, 'unit')} already used` : ''}.`,
  orderDisputed: (state: string) => `A payment dispute changed state: ${state}. Disputed units are held until it ends.`,
  workspaceQuarantined: () =>
    'The people who run this server paused the workspace for a review. Sending stopped; imports, exports, mailbox connections, invitations, AI requests and purchases wait until the review ends.',
  workspaceQuarantineReleased: () =>
    'The server review ended. Sending stays stopped until an owner or operator resumes it.',
  installationRestored: () =>
    'The server was restored from a backup. Sending stopped and messages whose outcome may have changed since the backup are marked uncertain.',
  postmasterConnected: (reconnected: boolean) =>
    reconnected
      ? 'An owner connected Google Postmaster Tools again, with read-only access to Gmail statistics. The authorization is stored encrypted.'
      : 'An owner connected Google Postmaster Tools, with read-only access to Gmail statistics. The authorization is stored encrypted.',
  postmasterDisconnected: (revoked: boolean) =>
    `Postmaster Tools disconnected. The stored authorization and cached statistics were removed${revoked ? ' and Google was asked to revoke the access' : ''}.`,
  postmasterAccessLost: (reason: string) => `Postmaster Tools stopped reading statistics: ${reason}`,
  aiTaskResolved: () =>
    'An owner closed an uncertain AI request. Its unit was returned and the request was never sent again.',
};

function count(n: number): string {
  return n.toLocaleString('en');
}

/** A count with its noun in the right number: 1 lead, 2 leads, 1 address, 3 addresses. */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}
