import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { CompanyDetail } from '@coldoutbox/contracts';
import { PRIOR_STATE_LABELS } from '@coldoutbox/core';
import { getCompanies, getCompany, holdCompany } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import {
  BackIcon,
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  CompanyIcon,
  ConversationIcon,
  ImportIcon,
  LeadsIcon,
  ProtectionIcon,
  ShieldIcon,
} from '../components/icons.ts';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import {
  ErrorNotice,
  SkeletonRows,
  errorText,
  formatDate,
  formatDateTime,
  useDocumentTitle,
} from '../components/common.tsx';
import { isFilled } from '../components/fields.tsx';
import { Badge, n, plural } from '../components/leads.tsx';
import { EventList, HoldList, RequiredNote } from '../components/protection.tsx';

const companiesKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'companies'] as const;

const displayKey = (key: string) => (key.startsWith('name:') ? key.slice(5) : key);
const day = (value: string) => formatDate(`${value}T12:00:00Z`);

/**
 * Company profiles (1.31): leads grouped by company, with earlier outreach,
 * the conversations you may read and the holds that apply, so colleagues are
 * reviewed together before anyone else at the company is chosen.
 */
export function CompaniesPage() {
  const [params] = useSearchParams();
  const key = params.get('key');
  return key ? <CompanyProfile companyKey={key} /> : <CompanyList />;
}

