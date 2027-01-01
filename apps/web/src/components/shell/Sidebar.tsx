import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router';
import type { Session, WorkspaceDetail } from '@coldoutbox/contracts';
import { ROLE_LABELS } from '@coldoutbox/core';
import { getConversations } from '../../api.ts';
import { useAiOffered } from '../ai-offered.ts';
import { n } from '../leads.tsx';
import {
  ActivityIcon,
  ApprovalsIcon,
  BellIcon,
  CampaignIcon,
  CheckIcon,
  ChevronDownIcon,
  CompanyIcon,
  ComposeIcon,
  DeliverabilityIcon,
  HomeIcon,
  ImportIcon,
  InboxIcon,
  LeadsIcon,
  ListIcon,
  MailboxIcon,
  PlusIcon,
  ProtectionIcon,
  ResultsIcon,
  SettingsIcon,
  SidebarCloseIcon,
  SparklesIcon,
  SwitchIcon,
  TeamIcon,
  TrashIcon,
} from '../icons.ts';
import { PopoverPanel, useIds, usePopover } from '../ui/Popover.tsx';
import { Wordmark } from './Brand.tsx';

type Icon = ComponentType<{ 'aria-hidden'?: boolean; className?: string }>;
interface Item {
  path: string;
  label: string;
  icon: Icon;
  tip: string;
  permission?: string;
  end?: boolean;
  /** Shown only while the server offers built-in AI. */
  ai?: boolean;
}
interface Group {
  label: string | null;
  items: Item[];
}

/**
 * Navigation follows the work: engage (campaigns, one-off emails, approvals, replies), manage
 * leads, keep mailboxes healthy, measure, then workspace settings. Each item
 * appears only for roles the server granted; the server still checks every request.
 */
export const NAV: Group[] = [
  { label: null, items: [{ path: '', label: 'Home', icon: HomeIcon, tip: 'What needs you next', end: true }] },
  {
    label: 'Engage',
    items: [
      {
        path: 'campaigns',
        label: 'Campaigns',
        icon: CampaignIcon,
        tip: 'Plan, approve and launch',
        permission: 'campaigns.view',
      },
      {
        path: 'compose',
        label: 'Compose',
        icon: ComposeIcon,
        tip: 'Write one email, no campaign needed',
        permission: 'compose.send',
      },
      {
        path: 'approvals',
        label: 'Approvals',
        icon: ApprovalsIcon,
        tip: 'Review exact drafts',
        permission: 'campaigns.view',
      },
      { path: 'inbox', label: 'Inbox', icon: InboxIcon, tip: 'Replies from every mailbox', permission: 'inbox.read' },
    ],
  },
  {
    label: 'Manage leads',
    items: [
      {
        path: 'leads',
        label: 'Leads',
        icon: LeadsIcon,
        tip: 'Every contact in the workspace',
        permission: 'leads.view',
      },
      {
        path: 'companies',
        label: 'Companies',
        icon: CompanyIcon,
        tip: 'People grouped by company',
        permission: 'leads.view',
      },
      { path: 'lists', label: 'Lists', icon: ListIcon, tip: 'Groups you use as audiences', permission: 'leads.view' },
      { path: 'imports', label: 'Imports', icon: ImportIcon, tip: 'Upload and review files', permission: 'leads.view' },
    ],
  },
  {
    label: 'Inbox health',
    items: [
      {
        path: 'mailboxes',
        label: 'Mailboxes',
        icon: MailboxIcon,
        tip: 'Connected senders',
        permission: 'mailboxes.view',
      },
      {
        path: 'deliverability',
        label: 'Deliverability',
        icon: DeliverabilityIcon,
        tip: 'Domain checks and tests',
        permission: 'deliverability.view',
      },
      {
        path: 'protection',
        label: 'Protection',
        icon: ProtectionIcon,
        tip: 'Opt-outs, bounces and holds',
        permission: 'leads.view',
      },
    ],
  },
  {
    label: 'Performance',
    items: [
      { path: 'results', label: 'Results', icon: ResultsIcon, tip: 'Recorded outcomes', permission: 'results.view' },
      {
        path: 'ai-overview',
        label: 'AI Overview',
        icon: SparklesIcon,
        tip: 'Ask about your workspace',
        permission: 'results.view',
        ai: true,
      },
    ],
  },
  {
    label: 'Workspace',
    items: [{ path: 'team', label: 'Team', icon: TeamIcon, tip: 'Members and roles' }],
  },
];

