import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { useDocumentTitle } from '../components/common.tsx';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { LeadsPage } from './LeadsPage.tsx';

/** The leads screen for roles that may see leads; others get an explanation, never an empty table. */
export function LeadsRoute() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Leads · ${workspace.name}`);
  if (!workspace.permissions.includes('leads.view')) {
    return (
      <section className="empty-state" aria-labelledby="no-leads-access">
        <h1 id="no-leads-access">Your role does not include leads.</h1>
        <p>Owners, operators and reviewers can see leads. Ask an owner if you need access.</p>
      </section>
    );
  }
  return <LeadsPage />;
}

/**
 * Lead screens other than the table (imports, uploading): an explanation for
 * roles without the permission instead of a raw refusal from the server.
 */
export function LeadsGate({
  permission,
  children,
}: {
  permission: 'leads.view' | 'leads.import';
  children: ReactNode;
}) {
  const { workspace } = useWorkspaceOutlet();
  if (workspace.permissions.includes(permission)) return children;
  if (permission === 'leads.import' && workspace.permissions.includes('leads.view')) {
    return (
      <section className="empty-state" aria-labelledby="no-import-access">
        <h1 id="no-import-access">Only owners and operators import files.</h1>
        <p>You can see the leads and earlier imports.</p>
        <Link className="btn btn--secondary" to={`/w/${workspace.id}/imports`}>
          Back to imports
        </Link>
      </section>
    );
  }
  return (
    <section className="empty-state" aria-labelledby="no-leads-access">
      <h1 id="no-leads-access">Your role does not include leads.</h1>
      <p>Owners, operators and reviewers can see leads. Ask an owner if you need access.</p>
    </section>
  );
}
