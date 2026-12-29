import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { STAGE_KINDS } from '@coldoutbox/contracts';
import {
  createList,
  createStage,
  deleteNamed,
  deleteStage,
  getLeadFacets,
  renameNamed,
  reorderStages,
  updateStage,
} from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { FieldError, isFilled, requiredInputProps } from '../components/fields.tsx';
import { ErrorNotice, SkeletonRows, errorText, useDocumentTitle } from '../components/common.tsx';
import { ArrowDownIcon, ArrowUpIcon, TrashIcon } from '../components/icons.ts';
import { agree, plural } from '../components/leads.tsx';
import { settingsKey, useLeadSettings } from '../components/tracker.tsx';
import { leadsKey } from './LeadsPage.tsx';

const KIND_LABELS: Record<(typeof STAGE_KINDS)[number], string> = {
  open: 'In progress',
  positive: 'Good outcome',
  closed: 'Finished',
};

/** One editable name: inline rename, with a plain error when the name is taken. */
function NameRow({
  label,
  name,
  count,
  maxLength,
  onRename,
  onDelete,
  extra,
}: {
  label: string;
  name: string;
  count: number | null;
  maxLength: number;
  onRename: (next: string) => Promise<void>;
  onDelete?: () => void;
  extra?: React.ReactNode;
}) {
  const [draft, setDraft] = useState(name);
  // Rows are keyed by ID so focus survives a rename; a saved name arrives as a new prop.
  const [shown, setShown] = useState(name);
  if (shown !== name) {
    setShown(name);
    setDraft(name);
  }
  const id = useId();
  const rename = useMutation({ mutationFn: () => onRename(draft) });
  const empty = !isFilled(draft);
  return (
    <li className="setting-row">
      <form
        className="setting-row__form"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim() !== name && isFilled(draft)) rename.mutate();
        }}
      >
        <label htmlFor={id} className="visually-hidden">
          {label} name (Required)
        </label>
        <input
          id={id}
          className="input input--compact"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          maxLength={maxLength}
          {...requiredInputProps({ invalid: empty, errorId: `${id}-error` })}
        />
        {draft.trim() !== name ? (
          <button type="submit" className="btn btn--primary btn--small" disabled={rename.isPending || empty}>
            {rename.isPending ? 'Saving…' : 'Save'}
          </button>
        ) : null}
        {count !== null ? <span className="faint num setting-row__count">{plural(count, 'lead')}</span> : null}
        {extra}
        {onDelete ? (
          <button
            type="button"
            className="btn btn--ghost btn--icon btn--small setting-row__remove"
            onClick={onDelete}
            aria-label={`Remove ${name}`}
            title="Remove"
          >
            <TrashIcon aria-hidden="true" />
          </button>
        ) : null}
      </form>
      <FieldError id={`${id}-error`} message={empty ? `A ${label.toLowerCase()} needs a name.` : null} />
      {rename.isError ? <ErrorNotice error={rename.error} /> : null}
    </li>
  );
}

