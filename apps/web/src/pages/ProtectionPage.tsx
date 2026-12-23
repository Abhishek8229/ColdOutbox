import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { AddressCheckResponse, SuppressionReasonValue } from '@coldoutbox/contracts';
import { addDoNotContact, checkAddress, getDoNotContact, getProtection } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import {
  BanIcon,
  CircleCheckIcon,
  FileXIcon,
  HandIcon,
  MailXIcon,
  ShieldBanIcon,
  UserXIcon,
} from '../components/icons.ts';
import { Badge, n, plural } from '../components/leads.tsx';
import {
  EmptyArt,
  EventList,
  HoldList,
  StatTiles,
  SUPPRESSION_REASON_TEXT,
  type StatTile,
} from '../components/protection.tsx';

export const protectionKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'protection'] as const;

const REASON_ICON: Record<SuppressionReasonValue, StatTile['icon']> = {
  manual: <HandIcon size={16} />,
  imported_refusal: <FileXIcon size={16} />,
  recipient_request: <UserXIcon size={16} />,
  delivery_failure: <MailXIcon size={16} />,
};

/** Sets or clears do-not-contact filters in the address bar; any change goes back to the first page. */
function useListParams() {
  const [params, setParams] = useSearchParams();
  const update = (next: Record<string, string | null>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    if (!('page' in next)) p.delete('page');
    setParams(p, { replace: true });
  };
  return { params, update };
}

/**
 * Recipient protection (1.14, 1.08, 1.54): the workspace-wide do-not-contact
 * list, holds on people and companies, and recipient history from mail.
 * Entries are kept by a one-way fingerprint of the address, apart from the
 * lead, so archiving, restoring, re-importing or changing mailboxes never
 * removes them.
 */
