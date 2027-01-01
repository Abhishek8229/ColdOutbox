import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router';
import type { Session, WorkspaceDetail } from '@coldoutbox/contracts';
import { ROLE_LABELS } from '@coldoutbox/core';
import { dismissNotification, getCredits, getNotifications } from '../../api.ts';
import { useSession } from '../../session.tsx';
import { errorText, formatDateTime, initials } from '../common.tsx';
import {
  ActivityIcon,
  BellIcon,
  CloseIcon,
  CreditsIcon,
  HelpIcon,
  MailIcon,
  MenuIcon,
  SettingsIcon,
  ShieldIcon,
  SignOutIcon,
  StopIcon,
  SwitchIcon,
  TrashIcon,
  UserIcon,
} from '../icons.ts';
import { n, plural } from '../leads.tsx';
import { EmergencyStop, notificationsKey, useSendingOverview, useStopState } from '../sending.tsx';
import { PopoverPanel, useIds, usePopover } from '../ui/Popover.tsx';
import { Wordmark } from './Brand.tsx';
import { ThemeMenu } from './ThemeMenu.tsx';

const creditsKey = (workspaceId: string) => ['workspace', workspaceId, 'credits'] as const;

/** Relative time for the notification menu: "4 min ago", then the date. */
function ago(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  return formatDateTime(iso);
}

