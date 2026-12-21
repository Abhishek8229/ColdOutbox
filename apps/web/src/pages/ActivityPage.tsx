import { useInfiniteQuery } from '@tanstack/react-query';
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

  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Activity</h1>
        <p className="lead">
          Every change to this workspace, newest first: who did it, when, why, what it affected and the request ID to
          quote when asking for help. Addresses, links and message content are never recorded here.
        </p>
      </header>

      <section className="card" aria-labelledby="history-title">
        <div className="card__head">
          <h2 id="history-title" className="card__title">
            History
          </h2>
          {history.data ? <p className="readout">{entries.length} shown</p> : null}
        </div>
        {history.isPending ? (
          <SkeletonRows rows={4} label="Loading activity" />
        ) : forbidden ? (
          <p className="notice notice--warn" role="alert">
            Your role in this workspace does not include the activity history. Owners and operators can see it.
          </p>
        ) : history.isError && !history.data ? (
          <ErrorNotice error={history.error} onRetry={() => void history.refetch()} />
        ) : entries.length === 0 ? (
          <p className="tile__text">Nothing has happened in this workspace yet.</p>
        ) : (
          <ol className="history" aria-label="Activity, newest first">
            {entries.map((entry) => (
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
          </ol>
        )}
        {history.hasNextPage ? (
          <button
            type="button"
            className="btn btn--secondary"
            disabled={history.isFetchingNextPage}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetchingNextPage ? 'Loading…' : 'Show older activity'}
          </button>
        ) : null}
        {history.isFetchNextPageError ? (
          <ErrorNotice error={history.error} onRetry={() => void history.fetchNextPage()} />
        ) : null}
      </section>
    </div>
  );
}
