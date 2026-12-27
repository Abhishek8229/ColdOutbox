import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { SelectionInput } from '@coldoutbox/contracts';
import { applyBulk, previewBulk, queryLeads } from '../api.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ErrorNotice, LeadAvatar, SkeletonRows, errorText } from './common.tsx';
import { MinusIcon, SearchIcon } from './icons.ts';
import { n, plural } from './leads.tsx';

/**
 * List membership tools for the list screen. Both go through the same
 * reviewed bulk change as the Leads table (preview, then apply exactly what
 * was previewed). Removing from a list never deletes or archives a lead, and
 * adding to a list never adds anyone to a campaign.
 */

async function bulkMembership(
  workspaceId: string,
  selection: SelectionInput,
  type: 'add_to_list' | 'remove_from_list',
  listId: string,
) {
  const action = { type, listId } as const;
  const preview = await previewBulk(workspaceId, selection, action);
  if (preview.willChange === 0) return preview;
  return applyBulk(workspaceId, selection, action, preview.matched, preview.selectionKey);
}

export function RemoveFromList({
  workspaceId,
  listId,
  listName,
  ids,
  onDone,
}: {
  workspaceId: string;
  listId: string;
  listName: string;
  ids: string[];
  onDone: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const remove = useMutation({
    mutationFn: () => bulkMembership(workspaceId, { kind: 'ids', ids }, 'remove_from_list', listId),
    onSuccess: (r) => {
      setOpen(false);
      onDone(
        `${plural(r.willChange, 'lead')} removed from “${listName}”. They stay in your leads, with their history and campaigns.`,
      );
    },
  });
  return (
    <div className="list-selection" role="region" aria-label="Selected list members">
      <p>
        <strong>{plural(ids.length, 'lead')}</strong> selected
      </p>
      <button
        type="button"
        className="btn btn--secondary btn--small"
        onClick={() => {
          setOpen(true);
        }}
      >
        <MinusIcon aria-hidden />
        Remove from this list
      </button>
      <ConfirmDialog
        open={open}
        title={`Remove ${plural(ids.length, 'lead')} from “${listName}”?`}
        confirmLabel="Remove from list"
        busy={remove.isPending}
        error={remove.isError ? errorText(remove.error) : null}
        onConfirm={() => {
          remove.mutate();
        }}
        onClose={() => {
          setOpen(false);
          remove.reset();
        }}
      >
        <p>
          Only the list membership goes. The leads stay in your workspace with their opt-outs, holds, history and any
          campaign they are already in.
        </p>
      </ConfirmDialog>
    </div>
  );
}

/** Search the workspace's leads and add the chosen ones (or every match) to one list. */
export function AddExistingLeadsDialog({
  open,
  workspaceId,
  listId,
  listName,
  onClose,
  onAdded,
}: {
  open: boolean;
  workspaceId: string;
  listId: string;
  listName: string;
  onClose: () => void;
  onAdded: (message: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const searchId = useId();
  const term = search.trim();
  const found = useQuery({
    queryKey: ['workspace', workspaceId, 'leads', 'pick-for-list', listId, term],
    queryFn: () => queryLeads(workspaceId, { ...(term ? { search: term } : {}), pageSize: 25, sort: 'created' }),
    enabled: open,
    placeholderData: keepPreviousData,
  });
  const add = useMutation({
    mutationFn: (selection: SelectionInput) => bulkMembership(workspaceId, selection, 'add_to_list', listId),
    onSuccess: (r) => {
      setPicked(new Set());
      onAdded(
        `${plural(r.willChange, 'lead')} added to “${listName}”${r.unchanged > 0 ? `, ${plural(r.unchanged, 'lead')} already on it` : ''}. Campaigns using this list change only when someone updates their audience.`,
      );
    },
  });
  const rows = found.data?.rows ?? [];
  const close = () => {
    setPicked(new Set());
    add.reset();
    onClose();
  };
  return (
    <ConfirmDialog
      open={open}
      wide
      title={`Add existing leads to “${listName}”`}
      confirmLabel={picked.size > 0 ? `Add ${plural(picked.size, 'lead')}` : 'Add selected'}
      tone="primary"
      busy={add.isPending}
      confirmDisabled={picked.size === 0}
      error={add.isError ? errorText(add.error) : null}
      onConfirm={() => {
        add.mutate({ kind: 'ids', ids: [...picked] });
      }}
      onClose={close}
    >
      <div className="field">
        <label htmlFor={searchId}>Search your leads</label>
        <span className="input-icon">
          <SearchIcon aria-hidden />
          <input
            id={searchId}
            type="search"
            className="input"
            placeholder="Name, address, company or title"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        </span>
      </div>
      {found.isPending ? (
        <SkeletonRows rows={4} label="Searching leads" />
      ) : found.isError ? (
        <ErrorNotice error={found.error} onRetry={() => void found.refetch()} />
      ) : rows.length === 0 ? (
        <p className="faint">No leads match.</p>
      ) : (
        <ul className="pick-list pick-list--leads" aria-busy={found.isFetching}>
          {rows.map((lead) => {
            const member = lead.lists.includes(listName);
            return (
              <li key={lead.id}>
                <label className="check pick-list__lead">
                  <input
                    type="checkbox"
                    disabled={member}
                    checked={member || picked.has(lead.id)}
                    onChange={() => {
                      const next = new Set(picked);
                      if (next.has(lead.id)) next.delete(lead.id);
                      else next.add(lead.id);
                      setPicked(next);
                    }}
                  />
                  <LeadAvatar name={lead.name ?? lead.email} size="sm" />
                  <span className="cell-stack">
                    <span className="cell-name">{lead.name ?? lead.email}</span>
                    <span className="cell-sub cell-mono">{lead.email}</span>
                  </span>
                </label>
                {member ? (
                  <span className="faint">On the list</span>
                ) : lead.company ? (
                  <span className="faint">{lead.company}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {found.data && found.data.total > rows.length ? (
        <p className="faint">
          Showing {n(rows.length)} of {n(found.data.total)}. Search to narrow, or{' '}
          <button
            type="button"
            className="link-button"
            disabled={add.isPending}
            onClick={() => {
              add.mutate({ kind: 'filter', filter: term ? { search: term } : {} });
            }}
          >
            add all {n(found.data.total)} matching leads
          </button>
          .
        </p>
      ) : null}
    </ConfirmDialog>
  );
}