function NotificationsMenu({ workspace }: { workspace: WorkspaceDetail }) {
  const [pop, popTrigger, popPanel] = usePopover();
  const id = useIds('notes');
  const client = useQueryClient();
  const list = useQuery({
    queryKey: notificationsKey(workspace.id),
    queryFn: () => getNotifications(workspace.id),
    refetchInterval: 30_000,
  });
  const dismiss = useMutation({
    mutationFn: (noteId: string) => dismissNotification(workspace.id, noteId),
    onSuccess: () => client.invalidateQueries({ queryKey: notificationsKey(workspace.id) }),
  });
  const open = list.data?.open ?? 0;
  const urgent = list.data?.urgent ?? 0;
  const items = (list.data?.notifications ?? []).filter((x) => !x.dismissedAt).slice(0, 6);
  // Notifications are open until someone dismisses them; there is no separate read state.
  const name =
    open > 0 ? `Notifications, ${plural(open, 'open')}${urgent > 0 ? `, ${n(urgent)} urgent` : ''}` : 'Notifications';
  return (
    <div className="utility">
      <button
        ref={popTrigger}
        type="button"
        className="utility__button"
        aria-label={name}
        aria-expanded={pop.open}
        aria-controls={id}
        data-tip="Notifications"
        data-tip-side="bottom"
        onClick={pop.toggle}
      >
        <BellIcon aria-hidden />
        {open > 0 ? (
          <span className="utility__count" data-urgent={urgent > 0 || undefined} aria-hidden="true">
            {open > 99 ? '99+' : n(open)}
          </span>
        ) : null}
      </button>
      <PopoverPanel state={pop} panel={popPanel} id={id} label="Notifications" className="notes-menu">
        <div className="popover__head">
          <p className="popover__title">Notifications</p>
          <span className="popover__meta">{open > 0 ? plural(open, 'open') : 'All clear'}</span>
        </div>
        {list.isError ? <p className="notice notice--error">{errorText(list.error)}</p> : null}
        {dismiss.isError ? <p className="notice notice--error">{errorText(dismiss.error)}</p> : null}
        {items.length === 0 && !list.isPending ? (
          <p className="notes-menu__empty">Nothing needs your attention.</p>
        ) : (
          <ul className="notes-menu__list">
            {items.map((item) => (
              <li key={item.id} className="note" data-severity={item.severity}>
                <span className="note__mark" aria-hidden="true" />
                <div className="note__text">
                  {item.link ? (
                    <Link to={item.link} className="note__title">
                      {item.title}
                    </Link>
                  ) : (
                    <p className="note__title">{item.title}</p>
                  )}
                  <p className="note__body">{item.body}</p>
                  <p className="note__when">
                    {item.severity === 'urgent' ? 'Urgent · ' : item.severity === 'warning' ? 'Warning · ' : ''}
                    <time dateTime={item.createdAt}>{ago(item.createdAt)}</time>
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--small"
                  aria-label={`Dismiss: ${item.title}`}
                  disabled={dismiss.isPending}
                  onClick={() => {
                    dismiss.mutate(item.id);
                  }}
                >
                  <CloseIcon aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="popover__foot">
          <NavLink to={`/w/${workspace.id}/notifications`} className="btn btn--secondary btn--small btn--block">
            View all notifications
          </NavLink>
        </div>
      </PopoverPanel>
    </div>
  );
}

/** Drafting credits left, always beside the avatar for people who may see them. */
function CreditBalance({ workspace }: { workspace: WorkspaceDetail }) {
  const credits = useQuery({
    queryKey: creditsKey(workspace.id),
    queryFn: () => getCredits(workspace.id),
    enabled: workspace.permissions.includes('credits.view'),
    staleTime: 30_000,
  });
  if (!workspace.permissions.includes('credits.view')) return null;
  const data = credits.data;
  if (!data) return null;
  const trial = data.trial.balance.available;
  const bought = data.purchased.available;
  const total = trial + bought;
  const reserved = data.trial.balance.reserved + data.purchased.reserved;
  // Credits pay only for hosted drafting. A server without it shows nothing about credits.
  if (data.hosted.mode === 'off' || (!data.hosted.available && total === 0 && reserved === 0)) return null;
  const detail = [
    `${plural(trial, 'free trial draft')} and ${plural(bought, 'purchased unit')}`,
    ...(reserved > 0 ? [`${n(reserved)} held by requests without a confirmed result`] : []),
    ...(data.hosted.available ? [] : ['Hosted drafting is paused on this server']),
  ].join('. ');
  return (
    <span className="credit-chip" data-tip={`${n(total)} AI drafts left`} data-tip-sub={detail} data-tip-side="bottom">
      <CreditsIcon aria-hidden />
      <span className="credit-chip__value num">{n(total)}</span> <span className="credit-chip__unit">credits</span>
      <span className="visually-hidden"> left for AI drafting</span>
    </span>
  );
}

/**
 * Two permanent controls in the middle of the top bar: Global Limits and today's confirmed sends.
 * The count shares the sending overview query the emergency stop already polls (one request for both,
 * paused while the tab is hidden and refreshed when it returns), so it adds no request of its own.
 */
function SendingControls({ workspace }: { workspace: WorkspaceDetail }) {
  const overview = useSendingOverview(workspace.id);
  const base = `/w/${workspace.id}/sending`;
  const sent = overview.data?.sentToday;
  return (
    <nav className="send-controls" aria-label="Sending">
      <NavLink
        to={`${base}/limits`}
        className="send-control"
        data-tip="Global sending limits"
        data-tip-sub="Shared by every campaign, reply and test"
        data-tip-side="bottom"
      >
        <ShieldIcon aria-hidden />
        <span className="send-control__label">Global Limits</span>
      </NavLink>
      <NavLink
        to={`${base}/activity`}
        className="send-control"
        data-tip="Sending Activity"
        data-tip-sub={`Accepted by the provider since midnight (${overview.data?.reportingTimeZone ?? 'UTC'})`}
        data-tip-side="bottom"
      >
        <MailIcon aria-hidden />
        <span className="send-control__value num">{sent === undefined ? '–' : n(sent)}</span>{' '}
        <span className="send-control__label send-control__label--rest">sent today</span>
        <span className="visually-hidden">, open Sending Activity</span>
      </NavLink>
    </nav>
  );
}

function ProfileMenu({
  session,
  workspace,
  onStop,
  onMenu,
}: {
  session: Session;
  workspace: WorkspaceDetail | undefined;
  onStop: () => void;
  onMenu: () => void;
}) {
  const [pop, popTrigger, popPanel] = usePopover();
  const id = useIds('profile');
  const { signOut } = useSession();
  const navigate = useNavigate();
  const [failed, setFailed] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  // The menu offers the stop only while nothing is being sent; during sending the top-bar key is the one place.
  const stopState = useStopState(workspace);
  const canStop = stopState.canStop && !stopState.active;
  const base = workspace ? `/w/${workspace.id}` : null;
  const role = session.workspaces.find((w) => w.id === workspace?.id)?.role;
  return (
    <div className="utility">
      <button
        ref={popTrigger}
        type="button"
        className="avatar-button"
        aria-label={`${initials(session.user.displayName)}, account and sign out`}
        aria-expanded={pop.open}
        aria-controls={id}
        onClick={pop.toggle}
      >
        <span className="avatar" aria-hidden="true">
          {initials(session.user.displayName)}
        </span>
      </button>
      <PopoverPanel state={pop} panel={popPanel} id={id} label="Account" className="profile-menu">
        <div className="profile-menu__who">
          <span className="avatar avatar--large" aria-hidden="true">
            {initials(session.user.displayName)}
          </span>
          <div className="profile-menu__id">
            <p className="profile-menu__name">{session.user.displayName}</p>
            <p className="profile-menu__email">{session.user.email}</p>
            {role ? (
              <p className="profile-menu__role">
                {ROLE_LABELS[role]} in {workspace?.name}
              </p>
            ) : null}
          </div>
        </div>
        {base ? (
          <>
            <p className="popover__label">Account</p>
            <NavLink className="popover__item" to={`${base}/account`} data-autofocus="">
              <UserIcon aria-hidden />
              <span className="popover__item-title">Account settings</span>
            </NavLink>
            <p className="popover__label">Workspace</p>
            <button
              type="button"
              className="popover__item"
              onClick={() => {
                pop.close(false);
                const switcher = () => document.querySelector<HTMLButtonElement>('.switcher__button');
                const button = switcher();
                if (button && getComputedStyle(button).visibility === 'hidden') {
                  // On a phone the switcher lives in the navigation drawer: open it first, then the list.
                  onMenu();
                  window.setTimeout(() => switcher()?.click(), 60);
                } else {
                  button?.click();
                }
              }}
            >
              <SwitchIcon aria-hidden />
              <span className="popover__item-title">Switch workspace</span>
              <span className="popover__item-meta">{plural(session.workspaces.length, 'workspace')}</span>
            </button>
            <NavLink className="popover__item" to={`${base}/settings`}>
              <SettingsIcon aria-hidden />
              <span className="popover__item-title">Workspace settings</span>
            </NavLink>
            <p className="popover__label">Support</p>
            <NavLink className="popover__item" to={`${base}/help`}>
              <HelpIcon aria-hidden />
              <span className="popover__item-title">Help and support</span>
            </NavLink>
          </>
        ) : null}
        <div className="profile-menu__actions">
          {canStop ? (
            <button
              type="button"
              className="popover__item popover__item--danger"
              onClick={() => {
                pop.close(false);
                onStop();
              }}
            >
              <StopIcon aria-hidden />
              <span className="popover__item-title">Emergency stop</span>
            </button>
          ) : null}
          <hr />
          <button
            type="button"
            className="popover__item"
            disabled={leaving}
            onClick={() => {
              setFailed(null);
              setLeaving(true);
              signOut()
                .then(() => navigate('/sign-in', { replace: true }))
                .catch(() => {
                  setFailed(
                    'Sign-out did not finish, so you may still be signed in. Check your connection and try again.',
                  );
                })
                .finally(() => {
                  setLeaving(false);
                });
            }}
          >
            <SignOutIcon aria-hidden />
            <span className="popover__item-title">{leaving ? 'Signing out…' : 'Sign out'}</span>
          </button>
          {failed ? (
            <p className="notice notice--error" role="alert">
              {failed}
            </p>
          ) : null}
        </div>
      </PopoverPanel>
    </div>
  );
}

export function Topbar({
  session,
  workspace,
  workspaceId,
  menuOpen,
  onMenu,
}: {
  session: Session;
  workspace: WorkspaceDetail | undefined;
  workspaceId: string;
  menuOpen: boolean;
  onMenu: () => void;
}) {
  const [stopOpen, setStopOpen] = useState(false);
  const base = `/w/${workspaceId}`;
  const can = new Set(workspace?.permissions ?? []);
  return (
    <header className="topbar">
      <button
        type="button"
        className="utility__button topbar__menu"
        aria-label="Open navigation"
        aria-expanded={menuOpen}
        aria-controls="app-sidebar"
        onClick={onMenu}
      >
        <MenuIcon aria-hidden />
      </button>
      <div className="topbar__brand">
        <Wordmark to={base} />
      </div>
      <div className="topbar__spacer topbar__center">
        {workspace && can.has('sending.view') ? <SendingControls workspace={workspace} /> : null}
      </div>
      {workspace ? (
        <div className="topbar__stop">
          <EmergencyStop workspace={workspace} open={stopOpen} onOpenChange={setStopOpen} />
        </div>
      ) : null}
      <div className="topbar__utilities">
        <ThemeMenu />
        {workspace && can.has('leads.view') ? (
          <NavLink
            to={`${base}/recycle-bin`}
            className="utility__button"
            aria-label="Recycle Bin"
            data-tip="Recycle Bin"
            data-tip-side="bottom"
          >
            <TrashIcon aria-hidden />
          </NavLink>
        ) : null}
        {workspace && can.has('activity.view') ? (
          <NavLink
            to={`${base}/activity`}
            className="utility__button"
            aria-label="Activity"
            data-tip="Activity history"
            data-tip-side="bottom"
          >
            <ActivityIcon aria-hidden />
          </NavLink>
        ) : null}
        {workspace && can.has('notifications.view') ? <NotificationsMenu workspace={workspace} /> : null}
        <span className="topbar__divider" aria-hidden="true" />
        {workspace ? <CreditBalance workspace={workspace} /> : null}
        <ProfileMenu
          session={session}
          workspace={workspace}
          onStop={() => {
            setStopOpen(true);
          }}
          onMenu={onMenu}
        />
      </div>
    </header>
  );
}
