import { Link } from 'react-router';

/** Preparing a campaign before any mailbox is connected: what works, and what still needs one. */
export function PlanningNotice({ workspaceId }: { workspaceId: string }) {
  return (
    <p className="notice">
      <strong>Planning mode.</strong> No mailbox is connected. You can prepare and approve this campaign, and it is
      saved for later. To launch it, connect a mailbox under <Link to={`/w/${workspaceId}/mailboxes`}>Mailboxes</Link>,
      choose it under Senders, then review the drafts and approve them again. Nothing launches by itself.
    </p>
  );
}