export function ProtectionPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Protection · ${workspace.name}`);
  const client = useQueryClient();
  const { params, update } = useListParams();
  const overview = useQuery({ queryKey: protectionKey(workspace.id), queryFn: () => getProtection(workspace.id) });
  const refresh = () => client.invalidateQueries({ queryKey: protectionKey(workspace.id) });

  const data = overview.data;
  const active = data?.holds.filter((h) => !h.releasedAt) ?? [];
  const released = data?.holds.filter((h) => h.releasedAt) ?? [];
  const total = Object.values(data?.doNotContact ?? {}).reduce((a, b) => a + b, 0);
  const reasonFilter = params.get('reason') ?? '';
  const holding = active.filter((h) => h.applies).length;

  return (
    <div className="stack prot-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Protection</h1>
          <p className="tool-head__lead">
            Who must never be contacted, who is on hold and why, and what mailboxes reported. Nothing here sends
            anything.
          </p>
        </div>
      </header>

      {overview.isPending ? (
        <SkeletonRows rows={4} label="Loading protection" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <>
          <StatTiles
            label="Protection summary"
            tiles={[
              {
                key: 'all',
                value: n(total),
                label: 'do not contact',
                tone: total > 0 ? 'down' : 'muted',
                icon: <ShieldBanIcon size={16} />,
                onSelect: () => {
                  update({ reason: null, dnc: null });
                },
                pressed: reasonFilter === '' && params.get('dnc') !== 'withdrawn',
              },
              ...(Object.keys(SUPPRESSION_REASON_TEXT) as SuppressionReasonValue[]).map((r) => ({
                key: r,
                value: n(data?.doNotContact[r] ?? 0),
                label: SUPPRESSION_REASON_TEXT[r].label,
                tone: 'muted' as const,
                icon: REASON_ICON[r],
                onSelect: () => {
                  update({ reason: reasonFilter === r ? null : r });
                },
                pressed: reasonFilter === r,
              })),
              {
                key: 'holds',
                value: n(holding),
                label: holding === 1 ? 'active hold' : 'active holds',
                tone: holding > 0 ? 'warn' : 'muted',
                icon: <HandIcon size={16} />,
              },
            ]}
          />

          <div className="prot-grid">
            <AddressTool
              workspaceId={workspace.id}
              canSuppress={workspace.permissions.includes('leads.suppress')}
              onChanged={() => void refresh()}
            />
            <DoNotContactList workspaceId={workspace.id} />
          </div>

          <div className="prot-split">
            <section className="card" aria-labelledby="holds-title">
              <div className="card__head">
                <h2 id="holds-title" className="card__title">
                  Holds on people and companies
                </h2>
                <p className="readout">{plural(active.length, 'active hold')}</p>
              </div>
              <p className="faint">
                A hold keeps reminders and new outreach from going out until a person resolves the reason. Holds on
                mailboxes and domains are under <Link to={`/w/${workspace.id}/deliverability`}>Deliverability</Link>.
              </p>
              <HoldList
                workspaceId={workspace.id}
                holds={active}
                onChanged={() => void refresh()}
                label="Active holds"
                empty="No one is on hold."
              />
              {released.length > 0 ? (
                <details className="disclosure">
                  <summary>Recently released ({n(released.length)})</summary>
                  <div className="disclosure__body">
                    <HoldList
                      workspaceId={workspace.id}
                      holds={released}
                      onChanged={() => void refresh()}
                      label="Released holds"
                      empty=""
                    />
                  </div>
                </details>
              ) : null}
            </section>

            <section className="card" aria-labelledby="history-title">
              <div className="card__head">
                <h2 id="history-title" className="card__title">
                  Recipient history from mail
                </h2>
                <p className="readout">Latest {n(data?.events.length ?? 0)}</p>
              </div>
              <p className="faint">
                Delivery reports and automatic replies found in connected mailboxes. Automatic replies never count as
                human replies.
              </p>
              <EventList
                workspaceId={workspace.id}
                events={data?.events ?? []}
                label="Recipient history"
                empty="Nothing recorded yet. Entries appear as mailboxes sync."
              />
            </section>
          </div>

          <details className="disclosure">
            <summary>How protection records are kept</summary>
            <div className="disclosure__body">
              <p className="faint">
                These records belong to the whole workspace. Archiving, restoring, deleting from a list, importing again
                or switching mailboxes never removes them. Only a one-way fingerprint of a blocked address is stored, so
                an address can be blocked before it is a lead. Archived leads keep every block and hold; see them in the{' '}
                <Link to={`/w/${workspace.id}/recycle-bin`}>recycle bin</Link>.
              </p>
            </div>
          </details>
        </>
      )}
    </div>
  );
}

function AddressTool({
  workspaceId,
  canSuppress,
  onChanged,
}: {
  workspaceId: string;
  canSuppress: boolean;
  onChanged: () => void;
}) {
  const client = useQueryClient();
  const emailId = useId();
  const noteId = useId();
  const reasonId = useId();
  const blockId = useId();
  const [email, setEmail] = useState('');
  const [touched, setTouched] = useState(false);
  const [reason, setReason] = useState<'manual' | 'recipient_request'>('manual');
  const [note, setNote] = useState('');
  const [blocking, setBlocking] = useState(false);
  const reasonRef = useRef<HTMLSelectElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const wasBlocking = useRef(false);
  useEffect(() => {
    // Opening moves focus into the form; closing returns it to the button that opened it.
    if (blocking) reasonRef.current?.focus({ preventScroll: true });
    else if (wasBlocking.current) openRef.current?.focus({ preventScroll: true });
    wasBlocking.current = blocking;
  }, [blocking]);
  const [result, setResult] = useState<AddressCheckResponse | null>(null);
  const missing = touched && !isFilled(email);
  const check = useMutation({
    mutationFn: () => checkAddress(workspaceId, email.trim()),
    onSuccess: setResult,
  });
  const add = useMutation({
    mutationFn: () =>
      addDoNotContact(workspaceId, { email: email.trim(), reason, ...(note.trim() ? { note: note.trim() } : {}) }),
    onSuccess: async (r) => {
      setResult(r);
      setNote('');
      setBlocking(false);
      onChanged();
      await client.invalidateQueries({ queryKey: [...workspaceKey(workspaceId), 'do-not-contact'] });
    },
  });
  const error = check.isError ? check.error : add.isError ? add.error : null;
  return (
    <section className="card prot-check" aria-labelledby="address-title">
      <div className="card__head">
        <h2 id="address-title" className="card__title">
          Check an address
        </h2>
      </div>
      <form
        className="stack stack--tight"
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (isFilled(email) && !check.isPending) check.mutate();
        }}
      >
        <div className="field">
          <RequiredLabel htmlFor={emailId}>Email address</RequiredLabel>
          <div className="prot-check__row">
            <span className="toolbar__search prot-check__search">
              <input
                id={emailId}
                className="input"
                type="email"
                autoComplete="off"
                placeholder="name@example.com"
                value={email}
                maxLength={320}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setResult(null);
                }}
                onBlur={() => {
                  setTouched(true);
                }}
                {...requiredInputProps({ invalid: missing, errorId: `${emailId}-error` })}
              />
            </span>
            <button type="submit" className="btn btn--secondary" disabled={!isFilled(email) || check.isPending}>
              {check.isPending ? 'Checking…' : 'Check'}
            </button>
          </div>
          <FieldError id={`${emailId}-error`} message={missing ? 'Enter the address to check or block.' : null} />
        </div>
      </form>

      {error ? <p className="notice notice--error">{errorText(error)}</p> : null}
      {result ? (
        <div
          className="prot-result"
          data-state={!result.valid ? 'invalid' : result.blocked ? 'blocked' : 'clear'}
          role="status"
        >
          <span className="prot-result__icon" aria-hidden="true">
            {result.blocked ? <BanIcon size={18} /> : <CircleCheckIcon size={18} />}
          </span>
          <div className="prot-result__body">
            {!result.valid ? (
              <p>That is not a complete email address.</p>
            ) : result.blocked ? (
              <p>
                {result.added ? 'Added. ' : ''}
                <strong>Blocked.</strong> {result.reason ? SUPPRESSION_REASON_TEXT[result.reason].label : ''}
                {result.since ? ` since ${formatDateTime(result.since)}` : ''}. No campaign can include it.
              </p>
            ) : (
              <p>Not on the do-not-contact list.</p>
            )}
            {result.valid ? (
              <p className="faint">
                {result.lead ? (
                  <>
                    Lead:{' '}
                    <Link to={`/w/${workspaceId}/leads?lead=${result.lead.id}`}>
                      {result.lead.name ?? result.lead.email}
                    </Link>
                    {result.lead.archived ? ' (archived)' : ''}.
                  </>
                ) : (
                  'Not a lead in this workspace.'
                )}{' '}
                {result.activeHolds > 0 ? `${plural(result.activeHolds, 'active hold')}.` : ''}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {canSuppress ? (
        <div className="prot-block" data-open={blocking}>
          <button
            ref={openRef}
            type="button"
            className="btn btn--ghost prot-block__open"
            aria-expanded={blocking}
            aria-controls={blockId}
            hidden={blocking}
            onClick={() => {
              setBlocking(true);
            }}
          >
            <ShieldBanIcon size={16} aria-hidden="true" />
            Block this address
          </button>
          <div className="prot-block__reveal" id={blockId} inert={!blocking} aria-hidden={!blocking}>
            <div className="prot-block__inner">
              <h3 className="subhead">Block this address</h3>
              <p className="faint">
                Any address can be blocked, even one that is not a lead yet. A later import or hand-added lead with it
                is blocked from the start.
              </p>
              <div className="form-row">
                <div className="field">
                  <label htmlFor={reasonId}>Why block it</label>
                  <select
                    ref={reasonRef}
                    id={reasonId}
                    className="select"
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value === 'recipient_request' ? 'recipient_request' : 'manual');
                    }}
                  >
                    <option value="manual">Do not contact (can be withdrawn by an owner)</option>
                    <option value="recipient_request">The person asked to stop (permanent)</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor={noteId}>Note (optional)</label>
                  <input
                    id={noteId}
                    className="input"
                    value={note}
                    maxLength={300}
                    onChange={(e) => {
                      setNote(e.target.value);
                    }}
                  />
                </div>
              </div>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn--danger"
                  disabled={!isFilled(email) || add.isPending}
                  onClick={() => {
                    setTouched(true);
                    if (isFilled(email)) add.mutate();
                  }}
                >
                  {add.isPending ? 'Adding…' : 'Add to do-not-contact list'}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary"
                  disabled={add.isPending}
                  onClick={() => {
                    setBlocking(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function DoNotContactList({ workspaceId }: { workspaceId: string }) {
  const { params, update } = useListParams();
  const searchId = useId();
  const reasonId = useId();
  const state = params.get('dnc') === 'withdrawn' ? 'withdrawn' : 'active';
  const reason = params.get('reason') ?? '';
  const q = params.get('q') ?? '';
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1);
  const [search, setSearch] = useState(q);
  const list = useQuery({
    queryKey: [...workspaceKey(workspaceId), 'do-not-contact', state, reason, q, page],
    queryFn: () => getDoNotContact(workspaceId, { state, ...(reason ? { reason } : {}), ...(q ? { q } : {}), page }),
  });
  return (
    <section className="card prot-list" aria-labelledby="dnc-title">
      <div className="card__head">
        <h2 id="dnc-title" className="card__title">
          Do-not-contact list
        </h2>
        <p className="readout">{list.data ? plural(list.data.total, 'entry', 'entries') : null}</p>
      </div>
      <div className="tabs prot-list__tabs" role="group" aria-label="Which entries">
        <button
          type="button"
          className="tab"
          aria-pressed={state === 'active'}
          onClick={() => {
            update({ dnc: null });
          }}
        >
          Active
        </button>
        <button
          type="button"
          className="tab"
          aria-pressed={state === 'withdrawn'}
          onClick={() => {
            update({ dnc: 'withdrawn' });
          }}
        >
          Withdrawn
        </button>
      </div>
      <form
        className="toolbar prot-list__toolbar"
        role="search"
        aria-label="Search the do-not-contact list"
        onSubmit={(e) => {
          e.preventDefault();
          update({ q: search.trim() || null });
        }}
      >
        <span className="toolbar__search prot-list__search">
          <label htmlFor={searchId} className="visually-hidden">
            Lead name, address or company
          </label>
          <input
            id={searchId}
            className="input"
            type="search"
            placeholder="Lead name, address or company"
            value={search}
            maxLength={200}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        </span>
        <label htmlFor={reasonId} className="visually-hidden">
          Reason
        </label>
        <select
          id={reasonId}
          className="select select--compact"
          value={reason}
          onChange={(e) => {
            update({ reason: e.target.value || null });
          }}
        >
          <option value="">Any reason</option>
          {(Object.keys(SUPPRESSION_REASON_TEXT) as SuppressionReasonValue[]).map((r) => (
            <option key={r} value={r}>
              {SUPPRESSION_REASON_TEXT[r].label}
            </option>
          ))}
        </select>
        <button type="submit" className="btn btn--secondary btn--small">
          Search
        </button>
        {q || reason ? (
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={() => {
              setSearch('');
              update({ q: null, reason: null });
            }}
          >
            Clear filters
          </button>
        ) : null}
      </form>
      {list.isPending ? (
        <SkeletonRows rows={3} label="Loading the list" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.rows.length === 0 ? (
        <div className="empty-state empty-state--art empty-state--inline">
          <EmptyArt kind={q || reason ? 'shield' : 'blocked'} />
          <p>
            {q || reason
              ? 'No entries match.'
              : state === 'active'
                ? 'Nobody is on the list.'
                : 'No entry was ever withdrawn.'}
          </p>
        </div>
      ) : (
        <>
          <div className="table-scroll" role="region" aria-label="Do-not-contact entries" tabIndex={0}>
            <table className="grid">
              <thead>
                <tr>
                  <th scope="col">Lead</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Added</th>
                  <th scope="col">Note</th>
                  {state === 'withdrawn' ? <th scope="col">Withdrawn</th> : null}
                </tr>
              </thead>
              <tbody>
                {list.data.rows.map((r) => (
                  <tr key={r.id}>
                    <td data-label="Lead">
                      {r.lead ? (
                        <>
                          <Link
                            className="cell-link"
                            to={`/w/${workspaceId}/leads?lead=${r.lead.id}${r.lead.archived ? '&view=archived' : ''}`}
                          >
                            {r.lead.name ?? r.lead.email}
                          </Link>
                          <span className="cell-sub">{r.lead.email}</span>
                          {r.lead.archived ? <Badge tone="muted">Archived</Badge> : null}
                        </>
                      ) : (
                        <span className="faint">Not a current lead (fingerprint only)</span>
                      )}
                    </td>
                    <td data-label="Reason">
                      <Badge
                        tone={r.reason === 'manual' ? 'warn' : 'down'}
                        title={SUPPRESSION_REASON_TEXT[r.reason].explanation}
                      >
                        {SUPPRESSION_REASON_TEXT[r.reason].label}
                      </Badge>
                      <span className="cell-sub">{SUPPRESSION_REASON_TEXT[r.reason].explanation}</span>
                    </td>
                    <td data-label="Added">
                      <time dateTime={r.createdAt}>{formatDateTime(r.createdAt)}</time>
                      <span className="cell-sub">
                        {r.createdBy
                          ? `by ${r.createdBy}`
                          : r.reason === 'delivery_failure'
                            ? 'from a delivery report'
                            : r.importFileName
                              ? `from ${r.importFileName}`
                              : ''}
                      </span>
                    </td>
                    <td data-label="Note">{r.note ?? <span className="faint">-</span>}</td>
                    {state === 'withdrawn' ? (
                      <td data-label="Withdrawn">
                        {r.withdrawnAt ? formatDateTime(r.withdrawnAt) : ''}
                        <span className="cell-sub">
                          {r.withdrawnBy ? `by ${r.withdrawnBy}` : ''}
                          {r.withdrawnNote ? `: “${r.withdrawnNote}”` : ''}
                        </span>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {list.data.pageCount > 1 ? (
            <nav className="pager" aria-label="Do-not-contact pages">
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
    </section>
  );
}
