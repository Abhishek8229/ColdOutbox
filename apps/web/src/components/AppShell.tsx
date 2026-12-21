import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef } from 'react';
import { NavLink, Outlet, useLocation, useNavigate, useOutletContext, useParams } from 'react-router';
import type { Session, WorkspaceDetail } from '@coldoutbox/contracts';
import { ApiError, getWorkspace, setActiveWorkspace } from '../api.ts';
import { EmergencyStop, NotificationsTab, StoppedBanner } from './sending.tsx';
import { useSession, useSignedInSession } from '../session.tsx';
import { ErrorNotice, Splash, initials } from './common.tsx';
import { SignOutButton } from './SignOutButton.tsx';

export const workspaceKey = (workspaceId: string) => ['workspace', workspaceId] as const;

export interface WorkspaceOutlet {
  workspace: WorkspaceDetail;
  session: Session;
}

export function useWorkspaceOutlet(): WorkspaceOutlet {
  return useOutletContext<WorkspaceOutlet>();
}

/** Move focus to the page's main region after navigation, so screen readers start at the new content. */
function useRouteFocus(target: React.RefObject<HTMLElement | null>) {
  const location = useLocation();
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    target.current?.focus();
  }, [location.pathname, target]);
}

export function AppShell() {
  const session = useSignedInSession();
  const { refresh } = useSession();
  const { workspaceId = '' } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const client = useQueryClient();
  const main = useRef<HTMLElement>(null);
  const switcherId = useId();
  useRouteFocus(main);

  const known = session.workspaces.some((w) => w.id === workspaceId);
  const detail = useQuery({
    queryKey: workspaceKey(workspaceId),
    queryFn: () => getWorkspace(workspaceId),
    refetchInterval: 30_000,
    retry: (count, error) => !(error instanceof ApiError && error.status !== null) && count < 2,
  });
  const lostAccess = detail.error instanceof ApiError && detail.error.code === 'workspace_not_found';

  // The session's workspace list may be older than the server's facts (new invitation, removal).
  useEffect(() => {
    if (!known || lostAccess) void refresh();
  }, [known, lostAccess, refresh]);

  // Remember the workspace for the next visit. A hint only; the server checks membership.
  useEffect(() => {
    if (known && session.activeWorkspaceId !== workspaceId) void setActiveWorkspace(workspaceId).catch(() => undefined);
  }, [known, workspaceId, session.activeWorkspaceId]);

  const switchTo = (next: string) => {
    if (next === workspaceId) return;
    // Drop the previous workspace's data before showing the next one.
    client.removeQueries({ queryKey: ['workspace', workspaceId] });
    const section = location.pathname.split('/')[3] ?? '';
    void navigate(
      `/w/${next}${['team', 'activity', 'leads', 'imports', 'mailboxes', 'inbox', 'companies', 'recycle-bin', 'protection', 'deliverability', 'campaigns', 'approvals', 'notifications', 'results', 'writing'].includes(section) ? `/${section}` : ''}`,
    );
  };

  const permissions = new Set(detail.data?.permissions ?? []);
  const other = session.workspaces.find((w) => w.id !== workspaceId);

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="container topbar__inner app-bar">
          <NavLink to="/" className="wordmark wordmark--link">
            coldoutbox
          </NavLink>

          {session.workspaces.length > 0 ? (
            <div className="switcher">
              <label htmlFor={switcherId} className="switcher__label">
                Workspace
              </label>
              <select
                id={switcherId}
                className="select"
                value={known ? workspaceId : ''}
                onChange={(event) => {
                  switchTo(event.target.value);
                }}
              >
                {!known ? <option value="">Choose a workspace</option> : null}
                {session.workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {known && !lostAccess && detail.data ? <EmergencyStop workspace={detail.data} /> : null}

          <details className="account">
            <summary className="account__summary">
              <span className="avatar" aria-hidden="true">
                {initials(session.user.displayName)}
              </span>
              <span className="visually-hidden">Account and sign out</span>
            </summary>
            <div className="account__panel">
              <p className="account__name">{session.user.displayName}</p>
              <p className="account__email">{session.user.email}</p>
              <p className="account__note">Signed in with Google. ColdOutbox has no access to this mailbox.</p>
              <SignOutButton />
            </div>
          </details>
        </div>
        {known && !lostAccess ? (
          <nav className="container tabs" aria-label="Workspace sections">
            <NavLink end to={`/w/${workspaceId}`} className="tab">
              Home
            </NavLink>
            {permissions.has('leads.view') ? (
              <>
                <NavLink to={`/w/${workspaceId}/leads`} className="tab">
                  Leads
                </NavLink>
                <NavLink to={`/w/${workspaceId}/companies`} className="tab">
                  Companies
                </NavLink>
                <NavLink to={`/w/${workspaceId}/imports`} className="tab">
                  Imports
                </NavLink>
                <NavLink to={`/w/${workspaceId}/recycle-bin`} className="tab">
                  Recycle bin
                </NavLink>
              </>
            ) : null}
            {permissions.has('campaigns.view') ? (
              <>
                <NavLink to={`/w/${workspaceId}/campaigns`} className="tab">
                  Campaigns
                </NavLink>
                <NavLink to={`/w/${workspaceId}/approvals`} className="tab">
                  Approvals
                </NavLink>
              </>
            ) : null}
            {permissions.has('results.view') ? (
              <NavLink to={`/w/${workspaceId}/results`} className="tab">
                Results
              </NavLink>
            ) : null}
            {permissions.has('samples.manage') ? (
              <NavLink to={`/w/${workspaceId}/writing`} className="tab">
                Writing and AI
              </NavLink>
            ) : null}
            {permissions.has('inbox.read') ? (
              <NavLink to={`/w/${workspaceId}/inbox`} className="tab">
                Inbox
              </NavLink>
            ) : null}
            {permissions.has('mailboxes.view') ? (
              <NavLink to={`/w/${workspaceId}/mailboxes`} className="tab">
                Mailboxes
              </NavLink>
            ) : null}
            {permissions.has('deliverability.view') ? (
              <NavLink to={`/w/${workspaceId}/deliverability`} className="tab">
                Deliverability
              </NavLink>
            ) : null}
            {permissions.has('leads.view') ? (
              <NavLink to={`/w/${workspaceId}/protection`} className="tab">
                Protection
              </NavLink>
            ) : null}
            <NavLink to={`/w/${workspaceId}/team`} className="tab">
              Team
            </NavLink>
            {permissions.has('activity.view') ? (
              <NavLink to={`/w/${workspaceId}/activity`} className="tab">
                Activity
              </NavLink>
            ) : null}
            {permissions.has('notifications.view') && detail.data ? <NotificationsTab workspace={detail.data} /> : null}
          </nav>
        ) : null}
      </header>

      <main id="main" ref={main} tabIndex={-1} className="container page">
        {lostAccess || (!known && !detail.isPending && !detail.data) ? (
          <section className="empty-state" aria-labelledby="no-access-title">
            <h1 id="no-access-title">You no longer have access to this workspace.</h1>
            <p>
              An owner may have removed you, or the link is for a workspace you never joined. Nothing from it is shown
              here.
            </p>
            {other ? (
              <NavLink className="btn btn--primary" to={`/w/${other.id}`}>
                Open {other.name}
              </NavLink>
            ) : (
              <NavLink className="btn btn--primary" to="/">
                Go to the start page
              </NavLink>
            )}
          </section>
        ) : detail.isPending ? (
          <Splash label="Opening workspace" />
        ) : detail.isError ? (
          <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />
        ) : (
          <>
            <StoppedBanner workspace={detail.data} />
            <Outlet context={{ workspace: detail.data, session } satisfies WorkspaceOutlet} />
          </>
        )}
      </main>

      <footer className="footer">
        <div className="container">
          <p className="footer__inner">No tracking, no pixels, no rewritten links. Each workspace stays private.</p>
        </div>
      </footer>
    </div>
  );
}
