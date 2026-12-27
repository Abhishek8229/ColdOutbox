import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import type { ManualRecipientList } from '@coldoutbox/contracts';
import { addManualRecipientLead, getManualRecipients } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { BackIcon, SearchIcon } from '../components/icons.ts';
import { plural } from '../components/leads.tsx';

/**
 * Manually saved leads: everyone a Compose email was accepted for by the provider, one row per address.
 * A separate, plain list: nobody here is added to the regular Leads unless a person chooses to, and a
 * regular lead with the same address is linked, never copied.
 */

type Recipient = ManualRecipientList['recipients'][number];

export function ManualLeadsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle('Manually saved leads');
  const client = useQueryClient();
  const searchId = useId();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(search.trim());
    }, 300);
    return () => {
      clearTimeout(t);
    };
  }, [search]);
  const key = [...workspaceKey(workspace.id), 'manual-recipients', q] as const;
  const list = useQuery({
    queryKey: key,
    queryFn: () => getManualRecipients(workspace.id, q),
    placeholderData: (previous) => previous,
  });
  const [added, setAdded] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: (r: Recipient) => addManualRecipientLead(workspace.id, r.email),
    onSuccess: async (_lead, r) => {
      setAdded(r.email);
      await client.invalidateQueries({ queryKey: [...workspaceKey(workspace.id), 'manual-recipients'] });
    },
  });
  const base = `/w/${workspace.id}`;
  if (!workspace.permissions.includes('leads.view'))
    return <p className="notice">Your role cannot see leads in this workspace.</p>;
  const data = list.data;
  return (
    <div className="stack manual-leads">
      <header className="tool-head">
        <div>
          <Link className="back-link" to={`${base}/leads`}>
            <BackIcon aria-hidden /> Leads
          </Link>
          <h1 className="tool-head__title">Manually saved leads</h1>
          <p className="tool-head__lead">
            People you emailed from Compose, saved once the provider accepted the email. They are not in your regular
            Leads unless you add them.
          </p>
        </div>
      </header>
      <div className="manual-leads__bar">
        <div className="manual-leads__search">
          <SearchIcon aria-hidden />
          <label htmlFor={searchId} className="visually-hidden">
            Search by name or email
          </label>
          <input
            id={searchId}
            className="input"
            type="search"
            placeholder="Search by name or email"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        </div>
        <p className="faint num" role="status">
          {data ? plural(data.total, 'recipient') : ''}
        </p>
      </div>
      {add.isError ? <p className="notice notice--error">{errorText(add.error)}</p> : null}
      {added && add.isSuccess ? (
        <p className="notice notice--ok" role="status">
          {added} was added to your regular Leads.
        </p>
      ) : null}
      {list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : !data ? (
        <SkeletonRows rows={4} label="Loading manually saved leads" />
      ) : data.recipients.length === 0 ? (
        <div className="empty-state">
          <h3>{q ? 'No one matches this search' : 'Nobody yet'}</h3>
          <p>
            {q
              ? 'Try another name or address.'
              : 'People appear here after an email you wrote in Compose is accepted by the provider.'}
          </p>
          {q ? null : (
            <Link className="btn btn--secondary btn--small" to={`${base}/compose`}>
              Open Compose
            </Link>
          )}
        </div>
      ) : (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Manually saved leads">
          <table className="grid manual-leads__grid">
            <caption className="visually-hidden">People emailed from Compose, most recently contacted first</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Last contacted</th>
                <th scope="col">Last mailbox</th>
                <th scope="col">Reply</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.recipients.map((r) => (
                <tr key={r.email}>
                  <td data-label="Name">{r.name ?? <span className="faint">—</span>}</td>
                  <td data-label="Email" className="manual-leads__email">
                    {r.email}
                  </td>
                  <td data-label="Last contacted">
                    {formatDateTime(r.lastContactedAt)}
                    {r.emails > 1 ? <span className="faint"> · {plural(r.emails, 'email')}</span> : null}
                  </td>
                  <td data-label="Last mailbox">{r.lastMailbox}</td>
                  <td data-label="Reply">
                    {r.repliedAt ? (
                      <span className="badge" data-tone="ok">
                        Replied {formatDateTime(r.repliedAt)}
                      </span>
                    ) : (
                      <span className="badge" data-tone="muted">
                        No reply
                      </span>
                    )}
                  </td>
                  <td className="manual-leads__actions">
                    {r.conversationId ? (
                      <Link className="btn btn--ghost btn--small" to={`${base}/inbox?c=${r.conversationId}`}>
                        View conversation
                      </Link>
                    ) : null}
                    {r.leadId ? (
                      <Link className="btn btn--ghost btn--small" to={`${base}/leads?lead=${r.leadId}`}>
                        In Leads
                      </Link>
                    ) : data.can.addLead ? (
                      <button
                        type="button"
                        className="btn btn--secondary btn--small"
                        disabled={add.isPending}
                        onClick={() => {
                          add.mutate(r);
                        }}
                      >
                        Add to Leads
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
