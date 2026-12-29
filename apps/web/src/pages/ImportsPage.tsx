import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { ImportListItem } from '@coldoutbox/contracts';
import { listImports } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import {
  CalendarIcon,
  CircleDotIcon,
  FileTextIcon,
  ImportIcon,
  RowsIcon,
  SpreadsheetIcon,
  TagIcon,
  UserIcon,
} from '../components/icons.ts';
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

/** What a finished import did, in words: "3 new, 1 updated, 2 not imported". Zero parts are left out. */
function resultParts(s: NonNullable<ImportListItem['summary']>): { key: string; text: string; tone?: string }[] {
  const skipped = s.invalid_email + s.missing_email + s.unreadable;
  return [
    { key: 'new', value: s.created, text: `${n(s.created)} new`, tone: 'ok' },
    { key: 'updated', value: s.updated, text: `${n(s.updated)} updated` },
    { key: 'unchanged', value: s.unchanged, text: `${n(s.unchanged)} unchanged` },
    { key: 'skipped', value: skipped, text: `${n(skipped)} not imported`, tone: 'down' },
  ]
    .filter((p) => p.value > 0)
    .map(({ key, text, tone }) => ({ key, text, tone }));
}

const header = (Icon: typeof UserIcon, label: string, className?: string) => (
  <th scope="col" className={className}>
    <span className="th-label">
      <Icon aria-hidden />
      {label}
    </span>
  </th>
);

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
  const count = imports.data?.imports.length ?? 0;

  return (
    <div className="lists-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Imports</h1>
          <p className="tool-head__lead">Every file brought into this workspace. Importing never schedules email.</p>
        </div>
        {canImport ? (
          <div className="actions">
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              <ImportIcon aria-hidden />
              Import a file
            </Link>
          </div>
        ) : null}
      </header>

      {imports.isPending ? (
        <SkeletonRows rows={4} label="Loading imports" />
      ) : imports.isError ? (
        <ErrorNotice error={imports.error} onRetry={() => void imports.refetch()} />
      ) : count === 0 ? (
        <section className="empty-state leads-empty" aria-labelledby="no-imports">
          <span className="empty-tile" aria-hidden="true">
            <ImportIcon />
          </span>
          <h2 id="no-imports">No imports yet.</h2>
          <p>
            Upload a CSV or .xlsx export from a supplier or another tool. You will match the columns and see exactly
            what would change before anything is saved.
          </p>
          {canImport ? (
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              <ImportIcon aria-hidden />
              Import a file
            </Link>
          ) : null}
        </section>
      ) : (
        <div className="table-scroll" role="region" aria-label="Imports" tabIndex={0}>
          <table className="grid grid--imports">
            <thead>
              <tr>
                {header(FileTextIcon, 'File')}
                {header(TagIcon, 'Source')}
                {header(CircleDotIcon, 'Status')}
                {header(RowsIcon, 'Rows', 'num')}
                {header(ImportIcon, 'Result')}
                {header(UserIcon, 'By')}
                {header(CalendarIcon, 'Uploaded')}
              </tr>
            </thead>
            <tbody>
              {imports.data.imports.map((i) => {
                const s = i.summary;
                const status = IMPORT_STATUS[i.status];
                const parts = s ? resultParts(s) : [];
                const FileIcon = i.fileKind === 'xlsx' ? SpreadsheetIcon : FileTextIcon;
                return (
                  <tr key={i.id}>
                    <th scope="row" data-label="File">
                      <span className="file-cell">
                        <span className="file-cell__tile" aria-hidden="true">
                          <FileIcon />
                        </span>
                        <span className="cell-stack">
                          <Link to={`/w/${workspace.id}/imports/${i.id}`} className="cell-link">
                            {i.fileName}
                          </Link>
                          <span className="cell-sub cell-mono">{i.fileKind.toUpperCase()}</span>
                        </span>
                      </span>
                    </th>
                    <td data-label="Source">{i.sourceName ?? <span className="faint">Not chosen</span>}</td>
                    <td data-label="Status">
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </td>
                    <td data-label="Rows" className="num">
                      {n(i.rowCount)}
                    </td>
                    <td data-label="Result">
                      {s ? (
                        parts.length > 0 ? (
                          <span className="result-parts">
                            {parts.map((p, index) => (
                              <span key={p.key} className="result-part" data-tone={p.tone}>
                                {p.text}
                                {index < parts.length - 1 ? ', ' : ''}
                              </span>
                            ))}
                          </span>
                        ) : (
                          <span className="faint">No rows</span>
                        )
                      ) : (
                        <span className="faint">—</span>
                      )}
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
