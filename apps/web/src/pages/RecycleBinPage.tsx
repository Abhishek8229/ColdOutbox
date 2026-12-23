import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { BulkResult, LeadListItem } from '@coldoutbox/contracts';
import { applyBulk, previewBulk, queryLeads } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { RestoreIcon } from '../components/icons.ts';
import { Badge, CheckBadges, n, plural } from '../components/leads.tsx';

const binKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'recycle-bin'] as const;
const PAGE_SIZE = 50;

/**
 * Recycle bin (1.37): archived leads, with restore for one or many. Archiving
 * is ColdOutbox's delete: it takes a lead out of lists, counts and campaigns
 * and keeps its history. Restoring brings the lead back exactly as it was. A
 * do-not-contact entry, a hold and the history are never touched by either.
 */
export function RecycleBinPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Recycle bin · ${workspace.name}`);
  const client = useQueryClient();
  const canRestore = workspace.permissions.includes('leads.edit');
  const [params, setParams] = useSearchParams();
  const searchId = useId();
  const q = params.get('q') ?? '';
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1);
  const [search, setSearch] = useState(q);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<{ ids: string[]; preview: BulkResult } | null>(null);
  const [done, setDone] = useState('');
  // Restored rows fade out before the list refreshes, so the change reads as the rows leaving.
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const leaveTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(leaveTimer.current);
    },
    [],
  );
  const doneRef = useRef<HTMLDivElement>(null);

  const list = useQuery({
    queryKey: [...binKey(workspace.id), q, page],
    queryFn: () =>
      queryLeads(workspace.id, {
        archived: 'only',
        ...(q ? { search: q } : {}),
        sort: 'updated',
        direction: 'desc',
        page,
        pageSize: PAGE_SIZE,
      }),
  });

  const preview = useMutation({
    mutationFn: async (ids: string[]) => ({
      ids,
      preview: await previewBulk(workspace.id, { kind: 'ids', ids }, { type: 'restore' }),
    }),
    onSuccess: setPending,
  });
  const restore = useMutation({
    mutationFn: (p: { ids: string[]; preview: BulkResult }) =>
      applyBulk(
        workspace.id,
        { kind: 'ids', ids: p.ids },
        { type: 'restore' },
        p.preview.matched,
        p.preview.selectionKey,
      ),
    onSuccess: (result, p) => {
      setPending(null);
      setSelected(new Set());
      setDone(`${plural(result.willChange, 'lead')} restored. Every block, hold and history entry stayed as it was.`);
      setLeaving(new Set(p.ids));
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = window.setTimeout(() => {
        // The restore keys fade out with their rows; keep focus on the confirmation instead of losing it.
        const at = document.activeElement;
        if (!at || at === document.body || at.closest('[data-leaving]')) doneRef.current?.focus();
        void client.invalidateQueries({ queryKey: workspaceKey(workspace.id) }).then(() => {
          setLeaving(new Set());
        });
      }, 220);
    },
  });

  const update = (next: Record<string, string | null>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    if (!('page' in next)) p.delete('page');
    setParams(p, { replace: true });
    setSelected(new Set());
  };
  const rows = list.data?.rows ?? [];
  const allOnPage = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };
  const blocked = (ids: string[]) =>
    rows.filter((r) => ids.includes(r.id) && (r.checks.suppressed || r.checks.onHold)).length;

  return (
    <div className="stack stack--tight">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Recycle bin</h1>
          <p className="tool-head__lead">
            Archived leads keep their history but sit out of lists, counts and campaigns. Restoring brings a lead back
            as it was, and do-not-contact entries and holds stay in force.
          </p>
        </div>
        <Link className="btn btn--secondary" to={`/w/${workspace.id}/leads`}>
          Back to leads
        </Link>
      </header>

      {done ? (
        <div ref={doneRef} tabIndex={-1} className="notice notice--ok notice--dismissable sec-done" role="status">
          <p>{done}</p>
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              setDone('');
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <form
        className="toolbar sec-bin-bar"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          update({ q: search.trim() || null });
        }}
      >
        <div className="toolbar__search sec-bin-bar__search">
          <label htmlFor={searchId} className="visually-hidden">
            Search archived leads
          </label>
          <input
            id={searchId}
            className="input"
            type="search"
            placeholder="Search archived leads"
            value={search}
            maxLength={200}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        </div>
        <button type="submit" className="btn btn--secondary">
          Search
        </button>
        {q ? (
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={() => {
              setSearch('');
              update({ q: null });
            }}
          >
            Clear search
          </button>
        ) : null}
        <span className="toolbar__spacer" />
        {canRestore && selected.size > 0 ? (
          <div className="sec-selection" role="group" aria-label="Selected leads">
            <p className="sec-selection__count">{plural(selected.size, 'lead')} selected</p>
            <button
              type="button"
              className="btn btn--ghost btn--small"
              onClick={() => {
                setSelected(new Set());
              }}
            >
              Clear selection
            </button>
            <button
              type="button"
              className="btn btn--primary btn--small"
              aria-busy={preview.isPending}
              onClick={() => {
                if (!preview.isPending) preview.mutate([...selected]);
              }}
            >
              <RestoreIcon aria-hidden /> Restore {plural(selected.size, 'selected lead')}
            </button>
          </div>
        ) : list.data && rows.length > 0 ? (
          <p className="readout">{plural(list.data.total, 'archived lead')}</p>
        ) : null}
      </form>
      {preview.isError ? <p className="notice notice--error">{errorText(preview.error)}</p> : null}

      {list.isPending ? (
        <SkeletonRows rows={5} label="Loading archived leads" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : rows.length === 0 ? (
        <section className="empty-state" aria-labelledby="bin-empty">
          <h2 id="bin-empty">{q ? 'No archived lead matches.' : 'The recycle bin is empty.'}</h2>
          <p>Archive leads from the lead tracker. They wait here until someone restores them.</p>
          {q ? (
            <button
              type="button"
              className="btn btn--secondary btn--small"
              onClick={() => {
                setSearch('');
                update({ q: null });
              }}
            >
              Clear search
            </button>
          ) : null}
        </section>
      ) : (
        <>
          <div className="table-scroll" role="region" aria-label="Archived leads" tabIndex={0}>
            <table className="grid">
              <thead>
                <tr>
                  {canRestore ? (
                    <th scope="col" className="cell-check">
                      <input
                        type="checkbox"
                        aria-label="Select every lead on this page"
                        checked={allOnPage}
                        onChange={() => {
                          const next = new Set(selected);
                          for (const r of rows) {
                            if (allOnPage) next.delete(r.id);
                            else next.add(r.id);
                          }
                          setSelected(next);
                        }}
                      />
                    </th>
                  ) : null}
                  <th scope="col">Lead</th>
                  <th scope="col">Company</th>
                  <th scope="col">Archived</th>
                  <th scope="col">Protection that stays</th>
                  {canRestore ? <th scope="col">Restore</th> : null}
                </tr>
              </thead>
              <tbody>
                {rows.map((r: LeadListItem) => (
                  <tr
                    key={r.id}
                    className="sec-bin-row"
                    data-selected={selected.has(r.id) || undefined}
                    data-leaving={leaving.has(r.id) || undefined}
                  >
                    {canRestore ? (
                      <td className="cell-check">
                        <input
                          type="checkbox"
                          aria-label={`Select ${r.name ?? r.email}`}
                          checked={selected.has(r.id)}
                          onChange={() => {
                            toggle(r.id);
                          }}
                        />
                      </td>
                    ) : null}
                    <th scope="row" data-label="Lead">
                      <Link className="cell-link" to={`/w/${workspace.id}/leads?view=archived&lead=${r.id}`}>
                        {r.name ?? r.email}
                      </Link>
                      <span className="cell-sub">{r.email}</span>
                    </th>
                    <td data-label="Company">{r.company ?? <span className="faint">-</span>}</td>
                    <td data-label="Archived">
                      {r.archivedAt ? <time dateTime={r.archivedAt}>{formatDateTime(r.archivedAt)}</time> : '-'}
                    </td>
                    <td data-label="Protection that stays">
                      {r.checks.suppressed || r.checks.onHold ? (
                        <CheckBadges lead={r} />
                      ) : (
                        <Badge tone="muted">None</Badge>
                      )}
                    </td>
                    {canRestore ? (
                      <td data-label="Restore">
                        <button
                          type="button"
                          className="btn btn--secondary btn--small"
                          aria-label={`Restore ${r.name ?? r.email}`}
                          onClick={() => {
                            if (!preview.isPending) preview.mutate([r.id]);
                          }}
                        >
                          <RestoreIcon aria-hidden /> Restore
                        </button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {list.data.pageCount > 1 ? (
            <nav className="pager" aria-label="Recycle bin pages">
              <p className="readout">
                Page {n(list.data.page)} of {n(list.data.pageCount)}
              </p>
              <div className="pager__controls">
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={page <= 1}
                  onClick={() => {
                    update({ page: String(page - 1) });
                  }}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={page >= list.data.pageCount}
                  onClick={() => {
                    update({ page: String(page + 1) });
                  }}
                >
                  Next
                </button>
              </div>
            </nav>
          ) : null}
        </>
      )}

      <ConfirmDialog
        open={pending !== null}
        title={pending ? `Restore ${plural(pending.preview.willChange, 'lead')}?` : 'Restore'}
        confirmLabel="Restore"
        tone="primary"
        busy={restore.isPending}
        confirmDisabled={(pending?.preview.willChange ?? 0) === 0}
        error={restore.isError ? errorText(restore.error) : null}
        onConfirm={() => {
          if (pending) restore.mutate(pending);
        }}
        onClose={() => {
          setPending(null);
          restore.reset();
        }}
      >
        {pending ? (
          <>
            <p>
              {plural(pending.preview.willChange, 'lead')} will return to the lead tracker, lists and counts.
              {pending.preview.unchanged > 0
                ? ` ${plural(pending.preview.unchanged, 'lead is', 'leads are')} not archived and stay as they are.`
                : ''}
            </p>
            <p className="faint">
              Restoring sends nothing and starts nothing. Do-not-contact entries, holds and the history stay as they are
              {blocked(pending.ids) > 0
                ? `: ${plural(blocked(pending.ids), 'of these leads stays', 'of these leads stay')} blocked or on hold.`
                : '.'}
            </p>
          </>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