/** The sections a workspace switch keeps you on. */
export const SECTIONS = NAV.flatMap((g) => g.items.map((i) => i.path)).filter(Boolean);

function InboxCount({ workspaceId }: { workspaceId: string }) {
  const q = useQuery({
    queryKey: ['workspace', workspaceId, 'inbox', 'nav-count'],
    queryFn: () => getConversations(workspaceId, { unread: true }),
    refetchInterval: 60_000,
    staleTime: 20_000,
  });
  const unread = q.data?.counts.unread ?? 0;
  if (unread === 0) return null;
  return (
    <span className="nav__count">
      <span aria-hidden="true">{unread > 99 ? '99+' : n(unread)}</span>
      <span className="visually-hidden">{n(unread)} unread</span>
    </span>
  );
}

export function WorkspaceSwitcher({
  session,
  workspace,
  workspaceId,
  collapsed,
}: {
  session: Session;
  workspace: WorkspaceDetail | undefined;
  workspaceId: string;
  collapsed: boolean;
}) {
  const [pop, popTrigger, popPanel] = usePopover();
  const panelId = useIds('ws');
  const navigate = useNavigate();
  const location = useLocation();
  const current = session.workspaces.find((w) => w.id === workspaceId);
  const name = current?.name ?? workspace?.name ?? 'Choose a workspace';
  const switchTo = (next: string) => {
    pop.close(false);
    if (next === workspaceId) return;
    const section = location.pathname.split('/')[3] ?? '';
    void navigate(`/w/${next}${SECTIONS.includes(section) ? `/${section}` : ''}`);
  };
  return (
    <div className="switcher">
      <button
        ref={popTrigger}
        type="button"
        className="switcher__button"
        aria-expanded={pop.open}
        aria-controls={panelId}
        data-tip={collapsed ? name : undefined}
        onClick={pop.toggle}
      >
        <span className="switcher__badge" aria-hidden="true">
          {name.trim().charAt(0).toUpperCase() || 'W'}
        </span>
        <span className="switcher__text">
          <span className="switcher__name" title={name}>
            {name}
          </span>
          <span className="switcher__role">{current ? ROLE_LABELS[current.role] : 'Workspace'}</span>
        </span>
        <span className="visually-hidden">Switch workspace</span>
        <SwitchIcon aria-hidden className="switcher__chevron" />
      </button>
      <PopoverPanel
        state={pop}
        panel={popPanel}
        id={panelId}
        label="Workspaces"
        align="start"
        className="switcher__panel"
      >
        <p className="popover__label">Workspaces</p>
        <ul className="popover__list" aria-label="Your workspaces">
          {session.workspaces.map((w) => (
            <li key={w.id}>
              <button
                type="button"
                className="popover__item"
                aria-current={w.id === workspaceId ? 'true' : undefined}
                data-autofocus={w.id === workspaceId ? '' : undefined}
                onClick={() => {
                  switchTo(w.id);
                }}
              >
                <span className="switcher__badge switcher__badge--small" aria-hidden="true">
                  {w.name.trim().charAt(0).toUpperCase() || 'W'}
                </span>
                <span className="popover__item-text">
                  <span className="popover__item-title">{w.name}</span>
                  <span className="popover__item-sub">{ROLE_LABELS[w.role]}</span>
                </span>
                {w.id === workspaceId ? <CheckIcon aria-hidden className="popover__tick" /> : null}
              </button>
            </li>
          ))}
        </ul>
        {workspace ? (
          <>
            <hr />
            <NavLink className="popover__item" to={`/w/${workspaceId}/settings`}>
              <SettingsIcon aria-hidden />
              <span className="popover__item-title">Workspace settings</span>
            </NavLink>
            <NavLink className="popover__item" to={`/w/${workspaceId}/team`}>
              <PlusIcon aria-hidden />
              <span className="popover__item-title">Invite to this workspace</span>
            </NavLink>
          </>
        ) : null}
      </PopoverPanel>
    </div>
  );
}

