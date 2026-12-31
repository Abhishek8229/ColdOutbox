import { useQuery } from '@tanstack/react-query';
import { useEffect, useId } from 'react';
import { Link } from 'react-router';
import type { Session } from '@coldoutbox/contracts';
import { getAuthConfig } from '../api.ts';
import { OperatorContact } from '../components/operator-contact.tsx';
import { GoogleSignInButton } from '../components/GoogleSignInButton.tsx';
import { useSession, type SignedOutReason } from '../session.tsx';
import { AsciiField, type Lane } from '../components/ascii/AsciiField.tsx';
import { Wordmark } from '../components/shell/Brand.tsx';
import { ThemeMenu } from '../components/shell/ThemeMenu.tsx';
import { LockIcon, MailboxIcon, TeamIcon, UserPlusIcon } from '../components/icons.ts';

const LANES: Lane[] = [
  { y: 0.22, token: 'name,email,company', speed: 0.9 },
  { y: 0.4, token: 'draft.approved', speed: 1.1 },
  { y: 0.58, token: 'reply.received', speed: 0.8 },
  { y: 0.76, token: 'optout=true', speed: 1, alert: true },
];

const REASON_TEXT: Record<Exclude<SignedOutReason, 'none'>, string> = {
  expired: 'Your session ended after a period without activity. Sign in again to continue.',
  'signed-out': 'You signed out. Nothing from your workspace is kept in this browser.',
  ended: 'Your session is no longer valid. Sign in again to continue.',
};

interface Props {
  reason?: SignedOutReason;
  /** Set when the page explains an invitation. */
  invitation?: boolean;
  onSignedIn?: (session: Session) => void;
}

export function SignInPage({ reason = 'none', invitation = false, onSignedIn }: Props) {
  const { adopt } = useSession();
  const config = useQuery({ queryKey: ['auth-config'], queryFn: getAuthConfig, staleTime: 60_000 });
  const headingId = useId();

  useEffect(() => {
    document.title = invitation ? 'Sign in to accept your invitation · ColdOutbox' : 'Sign in · ColdOutbox';
  }, [invitation]);

  const signedIn = (session: Session) => {
    adopt(session);
    onSignedIn?.(session);
  };

  return (
    <div className="auth-shell">
      <a className="skip-link" href="#main">
        Skip to sign-in
      </a>
      <main id="main" className="auth" tabIndex={-1}>
        <div className="auth__panel">
          <header className="auth__brand">
            <Wordmark to="/" />
            <ThemeMenu align="end" />
          </header>
          <section className="auth__intro" aria-labelledby={headingId}>
            <h1 id={headingId} tabIndex={-1}>
              {invitation ? 'Sign in to see your invitation' : 'Sign in to ColdOutbox'}
            </h1>
            <p className="lead">
              {invitation
                ? 'Use the Google account the invitation was meant for. You choose whether to join after you sign in.'
                : 'Bring your own contacts, review every message yourself and keep each workspace private.'}
            </p>
          </section>

          <section className="auth__card" aria-label="Sign in">
            {reason !== 'none' ? (
              <p className="notice" role="status">
                {REASON_TEXT[reason]}
              </p>
            ) : null}
            <h2 className="auth__card-title">
              {invitation ? 'Sign in with the invited account' : 'Sign in or create an account'}
            </h2>
            {invitation ? (
              <p className="auth__invite">
                <UserPlusIcon aria-hidden />
                <span>
                  <strong>You opened an invitation link.</strong> After you sign in you see who invited you and the role
                  offered. Nothing is joined until you choose.
                </span>
              </p>
            ) : null}
            {config.isPending ? (
              <div className="gsi" aria-busy="true">
                <span className="skeleton skeleton--button" aria-hidden="true" />
                <p className="visually-hidden">Checking how sign-in is set up</p>
              </div>
            ) : config.isError ? (
              <div className="notice notice--error" role="alert">
                <p>ColdOutbox did not answer. Check your connection and try again.</p>
                <button type="button" className="btn btn--secondary" onClick={() => void config.refetch()}>
                  Try again
                </button>
              </div>
            ) : config.data.signIn === 'available' && config.data.googleClientId ? (
              <GoogleSignInButton
                clientId={config.data.googleClientId}
                deferWorkspace={invitation}
                onSignedIn={signedIn}
              />
            ) : (
              <div className="notice notice--warn" role="alert">
                <p>
                  {config.data.signIn === 'misconfigured'
                    ? 'Sign-in is turned off because the Google client ID on this server is not valid.'
                    : 'Sign-in is not set up on this server yet.'}{' '}
                  The operator needs to set <code>GOOGLE_CLIENT_ID</code> to a Google web client ID and restart
                  ColdOutbox.
                </p>
              </div>
            )}
            <p className="auth__fine">
              Only Google accounts can sign in. There is no password to create. On a shared computer, sign out when you
              finish.
            </p>
            <p className="auth__fine">
              By signing in you agree to the <Link to="/terms">Terms of Service</Link>. The{' '}
              <Link to="/privacy">Privacy Policy</Link> explains how your data is handled.
            </p>
            {config.data?.operatorContact ? (
              <p className="auth__fine">
                Need help? Contact <OperatorContact contact={config.data.operatorContact} />.
              </p>
            ) : null}
          </section>

          <ul className="auth__points" aria-label="What signing in means">
            <li>
              <LockIcon aria-hidden />
              <span>
                <strong>Signing in gives no access to your email.</strong> Connecting a mailbox is a separate step with
                its own permission.
              </span>
            </li>
            <li>
              <MailboxIcon aria-hidden />
              <span>
                <strong>Google confirms who you are.</strong> ColdOutbox stores your name, email address and Google
                account identifier.
              </span>
            </li>
            <li>
              <TeamIcon aria-hidden />
              {invitation ? (
                <span>
                  <strong>Joining is your choice.</strong> If you do not join, you can still create a private workspace
                  of your own.
                </span>
              ) : (
                <span>
                  <strong>Your first sign-in creates a private workspace.</strong> Only you see it until you invite
                  someone.
                </span>
              )}
            </li>
          </ul>
          <footer className="auth__foot">
            <p>
              Open source and self-hostable. No tracking, no pixels, no rewritten links.
              {import.meta.env.DEV ? (
                <>
                  {' '}
                  <a href="/dev/status">Development status</a>
                </>
              ) : null}
            </p>
          </footer>
        </div>
        <div className="auth__art graphite" aria-hidden="true">
          <AsciiField lanes={LANES} line={0.62} graphite className="auth__field" />
          <div className="auth__sample">
            <p className="auth__sample-event">draft.approved</p>
            <p className="auth__sample-subject">Platform roles at Demo Cedar</p>
            <p className="auth__sample-meta">to priya.shah@cedar.example.com, approved by you</p>
          </div>
        </div>
      </main>
    </div>
  );
}
