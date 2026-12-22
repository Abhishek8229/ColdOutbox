import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { createList, deleteNamed, renameNamed } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, useDocumentTitle } from '../components/common.tsx';
import { FieldError, isFilled } from '../components/fields.tsx';
import { EditIcon, ListIcon, PlusIcon, TrashIcon } from '../components/icons.ts';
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
  const [touched, setTouched] = useState(false);
  const [renameTried, setRenameTried] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<{ id: string; name: string; count: number } | null>(null);
  const [done, setDone] = useState('');
  const ids = useId();
  const refresh = () => client.invalidateQueries({ queryKey: settingsKey(workspace.id) });

  const create = useMutation({
    mutationFn: () => createList(workspace.id, name.trim(), description.trim() || null),
    onSuccess: async () => {
      setDone(`List "${name.trim()}" created.`);
      setCreating(false);
      setName('');
      setDescription('');
      setTouched(false);
      await refresh();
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
    <div className="stack">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Lists</h1>
          <p className="tool-head__lead">
            {settings.data
              ? `${plural(total, 'list')}. A lead can be on several, so memberships (${n(people)}) can exceed people.`
              : 'Loading…'}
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
      </div>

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
        <section className="empty-state" aria-labelledby="no-lists">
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
        <section className="empty-state empty-state--inline" aria-label="No lists match">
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
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">List name</th>
                <th scope="col" className="num">
                  Leads
                </th>
                <th scope="col">Description</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {lists.map((l) => (
                <tr key={l.id}>
                  <th scope="row">
                    <Link className="list-name cell-link" to={`/w/${workspace.id}/leads?list=${l.id}`}>
                      <ListIcon aria-hidden />
                      <span>{l.name}</span>
                    </Link>
                  </th>
                  <td className="num" data-label="Leads">
                    {n(l.count)}
                  </td>
                  <td data-label="Description" className="cell-why">
                    {l.description ?? <span className="faint">None</span>}
                  </td>
                  <td className="num">
                    <span className="actions">
                      <Link className="btn btn--ghost btn--small" to={`/w/${workspace.id}/leads?list=${l.id}`}>
                        Open leads
                      </Link>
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
                            className="btn btn--ghost btn--icon btn--small"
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
        confirmLabel="Create list"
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
          <p className="field__hint">Add leads from the Leads table: tick them, then choose Add to list.</p>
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