const GROUP_STORE = 'coldoutbox:nav-groups';

function readClosedGroups(): string[] {
  try {
    const raw = localStorage.getItem(GROUP_STORE);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * One cobalt bar that glides to the current page. It follows the active link's measured position, so it
 * keeps up with groups opening and closing and with the rail; the first placement does not animate.
 */
function useActiveIndicator(nav: React.RefObject<HTMLElement | null>, key: string) {
  const bar = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = nav.current;
    const el = bar.current;
    if (!root || !el) return;
    const place = () => {
      const active = root.querySelector<HTMLElement>('.nav__link[aria-current="page"]');
      if (!active || active.offsetParent === null || active.closest('[inert]')) {
        el.dataset.hidden = '';
        return;
      }
      delete el.dataset.hidden;
      const top = active.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
      el.style.transform = `translateY(${String(Math.round(top))}px)`;
      el.style.height = `${String(active.offsetHeight)}px`;
      if (el.dataset.ready === undefined) {
        // Place without motion first, then let later moves glide.
        requestAnimationFrame(() => {
          el.dataset.ready = '';
        });
      }
    };
    place();
    const ro = new ResizeObserver(place);
    for (const list of root.querySelectorAll('.nav__items')) ro.observe(list);
    root.addEventListener('transitionend', place);
    return () => {
      ro.disconnect();
      root.removeEventListener('transitionend', place);
    };
  }, [nav, key]);
  return bar;
}
export function Sidebar({
  session,
  workspace,
  workspaceId,
  collapsed,
  onToggleCollapsed,
  mobileOpen,
  onNavigate,
}: {
  session: Session;
  workspace: WorkspaceDetail | undefined;
  workspaceId: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  mobileOpen: boolean;
  onNavigate: () => void;
}) {
  const permissions = new Set<string>(workspace?.permissions ?? []);
  const aiOffered = useAiOffered(workspace);
  const base = `/w/${workspaceId}`;
  const location = useLocation();
  const [closed, setClosed] = useState<string[]>(readClosedGroups);
  // The rail always shows every icon; closed groups only apply to the full sidebar and the phone drawer.
  const rail = collapsed && !mobileOpen;
  const toggleGroup = (label: string) => {
    setClosed((prev) => {
      const next = prev.includes(label) ? prev.filter((x) => x !== label) : [...prev, label];
      try {
        localStorage.setItem(GROUP_STORE, JSON.stringify(next));
      } catch {
        // Not remembered; applies until reload.
      }
      return next;
    });
  };
  const nav = useRef<HTMLElement>(null);
  const indicator = useActiveIndicator(
    nav,
    [location.pathname, closed.join('|'), String(rail), workspace?.id ?? '', String(aiOffered)].join('#'),
  );
  return (
    <aside
      id="app-sidebar"
      className="sidebar"
      data-collapsed={collapsed || undefined}
      data-open={mobileOpen || undefined}
      aria-label="Workspace navigation"
    >
      <div className="sidebar__brand">
        <Wordmark to={base} />
      </div>
      <WorkspaceSwitcher session={session} workspace={workspace} workspaceId={workspaceId} collapsed={rail} />
      <div className="sidebar__tools">
        <button
          type="button"
          className="sidebar__collapse"
          aria-label={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
          aria-keyshortcuts="["
          data-tip={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          data-tip-sub="Shortcut: ["
          onClick={onToggleCollapsed}
        >
          <span className="sidebar__collapse-icon" aria-hidden="true">
            <SidebarCloseIcon aria-hidden />
          </span>
          <span className="nav__label">Collapse</span>
          <kbd className="sidebar__kbd" aria-hidden="true">
            [
          </kbd>
        </button>
      </div>
      {workspace ? (
        <nav className="nav" aria-label="Workspace sections" ref={nav}>
          <span className="nav__indicator" ref={indicator} aria-hidden="true" data-hidden="" />
          {NAV.map((group, gi) => {
            const items = group.items.filter(
              (i) => (!i.permission || permissions.has(i.permission)) && (!i.ai || aiOffered === true),
            );
            if (items.length === 0) return null;
            const headingId = `nav-group-${String(gi)}`;
            const listId = `nav-list-${String(gi)}`;
            const isClosed = group.label !== null && closed.includes(group.label) && !rail;
            const holdsActive = items.some((i) =>
              i.end
                ? location.pathname === base || location.pathname === `${base}/`
                : location.pathname.startsWith(`${base}/${i.path}`),
            );
            return (
              <div
                className="nav__group"
                key={group.label ?? 'main'}
                role="group"
                aria-labelledby={group.label ? headingId : undefined}
                data-closed={isClosed || undefined}
              >
                {group.label ? (
                  <button
                    type="button"
                    className="nav__heading"
                    id={headingId}
                    aria-expanded={!isClosed}
                    aria-controls={listId}
                    tabIndex={rail ? -1 : undefined}
                    onClick={() => {
                      if (group.label) toggleGroup(group.label);
                    }}
                  >
                    <span className="nav__heading-text">{group.label}</span>
                    {isClosed && holdsActive ? <span className="nav__heading-dot" aria-hidden="true" /> : null}
                    <ChevronDownIcon aria-hidden className="nav__chevron" />
                  </button>
                ) : null}
                <div className="nav__items" id={listId} inert={isClosed}>
                  <ul className="nav__list">
                    {items.map((item, ii) => {
                      const Icon = item.icon;
                      return (
                        <li key={item.path} style={{ '--i': ii } as CSSProperties}>
                          <NavLink
                            end={item.end}
                            to={item.path ? `${base}/${item.path}` : base}
                            className="nav__link"
                            data-tip={item.label}
                            data-tip-sub={item.tip}
                            onClick={onNavigate}
                          >
                            <Icon aria-hidden className="nav__icon" />
                            <span className="nav__label">{item.label}</span>
                            {item.path === 'inbox' ? <InboxCount workspaceId={workspaceId} /> : null}
                          </NavLink>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            );
          })}
          <div className="nav__group nav__group--phone" role="group" aria-labelledby="nav-group-more">
            <p className="nav__heading nav__heading--static" id="nav-group-more">
              <span className="nav__heading-text">More</span>
            </p>
            <div className="nav__items">
              <ul className="nav__list">
                {permissions.has('notifications.view') ? (
                  <li>
                    <NavLink to={`${base}/notifications`} className="nav__link" onClick={onNavigate}>
                      <BellIcon aria-hidden className="nav__icon" />
                      <span className="nav__label">Notifications</span>
                    </NavLink>
                  </li>
                ) : null}
                {permissions.has('activity.view') ? (
                  <li>
                    <NavLink to={`${base}/activity`} className="nav__link" onClick={onNavigate}>
                      <ActivityIcon aria-hidden className="nav__icon" />
                      <span className="nav__label">Activity history</span>
                    </NavLink>
                  </li>
                ) : null}
                {permissions.has('leads.view') ? (
                  <li>
                    <NavLink to={`${base}/recycle-bin`} className="nav__link" onClick={onNavigate}>
                      <TrashIcon aria-hidden className="nav__icon" />
                      <span className="nav__label">Recycle Bin</span>
                    </NavLink>
                  </li>
                ) : null}
              </ul>
            </div>
          </div>
        </nav>
      ) : (
        // Holds the space while the workspace loads.
        <div className="nav" aria-hidden="true" />
      )}
    </aside>
  );
}
