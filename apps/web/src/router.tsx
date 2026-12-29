import type { ComponentType, ReactNode } from 'react';
import { Link, Navigate, createBrowserRouter, useRouteError } from 'react-router';
import { AppShell } from './components/AppShell.tsx';
import { ErrorNotice, Splash, useDocumentTitle } from './components/common.tsx';
import { SignInPage } from './pages/SignInPage.tsx';
import { useSession } from './session.tsx';

/** Shows sign-in, a wait or an error until a session exists, then the children. */
function SignedIn({ children }: { children: ReactNode }) {
  const { state, refresh } = useSession();
  if (state.status === 'loading') return <Splash />;
  if (state.status === 'error') {
    return (
      <main id="main" className="page page--solo">
        <ErrorNotice error={state.error} onRetry={() => void refresh()}>
          ColdOutbox did not answer. Check your connection and try again.
        </ErrorNotice>
      </main>
    );
  }
  if (state.status === 'signed-out') return <SignInPage reason={state.reason} />;
  return <>{children}</>;
}

/** The start page: the product page for visitors, the workspace for people signed in. */
function StartPage({ Landing, NoWorkspace }: { Landing: ComponentType; NoWorkspace: ComponentType }) {
  const { state, refresh } = useSession();
  if (state.status === 'loading') return <Splash />;
  if (state.status === 'error') {
    return (
      <main id="main" className="page page--solo">
        <ErrorNotice error={state.error} onRetry={() => void refresh()}>
          ColdOutbox did not answer. Check your connection and try again.
        </ErrorNotice>
      </main>
    );
  }
  if (state.status === 'signed-out') return <Landing />;
  const { activeWorkspaceId } = state.session;
  return activeWorkspaceId ? <Navigate to={`/w/${activeWorkspaceId}`} replace /> : <NoWorkspace />;
}

/** The sign-in page; people already signed in go on to their workspace. */
function SignInRoute() {
  const { state } = useSession();
  if (state.status === 'signed-in') return <Navigate to="/" replace />;
  if (state.status === 'loading') return <Splash />;
  return <SignInPage reason={state.status === 'signed-out' ? state.reason : 'none'} />;
}

export function NotFoundPage() {
  useDocumentTitle('Page not found');
  return (
    <main id="main" className="page page--solo">
      <section className="empty-state empty-state--code" aria-labelledby="missing-title">
        <p className="empty-state__code" aria-hidden="true">
          404
        </p>
        <h1 id="missing-title">This page does not exist.</h1>
        <p>The link may be old, or the address has a typo.</p>
        <Link className="btn btn--primary" to="/">
          Go to the start page
        </Link>
      </section>
    </main>
  );
}

function MissingSection() {
  useDocumentTitle('Page not found');
  return (
    <section className="empty-state empty-state--code" aria-labelledby="missing-title">
      <p className="empty-state__code" aria-hidden="true">
        404
      </p>
      <h1 id="missing-title">This page does not exist.</h1>
      <p>The link may be old, or the address has a typo.</p>
      <Link className="btn btn--primary" to="..">
        Go to the workspace home
      </Link>
    </section>
  );
}

function RouteError() {
  const error = useRouteError();
  return (
    <main id="main" className="page page--solo">
      <section className="empty-state" aria-labelledby="crash-title">
        <h1 id="crash-title">Something went wrong on this page.</h1>
        <ErrorNotice
          error={error}
          onRetry={() => {
            window.location.reload();
          }}
        >
          Reload the page to try again. Your data is safe on the server.
        </ErrorNotice>
      </section>
    </main>
  );
}

/** A route whose screen loads on first visit, so the first page a person opens downloads only what it needs. */
function page<T extends Record<string, unknown>>(
  load: () => Promise<T>,
  render: (module: T) => ReactNode,
): { lazy: () => Promise<{ Component: ComponentType }> } {
  return {
    lazy: async () => {
      const module = await load();
      return {
        Component: function LazyPage() {
          return <>{render(module)}</>;
        },
      };
    },
  };
}

