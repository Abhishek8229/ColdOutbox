import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router';
import { dismissAllNotifications, dismissNotification, getNotifications } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { AlertIcon, ArrowRightIcon, BellIcon, CheckIcon, WarnIcon } from '../components/icons.ts';
import { plural } from '../components/leads.tsx';
import { notificationsKey } from '../components/sending.tsx';

const SEVERITY: Record<'info' | 'warning' | 'urgent', { label: string; icon: typeof BellIcon }> = {
  info: { label: 'Information', icon: BellIcon },
  warning: { label: 'Warning', icon: WarnIcon },
  urgent: { label: 'Urgent', icon: AlertIcon },
};

/** How long a dismissed row takes to fold away before the list is refreshed (matches secondary.css). */
const LEAVE_MS = 280;

/**
 * In-app notifications (1.56): new replies, disconnected mailboxes, uncertain
 * sends and safety pauses. Fixed wording and a link to where to act; never an
 * address or message text. Reply notifications appear only to people who may
 * read that mailbox. There is no read state: "open" means not dismissed.
 */
export function NotificationsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Notifications · ${workspace.name}`);
  const client = useQueryClient();
  const [all, setAll] = useState(false);
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const timer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  const list = useQuery({
    queryKey: [...notificationsKey(workspace.id), all ? 'all' : 'open'],
    queryFn: () => getNotifications(workspace.id, all),
  });
  const refresh = () => client.invalidateQueries({ queryKey: notificationsKey(workspace.id) });
  const listRef = useRef<HTMLUListElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  /** Focus must not stay inside a row that is folding away: move it to the next row that stays, or to the view switch. */
  const moveFocusFrom = (ids: string[]) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>('.sec-note') ?? [])];
    const at = items.findIndex((el) => el.contains(document.activeElement));
    if (at < 0) return;
    const stays = (el: HTMLElement) => !ids.includes(el.dataset.id ?? '');
    const next = items.slice(at + 1).find(stays) ?? items.slice(0, at).reverse().find(stays);
    (next?.querySelector<HTMLElement>('a, button') ?? tabsRef.current?.querySelector<HTMLElement>('button'))?.focus();
  };
  const dismiss = useMutation({
    mutationFn: (id: string | null) =>
      id ? dismissNotification(workspace.id, id) : dismissAllNotifications(workspace.id),
    onSuccess: (_result, id) => {
      // "Dismiss all" disappears once nothing is open, so focus goes to the view switch.
      if (!id) tabsRef.current?.querySelector<HTMLElement>('button')?.focus();
      // In the open view a dismissed row folds away first, then the list refreshes. Everywhere else it refreshes at once.
      if (all) return refresh();
      const ids = id ? [id] : (list.data?.notifications.filter((n) => !n.dismissedAt).map((n) => n.id) ?? []);
      moveFocusFrom(ids);
      setLeaving((prev) => new Set([...prev, ...ids]));
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        void refresh().then(() => {
          setLeaving(new Set());
        });
      }, LEAVE_MS);
      return undefined;
    },
  });

  if (!workspace.permissions.includes('notifications.view')) {
    return (
      <section className="empty-state" aria-labelledby="no-notes">
        <h1 id="no-notes">Your role does not include notifications.</h1>
        <p>Owners and operators see notifications about replies, mailboxes and sending.</p>
      </section>
    );
  }

  const open = list.data?.open ?? 0;
  const rows = list.data?.notifications ?? [];
  return (
    <div className="stack sec-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Notifications</h1>
          <p className="tool-head__lead">
            Replies, mailboxes to reconnect, uncertain sends and safety pauses. Each one links to where you act.
          </p>
        </div>
        {open > 0 ? (
          <div className="actions">
            <button
              type="button"
              className="btn btn--secondary"
              disabled={dismiss.isPending}
              onClick={() => {
                dismiss.mutate(null);
              }}
            >
              <CheckIcon aria-hidden /> Dismiss all
            </button>
          </div>
        ) : null}
      </header>

      <div className="sec-bar">
        <div ref={tabsRef} className="tabs sec-bar__tabs" role="group" aria-label="Which notifications to show">
          <button
            type="button"
            className="tab"
            aria-pressed={!all}
            onClick={() => {
              setAll(false);
            }}
          >
            Open
            {list.data ? <span className="tab__count">{open}</span> : null}
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={all}
            onClick={() => {
              setAll(true);
            }}
          >
            Including dismissed
          </button>
        </div>
        <p className="readout sec-bar__readout" role="status">
          {list.data ? plural(open, 'open notification') : ''}
        </p>
      </div>

      {dismiss.isError ? <p className="notice notice--error">{errorText(dismiss.error)}</p> : null}
      {list.isPending ? (
        <SkeletonRows rows={4} label="Loading notifications" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : rows.length === 0 ? (
        <section className="empty-state" aria-label="No notifications">
          <h2>Nothing needs your attention.</h2>
          <p>
            {all
              ? 'There are no notifications in this workspace yet.'
              : 'New replies, mailbox problems and held sends appear here.'}
          </p>
        </section>
      ) : (
        <ul
          ref={listRef}
          className="sec-notes sec-enter"
          aria-label={all ? 'All notifications' : 'Open notifications'}
          key={String(all)}
        >
          {rows.map((item, i) => {
            const sev = SEVERITY[item.severity];
            const Icon = sev.icon;
            const gone = leaving.has(item.id);
            return (
              <li
                key={item.id}
                className="sec-note"
                data-id={item.id}
                data-severity={item.severity}
                data-dismissed={item.dismissedAt ? '' : undefined}
                data-leaving={gone || undefined}
                aria-hidden={gone || undefined}
                style={{ '--i': Math.min(i, 8) } as CSSProperties}
              >
                <div className="sec-note__clip">
                  <div className="sec-note__inner">
                    <span className="sec-note__mark" aria-hidden="true">
                      <Icon />
                    </span>
                    <div className="sec-note__body">
                      <p className="sec-note__title">
                        {item.title}
                        {item.severity !== 'info' ? (
                          <>
                            {' '}
                            <span className="sec-note__sev">{sev.label}</span>
                          </>
                        ) : null}
                        {item.dismissedAt ? (
                          <>
                            {' '}
                            <span className="tag">Dismissed</span>
                          </>
                        ) : null}
                      </p>
                      <p className="sec-note__text">{item.body}</p>
                      <p className="sec-note__when">
                        <time dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time>
                      </p>
                    </div>
                    <div className="sec-note__actions">
                      {item.link ? (
                        <Link className="btn btn--secondary btn--small" to={item.link}>
                          Open <ArrowRightIcon aria-hidden />
                        </Link>
                      ) : null}
                      {!item.dismissedAt ? (
                        <button
                          type="button"
                          className="btn btn--ghost btn--small"
                          disabled={dismiss.isPending || gone}
                          onClick={() => {
                            dismiss.mutate(item.id);
                          }}
                        >
                          Dismiss
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
