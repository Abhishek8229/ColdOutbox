import type { ReactNode } from 'react';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { useDocumentTitle } from '../components/common.tsx';

/** Mailbox and inbox screens: an explanation for roles without the permission, never a raw refusal. */
export function MailGate({
  permission,
  children,
}: {
  permission: 'mailboxes.view' | 'inbox.read' | 'deliverability.view';
  children: ReactNode;
}) {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(
    `${permission === 'inbox.read' ? 'Inbox' : permission === 'deliverability.view' ? 'Deliverability' : 'Mailboxes'} · ${workspace.name}`,
  );
  if (workspace.permissions.includes(permission)) return children;
  return (
    <section className="empty-state" aria-labelledby="no-mail-access">
      <h1 id="no-mail-access">Your role does not include mailboxes.</h1>
      <p>
        Owners and operators work with connected mailboxes and their conversations. Ask an owner if you need access.
      </p>
    </section>
  );
}
