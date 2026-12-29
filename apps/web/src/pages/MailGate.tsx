import type { ReactNode } from 'react';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { useDocumentTitle } from '../components/common.tsx';
import { EmptyArt } from '../components/protection.tsx';

/** Mailbox and inbox screens: an explanation for roles without the permission, never a raw refusal. */
export function MailGate({
  permission,
  title,
  children,
}: {
  permission: 'mailboxes.view' | 'inbox.read' | 'deliverability.view';
  /** The tab title, when the page is not named after the permission's area. */
  title?: string;
  children: ReactNode;
}) {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(
    `${title ?? (permission === 'inbox.read' ? 'Inbox' : permission === 'deliverability.view' ? 'Deliverability' : 'Mailboxes')} · ${workspace.name}`,
  );
  if (workspace.permissions.includes(permission)) return children;
  return (
    <section className="empty-state empty-state--art" aria-labelledby="no-mail-access">
      <EmptyArt kind="mailbox" />
      <h1 id="no-mail-access">Your role does not include mailboxes.</h1>
      <p>
        Owners and operators work with connected mailboxes and their conversations. Ask an owner if you need access.
      </p>
    </section>
  );
}
