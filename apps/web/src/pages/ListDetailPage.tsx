import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { SkeletonRows, useDocumentTitle } from '../components/common.tsx';
import { ChevronLeftIcon, ImportIcon, ListIcon, ListPlusIcon } from '../components/icons.ts';
import { plural } from '../components/leads.tsx';
import { AddExistingLeadsDialog } from '../components/list-tools.tsx';
import { settingsKey, useLeadSettings } from '../components/tracker.tsx';
import { LeadsPage, leadsKey } from './LeadsPage.tsx';

/**
 * One list, managed in place: its members in the shared lead table, with
 * import from file, add existing leads and remove from this list. Members stay
 * workspace leads; removing them here only ends the membership.
 */
export function ListDetailPage() {
  const { workspace } = useWorkspaceOutlet();
  const { listId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const settings = useLeadSettings(workspace.id);
  const client = useQueryClient();
  const list = settings.data?.lists.find((l) => l.id === listId);
  useDocumentTitle(`${list?.name ?? 'List'} · ${workspace.name}`);
  const canEdit = workspace.permissions.includes('leads.edit');
  const canImport = workspace.permissions.includes('leads.import');
  // Opened from "Create list and add existing leads": the picker opens once.
  const [adding, setAdding] = useState(params.get('add') === '1');
  const [notice, setNotice] = useState('');
  const base = `/w/${workspace.id}`;

  if (settings.isPending) return <SkeletonRows rows={6} label="Loading the list" />;
  if (!list)
    return (
      <section className="empty-state" aria-labelledby="no-list">
        <h1 id="no-list">This list does not exist.</h1>
        <p>It may have been removed. Its leads stay in your workspace.</p>
        <Link className="btn btn--secondary" to={`${base}/lists`}>
          All lists
        </Link>
      </section>
    );

  const refresh = () => {
    void client.invalidateQueries({ queryKey: settingsKey(workspace.id) });
    void client.invalidateQueries({ queryKey: leadsKey(workspace.id) });
  };

  const actions = (
    <div className="actions">
      {canEdit ? (
        <button
          type="button"
          className="btn btn--secondary"
          onClick={() => {
            setAdding(true);
          }}
        >
          <ListPlusIcon aria-hidden />
          Add existing leads
        </button>
      ) : null}
      {canImport ? (
        <Link className="btn btn--primary" to={`${base}/imports/new?list=${list.id}`}>
          <ImportIcon aria-hidden />
          Import from file
        </Link>
      ) : null}
    </div>
  );

  const header = (
    <header className="tool-head list-head">
      <div>
        <p className="crumbs">
          <Link to={`${base}/lists`} className="crumbs__back">
            <ChevronLeftIcon aria-hidden />
            All lists
          </Link>
        </p>
        <h1 className="tool-head__title list-head__title">
          <span className="list-name__tile" aria-hidden="true">
            <ListIcon />
          </span>
          {list.name}
        </h1>
        <p className="tool-head__lead list-head__meta">
          <span className="num">{plural(list.count, 'member')}</span>
          {list.description ? <span>{list.description}</span> : null}
        </p>
        {notice ? (
          <p className="notice notice--ok list-head__notice" role="status">
            {notice}
          </p>
        ) : null}
      </div>
      {actions}
    </header>
  );

  const empty = (
    <section className="empty-state empty-state--inline leads-empty" aria-labelledby="list-empty">
      <span className="empty-tile" aria-hidden="true">
        <ListIcon />
      </span>
      <h2 id="list-empty">This list has no members yet</h2>
      <p>Import a CSV or .xlsx file straight into it, or add leads you already have. Nothing is sent or scheduled.</p>
      {actions}
    </section>
  );

  return (
    <>
      <LeadsPage scope={{ listId: list.id, listName: list.name, header, empty, onChanged: refresh }} />
      <AddExistingLeadsDialog
        open={adding}
        workspaceId={workspace.id}
        listId={list.id}
        listName={list.name}
        onClose={() => {
          setAdding(false);
          if (params.has('add')) {
            const next = new URLSearchParams(params);
            next.delete('add');
            setParams(next, { replace: true });
          }
        }}
        onAdded={(message) => {
          setNotice(message);
          setAdding(false);
          refresh();
        }}
      />
    </>
  );
}
