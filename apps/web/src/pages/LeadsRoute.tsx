import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { useDocumentTitle } from '../components/common.tsx';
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
