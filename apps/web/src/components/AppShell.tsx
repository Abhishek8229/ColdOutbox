import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useParams } from 'react-router';
import { ApiError, getWorkspace, setActiveWorkspace } from '../api.ts';
import { useSession, useSignedInSession } from '../session.tsx';
import { ErrorNotice, Splash } from './common.tsx';
import { StoppedBanner } from './sending.tsx';
import { Sidebar } from './shell/Sidebar.tsx';
import { Topbar } from './shell/Topbar.tsx';
import { workspaceKey, type WorkspaceOutlet } from './workspace.ts';

export { useWorkspaceOutlet, workspaceKey, type WorkspaceOutlet } from './workspace.ts';

const COLLAPSE_STORE = 'coldoutbox:sidebar';

function readCollapsed(): boolean {
  try {
    const saved = localStorage.getItem(COLLAPSE_STORE);
    if (saved === 'collapsed') return true;
    if (saved === 'expanded') return false;
  } catch {
    // No stored preference.
  }
  // Tablets start with the icon rail; desktops with the full sidebar.
  return window.matchMedia('(max-width: 75rem)').matches;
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
    target.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
    // A short entrance for the new page: it settles into place instead of swapping in.
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.current?.animate(
        [
          { opacity: 0.0001, transform: 'translateY(6px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 260, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
      );
    }
  }, [location.pathname, target]);
}

/** The soft spring the sidebar uses (--ease-glide in tokens.css), so the page moves with it. */
const GLIDE =
  'linear(0, 0.006, 0.025 2.8%, 0.101 6.1%, 0.539 18.9%, 0.721 25.3%, 0.849 31.5%, 0.937 38.1%, 0.968 41.8%, 0.991 45.7%, 1.006 50.1%, 1.015 55%, 1.017 63.9%, 1.001 85.8%, 1)';

export function AppShell() {
  const session = useSignedInSession();
  const { refresh } = useSession();
  const { workspaceId = '' } = useParams();
  const client = useQueryClient();
  const main = useRef<HTMLElement>(null);
  const location = useLocation();
  useRouteFocus(main);

  const [collapsed, setCollapsed] = useState(readCollapsed);
  const mainColumn = useRef<HTMLDivElement>(null);
  const flipFrom = useRef<number | null>(null);
  // The phone drawer belongs to the page it was opened on, so navigating closes it.
  const [drawerAt, setDrawerAt] = useState<string | null>(null);
  const drawer = drawerAt === location.pathname;
  const setDrawer = useCallback(
    (open: boolean) => {
      setDrawerAt(open ? location.pathname : null);
    },
    [location.pathname],
  );
  const toggleCollapsed = useCallback(() => {
    const next = !collapsed;
    try {
      localStorage.setItem(COLLAPSE_STORE, next ? 'collapsed' : 'expanded');
    } catch {
      // Not remembered; applies until reload.
    }
    // Where the page is drawn now (including any motion still running), so the next move starts there.
    flipFrom.current = mainColumn.current?.getBoundingClientRect().left ?? null;
    setCollapsed(next);
  }, [collapsed]);
  // The sidebar's width glides in CSS; the page column jumps to its new place in layout once and is
  // moved back visually, then glides with the sidebar (one layout, transform-only frames).
  useLayoutEffect(() => {
    const el = mainColumn.current;
    const from = flipFrom.current;
    flipFrom.current = null;
    if (!el || from === null) return;
    for (const a of el.getAnimations()) a.cancel();
    const to = el.getBoundingClientRect().left;
    const delta = from - to;
    if (Math.abs(delta) < 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    el.animate([{ transform: `translateX(${String(delta)}px)` }, { transform: 'none' }], {
      duration: 340,
      easing: GLIDE,
    });
  }, [collapsed]);
  // "[" toggles the sidebar, as in other work tools; never while typing.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '[' || event.metaKey || event.ctrlKey || event.altKey) return;
      const t = event.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (window.matchMedia('(max-width: 48rem)').matches) return;
      event.preventDefault();
      toggleCollapsed();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [toggleCollapsed]);

  // Closing the drawer by hand (Escape or the scrim) puts focus back on the menu button once the page is no longer inert.
  const refocusMenu = useRef(false);
  const dismissDrawer = useCallback(() => {
    refocusMenu.current = true;
    setDrawer(false);
  }, [setDrawer]);
  useEffect(() => {
    if (drawer || !refocusMenu.current) return;
    refocusMenu.current = false;
    document.querySelector<HTMLElement>('.topbar__menu')?.focus();
  }, [drawer]);

  // Escape closes the phone drawer; the page behind it is inert while open.
  useEffect(() => {
    if (!drawer) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismissDrawer();
    };
    document.addEventListener('keydown', onKey);
    document
      .querySelector<HTMLElement>('#app-sidebar .nav__link[aria-current="page"], #app-sidebar .nav__link')
      ?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [drawer, dismissDrawer]);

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

  // Drop the previous workspace's data when switching, before the next one shows.
  const previous = useRef(workspaceId);
  useEffect(() => {
    if (previous.current !== workspaceId) {
      client.removeQueries({ queryKey: ['workspace', previous.current] });
      previous.current = workspaceId;
    }
  }, [workspaceId, client]);

  const other = session.workspaces.find((w) => w.id !== workspaceId);
  const workspace = known && !lostAccess ? detail.data : undefined;

  return (
    <div className="app" data-collapsed={collapsed || undefined}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Sidebar
        session={session}
        workspace={workspace}
        workspaceId={workspaceId}
        collapsed={collapsed}
        onToggleCollapsed={toggleCollapsed}
        mobileOpen={drawer}
        onNavigate={() => {
          setDrawer(false);
        }}
      />
      {drawer ? (
        <button type="button" className="sidebar-scrim" aria-label="Close navigation" onClick={dismissDrawer} />
      ) : null}
      <div className="app__main" inert={drawer} ref={mainColumn}>
        <Topbar
          session={session}
          workspace={workspace}
          workspaceId={workspaceId}
          menuOpen={drawer}
          onMenu={() => {
            setDrawer(true);
          }}
        />
        <main id="main" ref={main} tabIndex={-1} className="page">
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
      </div>
    </div>
  );
}
