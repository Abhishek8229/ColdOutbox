import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { AddressCheckResponse, SuppressionReasonValue } from '@coldoutbox/contracts';
import { addDoNotContact, checkAddress, getDoNotContact, getProtection } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import { Badge, n, plural } from '../components/leads.tsx';
import { EventList, HoldList, SUPPRESSION_REASON_TEXT } from '../components/protection.tsx';

export const protectionKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'protection'] as const;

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
  const overview = useQuery({ queryKey: protectionKey(workspace.id), queryFn: () => getProtection(workspace.id) });
  const refresh = () => client.invalidateQueries({ queryKey: protectionKey(workspace.id) });

  const data = overview.data;
  const active = data?.holds.filter((h) => !h.releasedAt) ?? [];
  const released = data?.holds.filter((h) => h.releasedAt) ?? [];
  const total = Object.values(data?.doNotContact ?? {}).reduce((a, b) => a + b, 0);

  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Protection</h1>
        <p className="lead">
          Who must never be contacted, who is on hold and why, and what the mailboxes reported. These records belong to
          the whole workspace. Archiving, restoring, deleting from a list, importing again or switching mailboxes never
          removes them. Nothing here sends anything.
        </p>
      </header>

      {overview.isPending ? (
        <SkeletonRows rows={4} label="Loading protection" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <>
          <dl className="tally" aria-label="Protection summary">
            <div className="tally__item" data-tone={total > 0 ? 'down' : undefined}>
              <dt>Do not contact</dt>
              <dd>{n(total)}</dd>
            </div>
            {(Object.keys(SUPPRESSION_REASON_TEXT) as SuppressionReasonValue[]).map((r) => (
              <div key={r} className="tally__item">
                <dt>{SUPPRESSION_REASON_TEXT[r].label}</dt>
                <dd>{n(data?.doNotContact[r] ?? 0)}</dd>
              </div>
            ))}
            <div className="tally__item">
              <dt>Active holds</dt>
              <dd>{n(active.filter((h) => h.applies).length)}</dd>
            </div>
          </dl>
          <p className="faint">
            Archived leads keep every block and hold. See them in the{' '}
            <Link to={`/w/${workspace.id}/recycle-bin`}>recycle bin</Link>.
          </p>

          <AddressTool
            workspaceId={workspace.id}
            canSuppress={workspace.permissions.includes('leads.suppress')}
            onChanged={() => void refresh()}
          />

          <DoNotContactList workspaceId={workspace.id} />

          <section className="card" aria-labelledby="holds-title">
            <div className="card__head">
              <h2 id="holds-title" className="card__title">
                Holds on people and companies
              </h2>
              <p className="readout">{plural(active.length, 'active hold')}</p>
            </div>
            <p className="faint">
              A hold keeps reminders and new outreach from going out until a person resolves the reason: a delayed or
              unclear delivery, an out-of-office reply, a possible stop request or a company held by hand. Sending holds
              on mailboxes and domains are under Deliverability.
            </p>
            <HoldList
              workspaceId={workspace.id}
              holds={active}
              onChanged={() => void refresh()}
              label="Active holds"
              empty="No one is on hold."
            />
            {released.length > 0 ? (
              <details>
                <summary>Recently released ({n(released.length)})</summary>
                <HoldList
                  workspaceId={workspace.id}
                  holds={released}
                  onChanged={() => void refresh()}
                  label="Released holds"
                  empty=""
                />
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
              Delivery reports, out-of-office and other automatic replies found in connected mailboxes. Automatic
              replies are never counted as human replies.
            </p>
            <EventList
              workspaceId={workspace.id}
              events={data?.events ?? []}
              label="Recipient history"
              empty="Nothing recorded yet. Entries appear as mailboxes sync."
            />
          </section>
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
  const [email, setEmail] = useState('');
  const [touched, setTouched] = useState(false);
  const [reason, setReason] = useState<'manual' | 'recipient_request'>('manual');
  const [note, setNote] = useState('');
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
      onChanged();
      await client.invalidateQueries({ queryKey: [...workspaceKey(workspaceId), 'do-not-contact'] });
    },
  });
  const error = check.isError ? check.error : add.isError ? add.error : null;
  return (
    <section className="card" aria-labelledby="address-title">
      <div className="card__head">
        <h2 id="address-title" className="card__title">
          Check or block an address
        </h2>
      </div>
      <p className="faint">
        Any address can be blocked, even one that is not a lead yet: a later import or hand-added lead with it is then
        blocked from the start. Only a one-way fingerprint of the address is stored.
      </p>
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
          <input
            id={emailId}
            className="input"
            type="email"
            autoComplete="off"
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
          <FieldError id={`${emailId}-error`} message={missing ? 'Enter the address to check or block.' : null} />
        </div>
        {canSuppress ? (
          <div className="form-row">
            <div className="field">
              <label htmlFor={reasonId}>Why block it</label>
              <select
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
        ) : null}
        <div className="actions">
          <button type="submit" className="btn btn--secondary" disabled={!isFilled(email) || check.isPending}>
            {check.isPending ? 'Checking…' : 'Check'}
          </button>
          {canSuppress ? (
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
          ) : null}
        </div>
      </form>
      {error ? <p className="notice notice--error">{errorText(error)}</p> : null}
      {result ? (
        <div
          className={`notice ${result.blocked ? 'notice--error' : result.valid ? 'notice--ok' : 'notice--warn'}`}
          role="status"
        >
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
      ) : null}
    </section>
  );
}

function DoNotContactList({ workspaceId }: { workspaceId: string }) {
  const [params, setParams] = useSearchParams();
  const searchId = useId();
  const stateId = useId();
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
  const update = (next: Record<string, string | null>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    if (!('page' in next)) p.delete('page');
    setParams(p, { replace: true });
  };
  return (
    <section className="card" aria-labelledby="dnc-title">
      <div className="card__head">
        <h2 id="dnc-title" className="card__title">
          Do-not-contact list
        </h2>
        <p className="readout">{list.data ? plural(list.data.total, 'entry', 'entries') : null}</p>
      </div>
      <form
        className="filters-row"
        onSubmit={(e) => {
          e.preventDefault();
          update({ q: search.trim() || null });
        }}
      >
        <div className="field">
          <label htmlFor={stateId}>Show</label>
          <select
            id={stateId}
            className="select select--compact"
            value={state}
            onChange={(e) => {
              update({ dnc: e.target.value === 'withdrawn' ? 'withdrawn' : null });
            }}
          >
            <option value="active">Active entries</option>
            <option value="withdrawn">Withdrawn entries</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor={reasonId}>Reason</label>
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
        </div>
        <div className="field">
          <label htmlFor={searchId}>Lead name, address or company</label>
          <input
            id={searchId}
            className="input"
            type="search"
            value={search}
            maxLength={200}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        </div>
        <button type="submit" className="btn btn--secondary btn--small">
          Search
        </button>
      </form>
      {list.isPending ? (
        <SkeletonRows rows={3} label="Loading the list" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.rows.length === 0 ? (
        <p className="faint">
          {q || reason
            ? 'No entries match.'
            : state === 'active'
              ? 'Nobody is on the list.'
              : 'No entry was ever withdrawn.'}
        </p>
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
                      <Badge tone={r.reason === 'manual' ? 'warn' : 'down'}>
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
