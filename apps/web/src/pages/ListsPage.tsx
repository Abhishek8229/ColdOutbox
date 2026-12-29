import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { createList, deleteNamed, renameNamed } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, useDocumentTitle } from '../components/common.tsx';
import { FieldError, isFilled } from '../components/fields.tsx';
import {
  EditIcon,
  FileTextIcon,
  ImportIcon,
  LeadsIcon,
  ListIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
} from '../components/icons.ts';
import { n, plural } from '../components/leads.tsx';
import { settingsKey, useLeadSettings } from '../components/tracker.tsx';

/**
 * Lists: named groups of leads that campaigns use as audiences. A lead can be
 * on several lists; counts are distinct people per list. Removing a list never
 * removes a lead, an opt-out or a hold.
 */
export function ListsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Lists · ${workspace.name}`);
  const settings = useLeadSettings(workspace.id);
  const client = useQueryClient();
  const canEdit = workspace.permissions.includes('leads.edit');
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  // What happens right after the list is made: nothing more, import a file into it, or pick existing leads.
  const [next, setNext] = useState<'empty' | 'import' | 'add'>('empty');
  const navigate = useNavigate();
  const canImport = workspace.permissions.includes('leads.import');
  const [touched, setTouched] = useState(false);
  const [renameTried, setRenameTried] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<{ id: string; name: string; count: number } | null>(null);
  const [done, setDone] = useState('');
  const ids = useId();
  const refresh = () => client.invalidateQueries({ queryKey: settingsKey(workspace.id) });

  const create = useMutation({
    mutationFn: () => createList(workspace.id, name.trim(), description.trim() || null),
    onSuccess: async (created) => {
      setDone(`List "${name.trim()}" created.`);
      setCreating(false);
      setName('');
      setDescription('');
      setTouched(false);
      const then = next;
      setNext('empty');
      await refresh();
      if (then === 'import') await navigate(`/w/${workspace.id}/imports/new?list=${created.id}`);
      else if (then === 'add') await navigate(`/w/${workspace.id}/lists/${created.id}?add=1`);
    },
  });
  const rename = useMutation({
    mutationFn: (input: { id: string; name: string }) => renameNamed(workspace.id, 'lists', input.id, input.name),
    onSuccess: async () => {
      setDone('List renamed.');
      setRenaming(null);
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => deleteNamed(workspace.id, 'lists', id),
    onSuccess: async () => {
      setDone('List removed. Its leads stay.');
      setRemoving(null);
      await refresh();
    },
  });

  const lists = useMemo(() => {
    const all = settings.data?.lists ?? [];
    const term = q.trim().toLowerCase();
    return term ? all.filter((l) => `${l.name} ${l.description ?? ''}`.toLowerCase().includes(term)) : all;
  }, [settings.data, q]);
  const total = settings.data?.lists.length ?? 0;
  const people = settings.data?.lists.reduce((sum, l) => sum + l.count, 0) ?? 0;
  const nameMissing = touched && !isFilled(name);
  const renameMissing = renameTried && renaming !== null && !isFilled(renaming.name);

  return (
    <div className="lists-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Lists</h1>
          <p className="tool-head__lead">
            {settings.data ? `${plural(total, 'list')}, ${plural(people, 'membership')} in all` : 'Loading…'}
          </p>
        </div>
        {canEdit ? (
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setCreating(true);
              }}
            >
              <PlusIcon aria-hidden />
              Create list
            </button>
          </div>
        ) : null}
      </header>

      {total > 0 ? (
        <div className="toolbar">
          <div className="toolbar__search">
            <label htmlFor={`${ids}-q`} className="visually-hidden">
              Search lists
            </label>
            <input
              id={`${ids}-q`}
              type="search"
              className="input"
              placeholder="Search lists"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
              }}
            />
          </div>
          {q.trim() ? (
            <p className="faint toolbar__count" aria-live="polite">
              {plural(lists.length, 'match', 'matches')}
            </p>
          ) : null}
        </div>
      ) : null}

      {done ? (
        <div className="notice notice--ok notice--dismissable">
          <p role="status">{done}</p>
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={() => {
              setDone('');
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {settings.isPending ? (
        <SkeletonRows rows={5} label="Loading lists" />
      ) : settings.isError ? (
        <ErrorNotice error={settings.error} onRetry={() => void settings.refetch()} />
      ) : total === 0 ? (
        <section className="empty-state leads-empty" aria-labelledby="no-lists">
          <span className="empty-tile" aria-hidden="true">
            <ListIcon />
          </span>
          <h2 id="no-lists">You do not have any lists yet</h2>
          <p>Group the leads you want to contact together. Campaigns use lists as their audience.</p>
          {canEdit ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setCreating(true);
              }}
            >
              <PlusIcon aria-hidden />
              Create list
            </button>
          ) : null}
        </section>
      ) : lists.length === 0 ? (
        <section className="empty-state empty-state--inline leads-empty" aria-label="No lists match">
          <span className="empty-tile" aria-hidden="true">
            <SearchIcon />
          </span>
          <h2>No lists match “{q}”.</h2>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              setQ('');
            }}
          >
            Clear the search
          </button>
        </section>
      ) : (
        <div className="table-scroll" role="region" aria-label="Lists" tabIndex={0}>
          <table className="grid grid--lists">
            <thead>
              <tr>
                <th scope="col">
                  <span className="th-label">
                    <ListIcon aria-hidden />
                    List name
                  </span>
                </th>
                <th scope="col" className="num">
                  <span className="th-label">
                    <LeadsIcon aria-hidden />
                    Leads
                  </span>
                </th>
                <th scope="col">
                  <span className="th-label">
                    <FileTextIcon aria-hidden />
                    Description
                  </span>
                </th>
                <th scope="col" className="cell-actions">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {lists.map((l) => (
                <tr key={l.id}>
                  <th scope="row">
                    <Link className="list-name cell-link" to={`/w/${workspace.id}/lists/${l.id}`}>
                      <span className="list-name__tile" aria-hidden="true">
                        <ListIcon />
                      </span>
                      <span className="list-name__text">{l.name}</span>
                    </Link>
                  </th>
                  <td className="num" data-label="Leads">
                    {n(l.count)}
                  </td>
                  <td data-label="Description" className="cell-why">
                    {l.description ?? <span className="faint">—</span>}
                  </td>
                  <td className="cell-actions">
                    <span className="row-actions">
                      <Link className="btn btn--ghost btn--small" to={`/w/${workspace.id}/lists/${l.id}`}>
                        <LeadsIcon aria-hidden />
                        Open list
                      </Link>
                      {canImport ? (
                        <Link
                          className="btn btn--ghost btn--icon btn--small"
                          to={`/w/${workspace.id}/imports/new?list=${l.id}`}
                          aria-label={`Import a file into ${l.name}`}
                          data-tip="Import from file"
                          data-tip-side="bottom"
                        >
                          <ImportIcon aria-hidden />
                        </Link>
                      ) : null}
                      {canEdit ? (
                        <>
                          <button
                            type="button"
                            className="btn btn--ghost btn--icon btn--small"
                            aria-label={`Rename ${l.name}`}
                            data-tip="Rename"
                            data-tip-side="bottom"
                            onClick={() => {
                              setRenameTried(false);
                              setRenaming({ id: l.id, name: l.name });
                            }}
                          >
                            <EditIcon aria-hidden />
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--icon btn--small row-actions__danger"
                            aria-label={`Remove ${l.name}`}
                            data-tip="Remove list"
                            data-tip-side="bottom"
                            onClick={() => {
                              setRemoving({ id: l.id, name: l.name, count: l.count });
                            }}
                          >
                            <TrashIcon aria-hidden />
                          </button>
                        </>
                      ) : null}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={creating}
        title="Create a list"
        confirmLabel={next === 'import' ? 'Create and import' : next === 'add' ? 'Create and add leads' : 'Create list'}
        tone="primary"
        busy={create.isPending}
        formId={`${ids}-create`}
        error={create.isError ? errorText(create.error) : null}
        onConfirm={() => undefined}
        onClose={() => {
          setCreating(false);
          create.reset();
        }}
      >
        <form
          id={`${ids}-create`}
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (isFilled(name)) create.mutate();
          }}
        >
          <div className="field">
            <label htmlFor={`${ids}-name`}>
              List name <span className="field__required">(Required)</span>
            </label>
            <input
              id={`${ids}-name`}
              className="input"
              maxLength={200}
              value={name}
              aria-invalid={nameMissing || undefined}
              aria-describedby={nameMissing ? `${ids}-name-error` : undefined}
              onBlur={() => {
                setTouched(true);
              }}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
            <FieldError id={`${ids}-name-error`} message={nameMissing ? 'Give the list a name.' : null} />
          </div>
          <div className="field">
            <label htmlFor={`${ids}-desc`}>Description (optional)</label>
            <input
              id={`${ids}-desc`}
              className="input"
              maxLength={300}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
              }}
            />
          </div>
          <fieldset className="field list-next">
            <legend>Then</legend>
            <div className="segmented" role="radiogroup" aria-label="After creating the list">
              {(
                [
                  ['empty', 'Done'],
                  ...(canImport ? ([['import', 'Import a file']] as const) : []),
                  ['add', 'Add existing leads'],
                ] as const
              ).map(([value, label]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name={`${ids}-next`}
                    value={value}
                    checked={next === value}
                    onChange={() => {
                      setNext(value);
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>
            <p className="field__hint">
              {next === 'import'
                ? 'Upload a CSV or .xlsx file next; every imported lead joins this list.'
                : next === 'add'
                  ? 'Pick leads you already have next.'
                  : 'You can import into the list or add leads later from the list itself.'}
            </p>
          </fieldset>
        </form>
      </ConfirmDialog>

      <ConfirmDialog
        open={renaming !== null}
        title="Rename the list"
        confirmLabel="Save name"
        tone="primary"
        busy={rename.isPending}
        formId={`${ids}-rename`}
        error={rename.isError ? errorText(rename.error) : null}
        onConfirm={() => undefined}
        onClose={() => {
          setRenaming(null);
          rename.reset();
        }}
      >
        <form
          id={`${ids}-rename`}
          onSubmit={(e) => {
            e.preventDefault();
            setRenameTried(true);
            if (renaming && isFilled(renaming.name)) rename.mutate({ id: renaming.id, name: renaming.name.trim() });
          }}
        >
          <div className="field">
            <label htmlFor={`${ids}-rename-name`}>List name</label>
            <input
              id={`${ids}-rename-name`}
              className="input"
              maxLength={200}
              value={renaming?.name ?? ''}
              aria-invalid={renameMissing || undefined}
              aria-describedby={renameMissing ? `${ids}-rename-error` : undefined}
              onChange={(e) => {
                setRenaming((r) => (r ? { ...r, name: e.target.value } : r));
              }}
            />
            <FieldError id={`${ids}-rename-error`} message={renameMissing ? 'Give the list a name.' : null} />
          </div>
        </form>
      </ConfirmDialog>

      <ConfirmDialog
        open={removing !== null}
        title={removing ? `Remove “${removing.name}”?` : 'Remove'}
        confirmLabel="Remove list"
        busy={remove.isPending}
        error={remove.isError ? errorText(remove.error) : null}
        onConfirm={() => {
          if (removing) remove.mutate(removing.id);
        }}
        onClose={() => {
          setRemoving(null);
          remove.reset();
        }}
      >
        <p>
          It is removed from {plural(removing?.count ?? 0, 'lead')}. The leads stay, with their opt-outs, holds and
          history.
        </p>
      </ConfirmDialog>
    </div>
  );
}
