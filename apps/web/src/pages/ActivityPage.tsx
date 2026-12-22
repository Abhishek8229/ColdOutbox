import { useInfiniteQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { ActivityEntry } from '@coldoutbox/contracts';
import { ApiError, getActivity } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, formatDateTime, useDocumentTitle } from '../components/common.tsx';

const SUBJECT_LABELS: Record<ActivityEntry['subjectType'], string> = {
  workspace: 'Workspace',
  invitation: 'Invitation',
  member: 'Member',
  import: 'Import',
  lead: 'Lead',
  leads: 'Leads',
  tag: 'Tag',
  source: 'Source',
  list: 'List',
  stage: 'Stage',
  view: 'Saved view',
  mailbox: 'Mailbox',
  conversation: 'Conversation',
  hold: 'Hold',
  company: 'Company',
  domain: 'Sending domain',
  integration: 'Integration',
  campaign: 'Campaign',
};

export const activityKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'activity'] as const;

/** The workspace activity history (1.57). Owners and operators only; the server enforces it. */
export function ActivityPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Activity · ${workspace.name}`);
  const history = useInfiniteQuery({
    queryKey: activityKey(workspace.id),
    queryFn: ({ pageParam }) => getActivity(workspace.id, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: 30_000,
  });
  const entries = history.data?.pages.flatMap((page) => page.entries) ?? [];
  const forbidden = history.error instanceof ApiError && history.error.status === 403;
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const ids = useId();

  const term = q.trim().toLowerCase();
  const shown = entries.filter(
    (e) =>
      (!kind || e.subjectType === kind) &&
      (!term || `${e.actionLabel} ${e.actor} ${e.reason} ${e.subjectLabel}`.toLowerCase().includes(term)),
  );
  const kinds = [...new Set(entries.map((e) => e.subjectType))];

  return (
    <div className="stack">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Activity</h1>
          <p className="tool-head__lead">
            Every change to this workspace, newest first: who, when, why and the request ID to quote when asking for
            help. Addresses, links and message content are never recorded here.
          </p>
        </div>
      </header>

      {!forbidden && entries.length > 0 ? (
        <div className="toolbar">
          <div className="toolbar__search">
            <label htmlFor={`${ids}-q`} className="visually-hidden">
              Filter the activity shown
            </label>
            <input
              id={`${ids}-q`}
              type="search"
              className="input"
              placeholder="Filter by action, person or record"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
              }}
            />
          </div>
          <label htmlFor={`${ids}-kind`} className="visually-hidden">
            Record type
          </label>
          <select
            id={`${ids}-kind`}
            className="select"
            value={kind}
            onChange={(e) => {
              setKind(e.target.value);
            }}
          >
            <option value="">Every record type</option>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {SUBJECT_LABELS[k]}
              </option>
            ))}
          </select>
          <span className="toolbar__spacer" />
          <p className="readout" role="status">
            {term || kind
              ? `${String(shown.length)} of ${String(entries.length)} loaded`
              : `${String(entries.length)} loaded`}
          </p>
        </div>
      ) : null}

      {history.isPending ? (
        <SkeletonRows rows={4} label="Loading activity" />
      ) : forbidden ? (
        <p className="notice notice--warn" role="alert">
          Your role in this workspace does not include the activity history. Owners and operators can see it.
        </p>
      ) : history.isError && !history.data ? (
        <ErrorNotice error={history.error} onRetry={() => void history.refetch()} />
      ) : entries.length === 0 ? (
        <section className="empty-state" aria-label="No activity">
          <p>Nothing has happened in this workspace yet.</p>
        </section>
      ) : (
        <ol className="history" aria-label="Activity, newest first">
          {shown.map((entry) => (
            <li key={entry.id} className="history__item">
              <div className="history__when">
                <time dateTime={entry.occurredAt}>{formatDateTime(entry.occurredAt)}</time>
              </div>
              <div className="history__what">
                <p className="history__action">
                  <strong>{entry.actionLabel}</strong>
                  <span className="history__by"> by {entry.actor}</span>
                </p>
                <p className="history__reason">{entry.reason}</p>
                <dl className="history__facts">
                  <div>
                    <dt>{SUBJECT_LABELS[entry.subjectType]}</dt>
                    <dd>{entry.subjectLabel}</dd>
                  </div>
                  <div>
                    <dt>Request ID</dt>
                    <dd className="readout">{entry.correlationId}</dd>
                  </div>
                </dl>
              </div>
            </li>
          ))}
          {shown.length === 0 ? <li className="history__item history__item--empty">Nothing loaded matches.</li> : null}
        </ol>
      )}
      {history.hasNextPage ? (
        <button
          type="button"
          className="btn btn--secondary"
          disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}
        >
          {history.isFetchingNextPage ? 'Loading.' : 'Show older activity'}
        </button>
      ) : null}
      {history.isFetchNextPageError ? (
        <ErrorNotice error={history.error} onRetry={() => void history.fetchNextPage()} />
      ) : null}
    </div>
  );
}
