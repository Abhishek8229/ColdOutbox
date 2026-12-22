import type { ReactNode } from 'react';
import { Link, Navigate, createBrowserRouter, useRouteError } from 'react-router';
import { AppShell } from './components/AppShell.tsx';
import { ErrorNotice, Splash, useDocumentTitle } from './components/common.tsx';
import { ActivityPage } from './pages/ActivityPage.tsx';
import { ApprovalsPage } from './pages/ApprovalsPage.tsx';
import { CampaignBuilderPage } from './pages/CampaignBuilderPage.tsx';
import { CampaignGate, CampaignsPage } from './pages/CampaignsPage.tsx';
import { CampaignSendingPage } from './pages/CampaignSendingPage.tsx';
import { NotificationsPage } from './pages/NotificationsPage.tsx';
import { PlacementTestsPage } from './pages/PlacementTestsPage.tsx';
import { CompaniesPage } from './pages/CompaniesPage.tsx';
import { DeliverabilityPage } from './pages/DeliverabilityPage.tsx';
import { ProtectionPage } from './pages/ProtectionPage.tsx';
import { RecycleBinPage } from './pages/RecycleBinPage.tsx';
import { ResultsPage } from './pages/ResultsPage.tsx';
import { WritingPage } from './pages/WritingPage.tsx';
import { CreditsPage } from './pages/CreditsPage.tsx';
import { DevStatusPage } from './pages/DevStatusPage.tsx';
import { ImportPage, NewImportPage } from './pages/ImportPage.tsx';
import { ImportsPage } from './pages/ImportsPage.tsx';
import { LeadsGate, LeadsRoute } from './pages/LeadsRoute.tsx';
import { LeadSettingsPage } from './pages/LeadSettingsPage.tsx';
import { MailboxConnectionResultPage, MailboxesPage } from './pages/MailboxesPage.tsx';
import { MailGate } from './pages/MailGate.tsx';
import { InboxPage } from './pages/InboxPage.tsx';
import { InvitationPage } from './pages/InvitationPage.tsx';
import { NoWorkspacePage } from './pages/NoWorkspacePage.tsx';
import { SignInPage } from './pages/SignInPage.tsx';
import { TeamPage } from './pages/TeamPage.tsx';
import { WorkspaceHomePage } from './pages/WorkspaceHomePage.tsx';
import { useSession } from './session.tsx';

/** Shows sign-in, a wait or an error until a session exists, then the children. */
function SignedIn({ children }: { children: ReactNode }) {
  const { state, refresh } = useSession();
  if (state.status === 'loading') return <Splash />;
  if (state.status === 'error') {
    return (
      <main id="main" className="container page">
        <ErrorNotice error={state.error} onRetry={() => void refresh()}>
          ColdOutbox did not answer. Check your connection and try again.
        </ErrorNotice>
      </main>
    );
  }
  if (state.status === 'signed-out') return <SignInPage reason={state.reason} />;
  return <>{children}</>;
}

function StartPage() {
  const { state } = useSession();
  if (state.status !== 'signed-in') return null;
  const { activeWorkspaceId } = state.session;
  return activeWorkspaceId ? <Navigate to={`/w/${activeWorkspaceId}`} replace /> : <NoWorkspacePage />;
}

function NotFoundPage() {
  useDocumentTitle('Page not found');
  return (
    <main id="main" className="container page">
      <section className="empty-state" aria-labelledby="missing-title">
        <h1 id="missing-title">This page does not exist.</h1>
        <Link className="btn btn--primary" to="/">
          Go to the start page
        </Link>
      </section>
    </main>
  );
}

function RouteError() {
  const error = useRouteError();
  return (
    <main id="main" className="container page">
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

export const router = createBrowserRouter([
  {
    errorElement: <RouteError />,
    children: [
      {
        path: '/',
        element: (
          <SignedIn>
            <StartPage />
          </SignedIn>
        ),
      },
      {
        path: '/w/:workspaceId',
        element: (
          <SignedIn>
            <AppShell />
          </SignedIn>
        ),
        children: [
          { index: true, element: <WorkspaceHomePage /> },
          { path: 'leads', element: <LeadsRoute /> },
          { path: 'leads/settings', element: <LeadSettingsPage /> },
          {
            path: 'imports',
            element: (
              <LeadsGate permission="leads.view">
                <ImportsPage />
              </LeadsGate>
            ),
          },
          {
            path: 'imports/new',
            element: (
              <LeadsGate permission="leads.import">
                <NewImportPage />
              </LeadsGate>
            ),
          },
          {
            path: 'imports/:importId',
            element: (
              <LeadsGate permission="leads.view">
                <ImportPage />
              </LeadsGate>
            ),
          },
          {
            path: 'mailboxes',
            element: (
              <MailGate permission="mailboxes.view">
                <MailboxesPage />
              </MailGate>
            ),
          },
          {
            path: 'inbox',
            element: (
              <MailGate permission="inbox.read">
                <InboxPage />
              </MailGate>
            ),
          },
          {
            path: 'companies',
            element: (
              <LeadsGate permission="leads.view">
                <CompaniesPage />
              </LeadsGate>
            ),
          },
          {
            path: 'recycle-bin',
            element: (
              <LeadsGate permission="leads.view">
                <RecycleBinPage />
              </LeadsGate>
            ),
          },
          {
            path: 'protection',
            element: (
              <LeadsGate permission="leads.view">
                <ProtectionPage />
              </LeadsGate>
            ),
          },
          {
            path: 'deliverability',
            element: (
              <MailGate permission="deliverability.view">
                <DeliverabilityPage />
              </MailGate>
            ),
          },
          {
            path: 'deliverability/placement-tests',
            element: (
              <MailGate permission="deliverability.view">
                <PlacementTestsPage />
              </MailGate>
            ),
          },
          {
            path: 'campaigns/:campaignId/sending',
            element: (
              <CampaignGate>
                <CampaignSendingPage />
              </CampaignGate>
            ),
          },
          { path: 'notifications', element: <NotificationsPage /> },
          {
            path: 'campaigns',
            element: (
              <CampaignGate>
                <CampaignsPage />
              </CampaignGate>
            ),
          },
          {
            path: 'campaigns/:campaignId',
            element: (
              <CampaignGate>
                <CampaignBuilderPage />
              </CampaignGate>
            ),
          },
          {
            path: 'approvals',
            element: (
              <CampaignGate>
                <ApprovalsPage />
              </CampaignGate>
            ),
          },
          { path: 'results', element: <ResultsPage /> },
          { path: 'writing', element: <WritingPage /> },
          { path: 'writing/credits', element: <CreditsPage /> },
          { path: 'team', element: <TeamPage /> },
          { path: 'activity', element: <ActivityPage /> },
        ],
      },
      { path: '/invite', element: <InvitationPage /> },
      { path: '/mailbox-connection', element: <MailboxConnectionResultPage /> },
      { path: '/dev/status', element: <DevStatusPage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
