import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { ImportListItem } from '@coldoutbox/contracts';
import { listImports } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { Badge, n, type Tone } from '../components/leads.tsx';

export const importsKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'imports'] as const;

export const IMPORT_STATUS: Record<ImportListItem['status'], { label: string; tone: Tone }> = {
  uploaded: { label: 'Waiting for review', tone: 'warn' },
  queued: { label: 'Queued', tone: 'info' },
  running: { label: 'Importing', tone: 'info' },
  completed: { label: 'Imported', tone: 'ok' },
  failed: { label: 'Failed', tone: 'down' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
};

/** Import history (1.35): every file, who brought it in, when, and what it did. */
export function ImportsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Imports · ${workspace.name}`);
  const canImport = workspace.permissions.includes('leads.import');
  const imports = useQuery({
    queryKey: importsKey(workspace.id),
    queryFn: () => listImports(workspace.id),
    refetchInterval: (q) =>
      q.state.data?.imports.some((i) => i.status === 'queued' || i.status === 'running') ? 2_000 : 30_000,
  });

  return (
    <div className="stack stack--tight">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Imports</h1>
          <p className="tool-head__lead">Every file brought into this workspace. Importing never schedules email.</p>
        </div>
        {canImport ? (
          <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
            Import a file
          </Link>
        ) : null}
      </header>

      {imports.isPending ? (
        <SkeletonRows rows={4} label="Loading imports" />
      ) : imports.isError ? (
        <ErrorNotice error={imports.error} onRetry={() => void imports.refetch()} />
      ) : imports.data.imports.length === 0 ? (
        <section className="empty-state" aria-labelledby="no-imports">
          <h2 id="no-imports">No imports yet.</h2>
          <p>
            Upload a CSV or .xlsx export from a supplier or another tool. You will match the columns and see exactly
            what would change before anything is saved.
          </p>
          {canImport ? (
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              Import a file
            </Link>
          ) : null}
        </section>
      ) : (
        <div className="table-scroll" role="region" aria-label="Imports" tabIndex={0}>
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">File</th>
                <th scope="col">Source</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  Rows
                </th>
                <th scope="col" className="num">
                  New
                </th>
                <th scope="col" className="num">
                  Updated
                </th>
                <th scope="col" className="num">
                  Not imported
                </th>
                <th scope="col">By</th>
                <th scope="col">Uploaded</th>
              </tr>
            </thead>
            <tbody>
              {imports.data.imports.map((i) => {
                const s = i.summary;
                const status = IMPORT_STATUS[i.status];
                return (
                  <tr key={i.id}>
                    <td data-label="File">
                      <Link to={`/w/${workspace.id}/imports/${i.id}`} className="cell-link">
                        {i.fileName}
                      </Link>
                    </td>
                    <td data-label="Source">{i.sourceName ?? <span className="faint">Not chosen</span>}</td>
                    <td data-label="Status">
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </td>
                    <td data-label="Rows" className="num">
                      {n(i.rowCount)}
                    </td>
                    <td data-label="New" className="num">
                      {s ? n(s.created) : '—'}
                    </td>
                    <td data-label="Updated" className="num">
                      {s ? n(s.updated) : '—'}
                    </td>
                    <td data-label="Not imported" className="num">
                      {s ? n(s.invalid_email + s.missing_email + s.unreadable) : '—'}
                    </td>
                    <td data-label="By">{i.createdBy}</td>
                    <td data-label="Uploaded">
                      <time dateTime={i.createdAt}>{formatDateTime(i.createdAt)}</time>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