function CompanyList() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Companies · ${workspace.name}`);
  const [params, setParams] = useSearchParams();
  const searchId = useId();
  const q = params.get('q') ?? '';
  const held = params.get('held') === '1';
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1);
  const [search, setSearch] = useState(q);
  const [followed, setFollowed] = useState(q);
  const canImport = workspace.permissions.includes('leads.import');
  const list = useQuery({
    queryKey: [...companiesKey(workspace.id), q, held, page],
    queryFn: () => getCompanies(workspace.id, { q, held, page }),
    placeholderData: keepPreviousData,
  });
  const update = useCallback(
    (next: Record<string, string | null>) => {
      setParams(
        (current) => {
          const p = new URLSearchParams(current);
          for (const [k, v] of Object.entries(next)) {
            if (v) p.set(k, v);
            else p.delete(k);
          }
          if (!('page' in next)) p.delete('page');
          return p;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  // Follow the address when Back or a tab changes the search.
  if (q !== followed) {
    setFollowed(q);
    setSearch(q);
  }
  // Search as you type, after a short pause; Enter applies it at once.
  useEffect(() => {
    if (search.trim() === q) return;
    const timer = setTimeout(() => {
      update({ q: search.trim() || null });
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [search, q, update]);
  const data = list.data;
  const filtered = q !== '' || held;
  return (
    <div className="lists-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Companies</h1>
          <p className="tool-head__lead">Leads grouped by company domain, or by name for public mail addresses.</p>
        </div>
        {canImport ? (
          <div className="actions">
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              <ImportIcon aria-hidden />
              Import leads
            </Link>
          </div>
        ) : null}
      </header>
      <div className="view-tabs" role="group" aria-label="Company views">
        <button
          type="button"
          className="tab"
          aria-pressed={!held}
          onClick={() => {
            update({ held: null });
          }}
        >
          <CompanyIcon aria-hidden />
          All companies
          {data && !held ? <span className="tab__count">{n(data.total)}</span> : null}
        </button>
        <button
          type="button"
          className="tab"
          aria-pressed={held}
          onClick={() => {
            update({ held: '1' });
          }}
        >
          <ProtectionIcon aria-hidden />
          With holds
          {data && held ? <span className="tab__count">{n(data.total)}</span> : null}
        </button>
      </div>
      <form
        className="toolbar"
        role="search"
        aria-label="Companies"
        onSubmit={(e) => {
          e.preventDefault();
          update({ q: search.trim() || null });
        }}
      >
        <div className="toolbar__search">
          <label htmlFor={searchId} className="visually-hidden">
            Company name or domain
          </label>
          <input
            id={searchId}
            className="input"
            type="search"
            placeholder="Search companies"
            value={search}
            maxLength={200}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        </div>
        {data && filtered ? (
          <p className="faint toolbar__count" aria-live="polite">
            {plural(data.total, 'company', 'companies')}
          </p>
        ) : null}
      </form>
      {list.isPending ? (
        <SkeletonRows rows={5} label="Loading companies" />
      ) : list.isError && !data ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : !data ? null : data.rows.length === 0 ? (
        <section className="empty-state leads-empty" aria-labelledby="no-companies">
          <span className="empty-tile" aria-hidden="true">
            <CompanyIcon />
          </span>
          <h2 id="no-companies">{filtered ? 'No company matches.' : 'No companies yet.'}</h2>
          <p>
            {filtered
              ? 'Try another name or domain, or show every company.'
              : 'Companies come from your leads’ company domains and names. Import or add leads first.'}
          </p>
          {filtered ? (
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                setSearch('');
                update({ q: null, held: null });
              }}
            >
              Show every company
            </button>
          ) : canImport ? (
            <Link className="btn btn--primary" to={`/w/${workspace.id}/imports/new`}>
              <ImportIcon aria-hidden />
              Import leads
            </Link>
          ) : null}
        </section>
      ) : (
        <>
          {data.noMailAccess ? (
            <p className="faint">You cannot read any connected mailbox, so conversation counts are not shown.</p>
          ) : null}
          <div
            className="table-scroll"
            role="region"
            aria-label="Companies"
            tabIndex={0}
            aria-busy={list.isFetching || undefined}
          >
            <table className="grid grid--companies">
              <thead>
                <tr>
                  {th(CompanyIcon, 'Company')}
                  {th(LeadsIcon, 'Contacts', 'num')}
                  {th(ClockIcon, 'Contacted before', 'num')}
                  {th(ConversationIcon, 'Conversations', 'num')}
                  {th(ShieldIcon, 'Protection')}
                  {th(CalendarIcon, 'Last contact')}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((c) => {
                  const label = c.name ?? displayKey(c.key);
                  return (
                    <tr key={c.key}>
                      <th scope="row" data-label="Company">
                        <span className="company-cell">
                          <span className="company-badge" data-tint={tintOf(label)} aria-hidden="true">
                            {label.trim().charAt(0).toUpperCase()}
                          </span>
                          <span className="cell-stack">
                            <Link className="cell-link" to={`?key=${encodeURIComponent(c.key)}`}>
                              {label}
                            </Link>
                            {c.domain && c.name ? <span className="cell-sub cell-mono">{c.domain}</span> : null}
                          </span>
                        </span>
                      </th>
                      <td data-label="Contacts" className="num">
                        {n(c.contacts)}
                        {c.archived > 0 ? <span className="cell-sub">+{n(c.archived)} archived</span> : null}
                      </td>
                      <td data-label="Contacted before" className="num">
                        {n(c.contactedBefore)}
                      </td>
                      <td data-label="Conversations" className="num">
                        {data.noMailAccess ? '—' : n(c.conversations)}
                      </td>
                      <td data-label="Protection">
                        <span className="badges">
                          {c.companyHolds > 0 ? <Badge tone="warn">Company on hold</Badge> : null}
                          {c.heldContacts > 0 ? (
                            <Badge tone="warn">{plural(c.heldContacts, 'person', 'people')} on hold</Badge>
                          ) : null}
                          {c.doNotContact > 0 ? <Badge tone="down">{n(c.doNotContact)} do not contact</Badge> : null}
                          {c.companyHolds + c.heldContacts + c.doNotContact === 0 ? (
                            <span className="faint">None</span>
                          ) : null}
                        </span>
                      </td>
                      <td data-label="Last contact">
                        {c.lastContactOn ? day(c.lastContactOn) : <span className="faint">—</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {data.pageCount > 1 ? (
            <nav className="pager" aria-label="Company pages">
              <p className="readout">
                Page {n(data.page)} of {n(data.pageCount)}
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
                  <ChevronLeftIcon aria-hidden />
                  Previous
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={page >= data.pageCount}
                  onClick={() => {
                    update({ page: String(page + 1) });
                  }}
                >
                  Next
                  <ChevronRightIcon aria-hidden />
                </button>
              </div>
            </nav>
          ) : null}
        </>
      )}
    </div>
  );
}

const th = (Icon: typeof CompanyIcon, label: string, className?: string) => (
  <th scope="col" className={className}>
    <span className="th-label">
      <Icon aria-hidden />
      {label}
    </span>
  </th>
);

/** A steady tint per company, from its name, so the same company keeps its colour. */
function tintOf(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 5;
  return String(h);
}

function CompanyProfile({ companyKey }: { companyKey: string }) {
  const { workspace } = useWorkspaceOutlet();
  const client = useQueryClient();
  const queryKey = [...companiesKey(workspace.id), 'detail', companyKey];
  const company = useQuery({ queryKey, queryFn: () => getCompany(workspace.id, companyKey) });
  const title = company.data?.name ?? displayKey(companyKey);
  useDocumentTitle(`${title} · Companies`);
  const refresh = () => client.invalidateQueries({ queryKey: companiesKey(workspace.id) });
  const d = company.data;
  const active = d?.holds.filter((h) => !h.releasedAt) ?? [];
  const released = d?.holds.filter((h) => h.releasedAt) ?? [];
  const trackerFilter = d?.domain ?? d?.name ?? displayKey(companyKey);
  return (
    <div className="stack">
      <p>
        <Link className="back-link" to={`/w/${workspace.id}/companies`}>
          <BackIcon aria-hidden />
          All companies
        </Link>
      </p>
      <header className="page-head company-head">
        <span className="company-badge company-badge--lg" data-tint={tintOf(title)} aria-hidden="true">
          {title.trim().charAt(0).toUpperCase()}
        </span>
        <div>
          <h1>{title}</h1>
          {d?.domain && d.name ? <p className="lead cell-mono">{d.domain}</p> : null}
        </div>
      </header>
      {company.isPending ? (
        <SkeletonRows rows={5} label="Loading the company" />
      ) : company.isError ? (
        <ErrorNotice error={company.error} onRetry={() => void company.refetch()} />
      ) : d ? (
        <>
          <div className="actions">
            <Link
              className="btn btn--secondary"
              to={`/w/${workspace.id}/leads?company=${encodeURIComponent(trackerFilter)}`}
            >
              Open in the lead tracker
            </Link>
            {d.canHold ? <HoldCompanyButton company={d} workspaceId={workspace.id} queryKey={queryKey} /> : null}
          </div>
          <section className="card" aria-labelledby="company-holds">
            <div className="card__head">
              <h2 id="company-holds" className="card__title">
                Holds that apply here
              </h2>
              <p className="readout">{plural(active.length, 'active hold')}</p>
            </div>
            <HoldList
              workspaceId={workspace.id}
              holds={active}
              onChanged={() => void refresh()}
              label="Active holds at this company"
              empty="No hold on this company or its people."
            />
            {released.length > 0 ? (
              <details>
                <summary>Released ({n(released.length)})</summary>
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
          <section className="card" aria-labelledby="company-people">
            <div className="card__head">
              <h2 id="company-people" className="card__title">
                People
              </h2>
              <p className="readout">{plural(d.contacts.length, 'lead')}</p>
            </div>
            <div className="table-scroll" role="region" aria-label="People at this company" tabIndex={0}>
              <table className="grid">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Stage</th>
                    <th scope="col">Before ColdOutbox</th>
                    <th scope="col">Conversations</th>
                    <th scope="col">Protection</th>
                  </tr>
                </thead>
                <tbody>
                  {d.contacts.map((c) => (
                    <tr key={c.id}>
                      <th scope="row" data-label="Name">
                        <Link className="cell-link" to={`/w/${workspace.id}/leads?lead=${c.id}`}>
                          {c.name ?? c.email}
                        </Link>
                        <span className="cell-sub">
                          {c.email}
                          {c.title ? ` · ${c.title}` : ''}
                        </span>
                      </th>
                      <td data-label="Stage">{c.stage ?? <span className="faint">-</span>}</td>
                      <td data-label="Before ColdOutbox">
                        {(PRIOR_STATE_LABELS as Record<string, string | undefined>)[c.priorState] ?? c.priorState}
                        {c.priorLastContactOn ? (
                          <span className="cell-sub">last {day(c.priorLastContactOn)}</span>
                        ) : null}
                      </td>
                      <td data-label="Conversations">
                        {d.noMailAccess ? (
                          <span className="faint">No access</span>
                        ) : c.conversations > 0 ? (
                          <>
                            {n(c.conversations)}
                            {c.lastMessageAt ? (
                              <span className="cell-sub">latest {formatDateTime(c.lastMessageAt)}</span>
                            ) : null}
                          </>
                        ) : (
                          <span className="faint">None</span>
                        )}
                      </td>
                      <td data-label="Protection">
                        <span className="badges">
                          {c.suppressed ? <Badge tone="down">Do not contact</Badge> : null}
                          {c.held ? <Badge tone="warn">On hold</Badge> : null}
                          {c.archived ? <Badge tone="muted">Archived</Badge> : null}
                          {!c.suppressed && !c.held && !c.archived ? <span className="faint">None</span> : null}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section className="card" aria-labelledby="company-conversations">
            <div className="card__head">
              <h2 id="company-conversations" className="card__title">
                Conversations
              </h2>
            </div>
            {d.noMailAccess ? (
              <p className="faint">You cannot read any connected mailbox, so conversations are not shown.</p>
            ) : d.conversations.length === 0 ? (
              <p className="faint">No conversation with anyone here in the mailboxes you can read.</p>
            ) : (
              <ul className="plain-list lead-conversations">
                {d.conversations.map((c) => (
                  <li key={c.id}>
                    <Link to={`/w/${workspace.id}/inbox?c=${c.id}`}>{c.subject || '(no subject)'}</Link>{' '}
                    <span className="faint">
                      · {c.leadNames.join(', ')} · {plural(c.messageCount, 'message')} · {c.mailboxEmail}
                      {c.lastMessageAt ? ` · latest ${formatDateTime(c.lastMessageAt)}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="card" aria-labelledby="company-history">
            <div className="card__head">
              <h2 id="company-history" className="card__title">
                Recipient history from mail
              </h2>
            </div>
            <EventList
              workspaceId={workspace.id}
              events={d.events}
              label="Recipient history at this company"
              empty="No delivery reports or automatic replies from anyone here."
            />
          </section>
        </>
      ) : null}
    </div>
  );
}