const leads = () => import('./pages/LeadsRoute.tsx');
const mail = () => import('./pages/MailGate.tsx');
const campaignGate = () => import('./pages/CampaignsPage.tsx');

export const router = createBrowserRouter([
  {
    errorElement: <RouteError />,
    hydrateFallbackElement: <Splash />,
    children: [
      {
        path: '/',
        ...page(
          async () => {
            const [landing, none] = await Promise.all([
              import('./pages/landing/LandingPage.tsx'),
              import('./pages/NoWorkspacePage.tsx'),
            ]);
            return { Landing: landing.LandingPage, NoWorkspace: none.NoWorkspacePage };
          },
          (m) => <StartPage Landing={m.Landing} NoWorkspace={m.NoWorkspace} />,
        ),
      },
      { path: '/sign-in', element: <SignInRoute /> },
      {
        path: '/w/:workspaceId',
        element: (
          <SignedIn>
            <AppShell />
          </SignedIn>
        ),
        children: [
          {
            index: true,
            ...page(
              () => import('./pages/WorkspaceHomePage.tsx'),
              (m) => <m.WorkspaceHomePage />,
            ),
          },
          { path: 'leads', ...page(leads, (m) => <m.LeadsRoute />) },
          {
            path: 'leads/settings',
            ...page(
              () => import('./pages/LeadSettingsPage.tsx'),
              (m) => <m.LeadSettingsPage />,
            ),
          },
          {
            path: 'leads/manual',
            ...page(
              () => import('./pages/ManualLeadsPage.tsx'),
              (m) => <m.ManualLeadsPage />,
            ),
          },
          {
            path: 'lists',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/ListsPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.view">
                  <m.ListsPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'lists/:listId',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/ListDetailPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.view">
                  <m.ListDetailPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'imports',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/ImportsPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.view">
                  <m.ImportsPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'imports/new',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/ImportPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.import">
                  <m.NewImportPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'imports/:importId',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/ImportPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.view">
                  <m.ImportPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'companies',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/CompaniesPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.view">
                  <m.CompaniesPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'recycle-bin',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/RecycleBinPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.view">
                  <m.RecycleBinPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'protection',
            ...page(
              async () => ({ ...(await leads()), ...(await import('./pages/ProtectionPage.tsx')) }),
              (m) => (
                <m.LeadsGate permission="leads.view">
                  <m.ProtectionPage />
                </m.LeadsGate>
              ),
            ),
          },
          {
            path: 'mailboxes',
            ...page(
              async () => ({ ...(await mail()), ...(await import('./pages/MailboxesPage.tsx')) }),
              (m) => (
                <m.MailGate permission="mailboxes.view">
                  <m.MailboxesPage />
                </m.MailGate>
              ),
            ),
          },
          {
            path: 'inbox',
            ...page(
              async () => ({ ...(await mail()), ...(await import('./pages/InboxPage.tsx')) }),
              (m) => (
                <m.MailGate permission="inbox.read">
                  <m.InboxPage />
                </m.MailGate>
              ),
            ),
          },
          {
            path: 'warmup',
            ...page(
              async () => ({ ...(await mail()), ...(await import('./pages/WarmupPage.tsx')) }),
              (m) => (
                <m.MailGate permission="deliverability.view" title="Warm-up">
                  <m.WarmupPage />
                </m.MailGate>
              ),
            ),
          },
          {
            path: 'deliverability',
            ...page(
              async () => ({ ...(await mail()), ...(await import('./pages/DeliverabilityPage.tsx')) }),
              (m) => (
                <m.MailGate permission="deliverability.view">
                  <m.DeliverabilityPage />
                </m.MailGate>
              ),
            ),
          },
          {
            path: 'deliverability/placement-tests',
            ...page(
              async () => ({ ...(await mail()), ...(await import('./pages/PlacementTestsPage.tsx')) }),
              (m) => (
                <m.MailGate permission="deliverability.view">
                  <m.PlacementTestsPage />
                </m.MailGate>
              ),
            ),
          },
          {
            path: 'campaigns',
            ...page(campaignGate, (m) => (
              <m.CampaignGate>
                <m.CampaignsPage />
              </m.CampaignGate>
            )),
          },
          {
            path: 'campaigns/:campaignId',
            ...page(
              async () => ({ ...(await campaignGate()), ...(await import('./pages/CampaignBuilderPage.tsx')) }),
              (m) => (
                <m.CampaignGate>
                  <m.CampaignBuilderPage />
                </m.CampaignGate>
              ),
            ),
          },
          {
            path: 'campaigns/:campaignId/sending',
            ...page(
              async () => ({ ...(await campaignGate()), ...(await import('./pages/CampaignSendingPage.tsx')) }),
              (m) => (
                <m.CampaignGate>
                  <m.CampaignSendingPage />
                </m.CampaignGate>
              ),
            ),
          },
          {
            path: 'approvals',
            ...page(
              async () => ({ ...(await campaignGate()), ...(await import('./pages/ApprovalsPage.tsx')) }),
              (m) => (
                <m.CampaignGate>
                  <m.ApprovalsPage />
                </m.CampaignGate>
              ),
            ),
          },
          {
            path: 'compose',
            ...page(
              () => import('./pages/ComposePage.tsx'),
              (m) => <m.ComposePage />,
            ),
          },
          {
            path: 'notifications',
            ...page(
              () => import('./pages/NotificationsPage.tsx'),
              (m) => <m.NotificationsPage />,
            ),
          },
          {
            path: 'sending/limits',
            ...page(
              () => import('./pages/GlobalLimitsPage.tsx'),
              (m) => <m.GlobalLimitsPage />,
            ),
          },
          {
            path: 'sending/activity',
            ...page(
              () => import('./pages/SendingActivityPage.tsx'),
              (m) => <m.SendingActivityPage />,
            ),
          },
          {
            path: 'results',
            ...page(
              () => import('./pages/ResultsPage.tsx'),
              (m) => <m.ResultsPage />,
            ),
          },
          {
            path: 'ai-overview',
            ...page(
              () => import('./pages/AiOverviewPage.tsx'),
              (m) => <m.AiOverviewPage />,
            ),
          },
          // The standalone Writing and AI page (samples, keys, credits and purchases) was removed. Old links and
          // bookmarks land on Campaigns, where every writing method lives.
          { path: 'writing', element: <Navigate to="../campaigns" replace /> },
          { path: 'writing/credits', element: <Navigate to="../campaigns" replace /> },
          {
            path: 'team',
            ...page(
              () => import('./pages/TeamPage.tsx'),
              (m) => <m.TeamPage />,
            ),
          },
          {
            path: 'activity',
            ...page(
              () => import('./pages/ActivityPage.tsx'),
              (m) => <m.ActivityPage />,
            ),
          },
          {
            path: 'account',
            ...page(
              () => import('./pages/AccountPage.tsx'),
              (m) => <m.AccountPage />,
            ),
          },
          {
            path: 'settings',
            ...page(
              () => import('./pages/WorkspaceSettingsPage.tsx'),
              (m) => <m.WorkspaceSettingsPage />,
            ),
          },
          {
            path: 'help',
            ...page(
              () => import('./pages/HelpPage.tsx'),
              (m) => <m.HelpPage />,
            ),
          },
          { path: '*', element: <MissingSection /> },
        ],
      },
      {
        path: '/invite',
        ...page(
          () => import('./pages/InvitationPage.tsx'),
          (m) => <m.InvitationPage />,
        ),
      },
      {
        path: '/mailbox-connection',
        ...page(
          () => import('./pages/MailboxesPage.tsx'),
          (m) => <m.MailboxConnectionResultPage />,
        ),
      },
      {
        path: '/postmaster-connection',
        ...page(
          () => import('./components/postmaster.tsx'),
          (m) => <m.PostmasterConnectionResultPage />,
        ),
      },
      {
        path: '/dev/status',
        ...page(
          () => import('./pages/DevStatusPage.tsx'),
          (m) => <m.DevStatusPage />,
        ),
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
