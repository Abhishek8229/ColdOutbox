import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { dismissAllNotifications, dismissNotification, getNotifications } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { Badge, plural } from '../components/leads.tsx';
import { notificationsKey } from '../components/sending.tsx';

const SEVERITY: Record<'info' | 'warning' | 'urgent', { label: string; tone: 'info' | 'warn' | 'down' }> = {
  info: { label: 'New', tone: 'info' },
  warning: { label: 'Warning', tone: 'warn' },
  urgent: { label: 'Urgent', tone: 'down' },
};

/**
 * In-app notifications (1.56): new replies, disconnected mailboxes, uncertain
 * sends and safety pauses. Fixed wording and a link to where to act; never an
 * address or message text. Reply notifications appear only to people who may
 * read that mailbox.
 */
export function NotificationsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Notifications · ${workspace.name}`);
  const client = useQueryClient();
  const [all, setAll] = useState(false);
  const list = useQuery({
    queryKey: [...notificationsKey(workspace.id), all ? 'all' : 'open'],
    queryFn: () => getNotifications(workspace.id, all),
  });
  const refresh = () => client.invalidateQueries({ queryKey: notificationsKey(workspace.id) });
  const dismiss = useMutation({
    mutationFn: (id: string | null) =>
      id ? dismissNotification(workspace.id, id) : dismissAllNotifications(workspace.id),
    onSuccess: refresh,
  });

  if (!workspace.permissions.includes('notifications.view')) {
    return (
      <section className="empty-state" aria-labelledby="no-notes">
        <h1 id="no-notes">Your role does not include notifications.</h1>
        <p>Owners and operators see notifications about replies, mailboxes and sending.</p>
      </section>
    );
  }

  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Notifications</h1>
        <p className="lead">
          New replies, mailboxes that need reconnecting, messages whose outcome is uncertain and safety pauses. Each one
          links to where you can act.
        </p>
      </header>
      <div className="actions">
        <label className="check">
          <input
            type="checkbox"
            checked={all}
            onChange={(e) => {
              setAll(e.target.checked);
            }}
          />{' '}
          Show dismissed too
        </label>
        {list.data && list.data.open > 0 ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            disabled={dismiss.isPending}
            onClick={() => {
              dismiss.mutate(null);
            }}
          >
            Dismiss all
          </button>
        ) : null}
      </div>
      {dismiss.isError ? <p className="notice notice--error">{errorText(dismiss.error)}</p> : null}
      {list.isPending ? (
        <SkeletonRows rows={4} label="Loading notifications" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.notifications.length === 0 ? (
        <section className="empty-state empty-state--inline" aria-label="No notifications">
          <p>Nothing needs your attention.</p>
        </section>
      ) : (
        <section className="card" aria-label="Notifications">
          <div className="card__head">
            <h2 className="card__title">{all ? 'All notifications' : 'Open'}</h2>
            <p className="readout">{plural(list.data.open, 'open notification')}</p>
          </div>
          <ul className="notification-list">
            {list.data.notifications.map((item) => (
              <li key={item.id} className="notification" data-severity={item.severity}>
                <div>
                  <p className="badges">
                    <Badge tone={SEVERITY[item.severity].tone}>{SEVERITY[item.severity].label}</Badge>
                    {item.dismissedAt ? <Badge tone="muted">Dismissed</Badge> : null}
                  </p>
                  <p className="notification__title">{item.title}</p>
                  <p className="faint">{item.body}</p>
                  <p className="readout">{formatDateTime(item.createdAt)}</p>
                </div>
                <div className="actions">
                  {item.link ? (
                    <Link className="btn btn--secondary btn--small" to={item.link}>
                      Open
                    </Link>
                  ) : null}
                  {!item.dismissedAt ? (
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      disabled={dismiss.isPending}
                      onClick={() => {
                        dismiss.mutate(item.id);
                      }}
                    >
                      Dismiss
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