function HoldCompanyButton({
  company,
  workspaceId,
  queryKey,
}: {
  company: CompanyDetail;
  workspaceId: string;
  queryKey: readonly unknown[];
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const hold = useMutation({
    mutationFn: () => holdCompany(workspaceId, company.key, note),
    onSuccess: async (next) => {
      client.setQueryData(queryKey, next);
      setOpen(false);
      setNote('');
      await client.invalidateQueries({ queryKey: companiesKey(workspaceId) });
    },
  });
  const already = company.holds.some((h) => h.scope === 'company' && h.reason === 'manual' && !h.releasedAt);
  return (
    <>
      <button
        type="button"
        className="btn btn--secondary"
        disabled={already}
        onClick={() => {
          hold.reset();
          setOpen(true);
        }}
      >
        {already ? 'Company on hold' : 'Hold this company'}
      </button>
      <ConfirmDialog
        open={open}
        title={`Hold ${company.name ?? displayKey(company.key)}?`}
        confirmLabel="Hold company"
        tone="primary"
        busy={hold.isPending}
        confirmDisabled={!isFilled(note)}
        error={hold.isError ? errorText(hold.error) : null}
        onConfirm={() => {
          hold.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <p>
          No one at this company is contacted while the hold lasts, including people added later. Use it while a
          conversation with one person is open, or when the company asked you to stop.
        </p>
        <RequiredNote label="Why hold this company?" value={note} onChange={setNote} />
      </ConfirmDialog>
    </>
  );
}
