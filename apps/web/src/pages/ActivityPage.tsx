import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import type { ActivityEntry } from '@coldoutbox/contracts';
import { ApiError, getActivity } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, formatDate, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import {
  CampaignIcon,
  CheckIcon,
  CompanyIcon,
  ConversationIcon,
  CopyIcon,
  FolderIcon,
  GlobeIcon,
  HandIcon,
  ImportIcon,
  LeadsIcon,
  ListIcon,
  MailboxIcon,
  PlugIcon,
  SaveViewIcon,
  SettingsIcon,
  TagIcon,
  TeamIcon,
  UserIcon,
  UserPlusIcon,
  WorkflowIcon,
} from '../components/icons.ts';

const SUBJECTS: Record<ActivityEntry['subjectType'], { label: string; icon: typeof UserIcon }> = {
  workspace: { label: 'Workspace', icon: SettingsIcon },
  invitation: { label: 'Invitation', icon: UserPlusIcon },
  member: { label: 'Member', icon: TeamIcon },
  import: { label: 'Import', icon: ImportIcon },
  lead: { label: 'Lead', icon: UserIcon },
  leads: { label: 'Leads', icon: LeadsIcon },
  tag: { label: 'Tag', icon: TagIcon },
  source: { label: 'Source', icon: FolderIcon },
  list: { label: 'List', icon: ListIcon },
  stage: { label: 'Stage', icon: WorkflowIcon },
  view: { label: 'Saved view', icon: SaveViewIcon },
  mailbox: { label: 'Mailbox', icon: MailboxIcon },
  conversation: { label: 'Conversation', icon: ConversationIcon },
  hold: { label: 'Hold', icon: HandIcon },
  company: { label: 'Company', icon: CompanyIcon },
  domain: { label: 'Sending domain', icon: GlobeIcon },
  integration: { label: 'Integration', icon: PlugIcon },
  campaign: { label: 'Campaign', icon: CampaignIcon },
};

export const activityKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'activity'] as const;

const dayKey = (iso: string) => new Date(iso).toDateString();
function dayLabel(iso: string): string {
  const day = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return 'Today';
  if (day.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return formatDate(iso);
}

/** True for a moment after the first rows arrive, so only the first load gets an entrance. */
function useFirstEntrance(ready: boolean): boolean {
  const [entering, setEntering] = useState(true);
  useEffect(() => {
    if (!ready) return;
    const t = window.setTimeout(() => {
      setEntering(false);
    }, 700);
    return () => {
      window.clearTimeout(t);
    };
  }, [ready]);
  return entering;
}

/** A request ID with a copy key. Falls back to selecting the text where the clipboard is unavailable. */
function RequestId({ value }: { value: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const ref = useRef<HTMLElement>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  return (
    <dd className="readout sec-copy">
      <code ref={ref}>{value}</code>
      <button
        type="button"
        className="sec-copy__key"
        data-state={state}
        onClick={() => {
          const done = (next: 'copied' | 'failed') => {
            setState(next);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => {
              setState('idle');
            }, 1600);
          };
          const select = () => {
            if (ref.current) window.getSelection()?.selectAllChildren(ref.current);
            done('failed');
          };
          // Without a secure context the clipboard is missing, so the call throws and the text is selected instead.
          void (async () => {
            try {
              await navigator.clipboard.writeText(value);
              done('copied');
            } catch {
              select();
            }
          })();
        }}
      >
        <span className="sec-copy__icon" aria-hidden="true">
          <CopyIcon />
          <CheckIcon />
        </span>
        <span className="visually-hidden">Copy request ID</span>
      </button>
      <span className="visually-hidden" role="status">
        {state === 'copied'
          ? 'Request ID copied.'
          : state === 'failed'
            ? 'Request ID selected. Copy it with your keyboard.'
            : ''}
      </span>
    </dd>
  );
}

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
  const entering = useFirstEntrance(entries.length > 0);

  const term = q.trim().toLowerCase();
  const shown = entries.filter(
    (e) =>
      (!kind || e.subjectType === kind) &&
      (!term || `${e.actionLabel} ${e.actor} ${e.reason} ${e.subjectLabel}`.toLowerCase().includes(term)),
  );
  const kinds = [...new Set(entries.map((e) => e.subjectType))];
  const filtered = Boolean(term || kind);

  return (
    <div className="stack sec-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Activity</h1>
          <p className="tool-head__lead">
            Every change to this workspace, newest first, with who, why and a request ID to quote when asking for help.
            Addresses, links and message content are never recorded here.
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
                {SUBJECTS[k].label}
              </option>
            ))}
          </select>
          {filtered ? (
            <button
              type="button"
              className="btn btn--ghost btn--small"
              onClick={() => {
                setQ('');
                setKind('');
              }}
            >
              Clear filters
            </button>
          ) : null}
          <span className="toolbar__spacer" />
          <p className="readout" role="status">
            {filtered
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
        <ol
          key={kind}
          className={`history sec-timeline${entering ? ' sec-enter' : ' sec-refilter'}`}
          aria-label="Activity, newest first"
        >
          {shown.map((entry, i) => {
            const subject = SUBJECTS[entry.subjectType];
            const Icon = subject.icon;
            const newDay = i === 0 || dayKey(shown[i - 1]?.occurredAt ?? '') !== dayKey(entry.occurredAt);
            return (
              <li
                key={entry.id}
                className="sec-event"
                data-new-day={newDay || undefined}
                style={{ '--i': Math.min(i, 10) } as CSSProperties}
              >
                {newDay ? <p className="sec-event__day">{dayLabel(entry.occurredAt)}</p> : null}
                <span className="sec-event__icon" data-type={entry.subjectType} aria-hidden="true">
                  <Icon />
                </span>
                <div className="sec-event__main">
                  <p className="history__action">
                    <strong>{entry.actionLabel}</strong>
                    <span className="history__by"> by {entry.actor}</span>
                  </p>
                  <p className="history__reason">{entry.reason}</p>
                  <dl className="history__facts">
                    <div>
                      <dt>{subject.label}</dt>
                      <dd>{entry.subjectLabel}</dd>
                    </div>
                    <div>
                      <dt>Request ID</dt>
                      <RequestId value={entry.correlationId} />
                    </div>
                  </dl>
                </div>
                <p className="sec-event__when">
                  <time dateTime={entry.occurredAt}>{formatDateTime(entry.occurredAt)}</time>
                </p>
              </li>
            );
          })}
          {shown.length === 0 ? (
            <li className="history__item history__item--empty">
              Nothing loaded matches.{' '}
              <button
                type="button"
                className="btn btn--ghost btn--small"
                onClick={() => {
                  setQ('');
                  setKind('');
                }}
              >
                Clear filters
              </button>
            </li>
          ) : null}
        </ol>
      )}
      {history.hasNextPage ? (
        <button
          type="button"
          className="btn btn--secondary sec-more"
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