/** Stages, lists, tags, sources and saved views in one place (1.29, 1.34). */
export function LeadSettingsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Stages and lists · ${workspace.name}`);
  const client = useQueryClient();
  const settings = useLeadSettings(workspace.id);
  const facets = useQuery({
    queryKey: [...leadsKey(workspace.id), 'facets'],
    queryFn: () => getLeadFacets(workspace.id),
  });
  const [newStage, setNewStage] = useState('');
  const [newList, setNewList] = useState('');
  const [removing, setRemoving] = useState<{
    kind: 'stage' | 'lists' | 'tags' | 'views';
    id: string;
    name: string;
    count: number;
  } | null>(null);
  const [moveTo, setMoveTo] = useState('');
  const stageId = useId();
  const listId = useId();
  const moveId = useId();
  const canEdit = workspace.permissions.includes('leads.edit');
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: settingsKey(workspace.id) }),
      client.invalidateQueries({ queryKey: leadsKey(workspace.id) }),
    ]);
  };
  const addStage = useMutation({
    mutationFn: () => createStage(workspace.id, newStage),
    onSuccess: async () => {
      setNewStage('');
      await refresh();
    },
  });
  const addList = useMutation({
    mutationFn: () => createList(workspace.id, newList),
    onSuccess: async () => {
      setNewList('');
      await refresh();
    },
  });
  const move = useMutation({
    mutationFn: (change: { ids: string[]; id: string; dir: 'up' | 'down' }) => reorderStages(workspace.id, change.ids),
    onSuccess: async (_r, change) => {
      await refresh();
      // Keep focus on the moved stage: the same button, or the other one once it reaches the end.
      const same = document.getElementById(`move-${change.dir}-${change.id}`) as HTMLButtonElement | null;
      const other = document.getElementById(
        `move-${change.dir === 'up' ? 'down' : 'up'}-${change.id}`,
      ) as HTMLButtonElement | null;
      (same && !same.disabled ? same : other)?.focus();
    },
  });
  const changeKind = useMutation({
    mutationFn: (change: { id: string; name: string; kind: string }) =>
      updateStage(workspace.id, change.id, change.name, change.kind),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: async () => {
      if (!removing) return;
      if (removing.kind === 'stage') await deleteStage(workspace.id, removing.id, moveTo || null);
      else await deleteNamed(workspace.id, removing.kind, removing.id);
    },
    onSuccess: async () => {
      setRemoving(null);
      setMoveTo('');
      await refresh();
    },
  });

  if (!canEdit) {
    return (
      <section className="empty-state">
        <h1>Only owners and operators change stages and lists.</h1>
        <Link className="btn btn--secondary" to={`/w/${workspace.id}/leads`}>
          Back to leads
        </Link>
      </section>
    );
  }
  if (settings.isPending) return <SkeletonRows rows={6} label="Loading stages and lists" />;
  if (settings.isError) return <ErrorNotice error={settings.error} onRetry={() => void settings.refetch()} />;
  const s = settings.data;
  const ids = s.stages.map((x) => x.id);
  const swap = (i: number, j: number) => {
    const next = [...ids];
    const a = next[i];
    const b = next[j];
    if (a === undefined || b === undefined) return;
    next[i] = b;
    next[j] = a;
    move.mutate({ ids: next, id: a, dir: j < i ? 'up' : 'down' });
  };

  return (
    <div className="stack stack--tight">
      <header className="tool-head">
        <div>
          <p className="crumbs">
            <Link to={`/w/${workspace.id}/leads`}>Leads</Link> / Stages and lists
          </p>
          <h1 className="tool-head__title">Stages and lists</h1>
          <p className="tool-head__lead">
            Your own pipeline and groupings. None of them decides whether a lead may be contacted: the do-not-contact
            list and the checks always win.
          </p>
        </div>
      </header>

      <div className="settings-grid">
        <section className="card settings-card--wide" aria-labelledby="stages-title">
          <h2 id="stages-title" className="card__title">
            Stages
          </h2>
          <p className="tile__text">Track progress such as Referred or Interview. Order them the way you work.</p>
          <ol className="setting-list setting-list--ordered">
            {s.stages.map((stage, i) => (
              <NameRow
                key={stage.id}
                label="Stage"
                name={stage.name}
                count={stage.count}
                maxLength={40}
                onRename={async (name) => {
                  await updateStage(workspace.id, stage.id, name);
                  await refresh();
                }}
                onDelete={() => {
                  setRemoving({ kind: 'stage', id: stage.id, name: stage.name, count: stage.count });
                }}
                extra={
                  <>
                    <label className="visually-hidden" htmlFor={`kind-${stage.id}`}>
                      Kind of stage {stage.name}
                    </label>
                    <select
                      id={`kind-${stage.id}`}
                      className="select select--compact"
                      value={stage.kind}
                      disabled={changeKind.isPending}
                      onChange={(e) => {
                        changeKind.mutate({ id: stage.id, name: stage.name, kind: e.target.value });
                      }}
                    >
                      {STAGE_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {KIND_LABELS[k]}
                        </option>
                      ))}
                    </select>
                    <button
                      id={`move-up-${stage.id}`}
                      type="button"
                      className="btn btn--ghost btn--icon btn--small"
                      disabled={i === 0 || move.isPending}
                      onClick={() => {
                        swap(i, i - 1);
                      }}
                      aria-label={`Move ${stage.name} up`}
                      title="Move up"
                    >
                      <ArrowUpIcon aria-hidden="true" />
                    </button>
                    <button
                      id={`move-down-${stage.id}`}
                      type="button"
                      className="btn btn--ghost btn--icon btn--small"
                      disabled={i === s.stages.length - 1 || move.isPending}
                      onClick={() => {
                        swap(i, i + 1);
                      }}
                      aria-label={`Move ${stage.name} down`}
                      title="Move down"
                    >
                      <ArrowDownIcon aria-hidden="true" />
                    </button>
                  </>
                }
              />
            ))}
          </ol>
          {move.isError ? <ErrorNotice error={move.error} /> : null}
          {changeKind.isError ? <ErrorNotice error={changeKind.error} /> : null}
          <form
            className="setting-add"
            onSubmit={(e) => {
              e.preventDefault();
              addStage.mutate();
            }}
          >
            <label htmlFor={stageId}>New stage</label>
            <input
              id={stageId}
              className="input input--compact"
              value={newStage}
              maxLength={40}
              onChange={(e) => {
                setNewStage(e.target.value);
              }}
            />
            <button
              type="submit"
              className="btn btn--primary btn--small"
              disabled={!isFilled(newStage) || addStage.isPending}
            >
              Add stage
            </button>
          </form>
          {addStage.isError ? <ErrorNotice error={addStage.error} /> : null}
        </section>

        <section className="card" aria-labelledby="lists-title">
          <h2 id="lists-title" className="card__title">
            Lists
          </h2>
          <p className="tile__text">Save groups of people. A lead can be on many lists and is still counted once.</p>
          {s.lists.length === 0 ? <p className="faint">No lists yet.</p> : null}
          <ul className="setting-list">
            {s.lists.map((l) => (
              <NameRow
                key={l.id}
                label="List"
                name={l.name}
                count={l.count}
                maxLength={80}
                onRename={async (name) => {
                  await renameNamed(workspace.id, 'lists', l.id, name);
                  await refresh();
                }}
                onDelete={() => {
                  setRemoving({ kind: 'lists', id: l.id, name: l.name, count: l.count });
                }}
              />
            ))}
          </ul>
          <form
            className="setting-add"
            onSubmit={(e) => {
              e.preventDefault();
              addList.mutate();
            }}
          >
            <label htmlFor={listId}>New list</label>
            <input
              id={listId}
              className="input input--compact"
              value={newList}
              maxLength={80}
              onChange={(e) => {
                setNewList(e.target.value);
              }}
            />
            <button
              type="submit"
              className="btn btn--primary btn--small"
              disabled={!isFilled(newList) || addList.isPending}
            >
              Add list
            </button>
          </form>
          {addList.isError ? <ErrorNotice error={addList.error} /> : null}
        </section>

        <section className="card" aria-labelledby="tags-title">
          <h2 id="tags-title" className="card__title">
            Tags
          </h2>
          <p className="tile__text">Classifications such as remote-friendly. Separate from where a lead came from.</p>
          {facets.data && facets.data.tags.length === 0 ? <p className="faint">No tags yet.</p> : null}
          <ul className="setting-list">
            {facets.data?.tags.map((t) => (
              <NameRow
                key={t.id}
                label="Tag"
                name={t.name}
                count={t.count}
                maxLength={50}
                onRename={async (name) => {
                  await renameNamed(workspace.id, 'tags', t.id, name);
                  await refresh();
                }}
                onDelete={() => {
                  setRemoving({ kind: 'tags', id: t.id, name: t.name, count: t.count });
                }}
              />
            ))}
          </ul>
        </section>

        <section className="card" aria-labelledby="sources-title">
          <h2 id="sources-title" className="card__title">
            Sources
          </h2>
          <p className="tile__text">
            Where leads came from. Each lead keeps a record per file row; renaming changes the label only.
          </p>
          <ul className="setting-list">
            {facets.data?.sources.map((src) => (
              <NameRow
                key={src.id}
                label="Source"
                name={src.name}
                count={src.count}
                maxLength={80}
                onRename={async (name) => {
                  await renameNamed(workspace.id, 'sources', src.id, name);
                  await refresh();
                }}
              />
            ))}
          </ul>
        </section>

        {s.views.length > 0 ? (
          <section className="card" aria-labelledby="views-title">
            <h2 id="views-title" className="card__title">
              Saved views
            </h2>
            <ul className="setting-list">
              {s.views.map((v) => (
                <li key={v.id} className="setting-row setting-row__form">
                  <span className="setting-row__name">{v.name}</span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--icon btn--small setting-row__remove"
                    aria-label={`Remove ${v.name}`}
                    title="Remove"
                    onClick={() => {
                      setRemoving({ kind: 'views', id: v.id, name: v.name, count: 0 });
                    }}
                  >
                    <TrashIcon aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      <ConfirmDialog
        open={removing !== null}
        title={removing ? `Remove “${removing.name}”?` : 'Remove'}
        confirmLabel="Remove"
        busy={remove.isPending}
        error={remove.isError ? errorText(remove.error) : null}
        onConfirm={() => {
          remove.mutate();
        }}
        onClose={() => {
          setRemoving(null);
          setMoveTo('');
          remove.reset();
        }}
      >
        {removing?.kind === 'stage' ? (
          <div className="field">
            <p>
              {plural(removing.count, 'active lead')} {agree(removing.count, 'has', 'have')} this stage, plus any
              archived ones. Choose where all of them go.
            </p>
            <label htmlFor={moveId}>Move its leads to</label>
            <select
              id={moveId}
              className="select select--field"
              value={moveTo}
              onChange={(e) => {
                setMoveTo(e.target.value);
              }}
            >
              <option value="">No stage</option>
              {s.stages
                .filter((x) => x.id !== removing.id)
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
            </select>
          </div>
        ) : removing?.kind === 'views' ? (
          <p>The saved view goes. No lead changes.</p>
        ) : removing ? (
          <p>
            It is removed from {plural(removing.count, 'lead')}. The leads themselves stay, with everything else they
            hold.
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
