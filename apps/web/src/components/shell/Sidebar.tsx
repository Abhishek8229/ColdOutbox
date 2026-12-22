import { useQuery } from '@tanstack/react-query';
import type { ComponentType, CSSProperties } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router';
import type { Session, WorkspaceDetail } from '@coldoutbox/contracts';
import { ROLE_LABELS } from '@coldoutbox/core';
import { getConversations } from '../../api.ts';
import { n } from '../leads.tsx';
import {
  ActivityIcon,
  ApprovalsIcon,
  BellIcon,
  CampaignIcon,
  CheckIcon,
  CollapseIcon,
  CompanyIcon,
  DeliverabilityIcon,
  ExpandIcon,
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
  SparklesIcon,
  SwitchIcon,
  TeamIcon,
  TrashIcon,
  WritingIcon,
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
}
interface Group {
  label: string | null;
  items: Item[];
}

/**
 * Navigation follows the work: engage (campaigns, approvals, replies), manage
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
        tip: 'Plan, simulate and launch',
        permission: 'campaigns.view',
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
      },
    ],
  },
  {
    label: 'Workspace',
    items: [
      {
        path: 'writing',
        label: 'Writing and AI',
        icon: WritingIcon,
        tip: 'Samples, drafting and credits',
        permission: 'samples.manage',
      },
      { path: 'team', label: 'Team', icon: TeamIcon, tip: 'Members and roles' },
    ],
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

export function Sidebar({
  session,
  workspace,
  workspaceId,
  collapsed,
  expanding = false,
  onToggleCollapsed,
  mobileOpen,
  onNavigate,
}: {
  session: Session;
  workspace: WorkspaceDetail | undefined;
  workspaceId: string;
  collapsed: boolean;
  expanding?: boolean;
  onToggleCollapsed: () => void;
  mobileOpen: boolean;
  onNavigate: () => void;
}) {
  const permissions = new Set<string>(workspace?.permissions ?? []);
  const base = `/w/${workspaceId}`;
  return (
    <aside
      id="app-sidebar"
      className="sidebar"
      data-collapsed={collapsed || undefined}
      data-expanding={expanding || undefined}
      data-open={mobileOpen || undefined}
      aria-label="Workspace navigation"
    >
      <div className="sidebar__brand">
        {/* The phone drawer always shows names, so the wordmark keeps its name there too. */}
        <Wordmark to={base} compact={collapsed && !mobileOpen} />
      </div>
      <WorkspaceSwitcher session={session} workspace={workspace} workspaceId={workspaceId} collapsed={collapsed} />
      {workspace ? (
        <nav className="nav" aria-label="Workspace sections">
          {NAV.map((group, gi) => {
            const items = group.items.filter((i) => !i.permission || permissions.has(i.permission));
            if (items.length === 0) return null;
            const headingId = `nav-group-${String(gi)}`;
            return (
              <div
                className="nav__group"
                key={group.label ?? 'main'}
                role="group"
                aria-labelledby={group.label ? headingId : undefined}
              >
                {group.label ? (
                  <p className="nav__heading" id={headingId}>
                    <span>{group.label}</span>
                  </p>
                ) : null}
                <ul className="nav__list">
                  {items.map((item, ii) => {
                    const Icon = item.icon;
                    return (
                      <li key={item.path} style={{ '--i': ii } as CSSProperties}>
                        <NavLink
                          end={item.end}
                          to={item.path ? `${base}/${item.path}` : base}
                          className="nav__link"
                          data-tip={collapsed ? item.label : undefined}
                          data-tip-sub={collapsed ? item.tip : undefined}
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
            );
          })}
          <div className="nav__group nav__group--phone" role="group" aria-labelledby="nav-group-more">
            <p className="nav__heading" id="nav-group-more">
              <span>More</span>
            </p>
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
                    <span className="nav__label">Recycle bin</span>
                  </NavLink>
                </li>
              ) : null}
            </ul>
          </div>
        </nav>
      ) : (
        // Holds the space while the workspace loads, so the footer does not jump.
        <div className="nav" aria-hidden="true" />
      )}
      <div className="sidebar__foot">
        <button
          type="button"
          className="sidebar__collapse"
          aria-label={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
          data-tip={collapsed ? 'Expand' : undefined}
          onClick={onToggleCollapsed}
        >
          {collapsed ? <ExpandIcon aria-hidden /> : <CollapseIcon aria-hidden />}
          <span className="nav__label">Collapse</span>
        </button>
      </div>
    </aside>
  );
}
