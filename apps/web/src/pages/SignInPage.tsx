import { useQuery } from '@tanstack/react-query';
import { useEffect, useId } from 'react';
import type { Session } from '@coldoutbox/contracts';
import { getAuthConfig } from '../api.ts';
import { GoogleSignInButton } from '../components/GoogleSignInButton.tsx';
import { useSession, type SignedOutReason } from '../session.tsx';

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
    <div className="shell shell--auth">
      <a className="skip-link" href="#main">
        Skip to sign-in
      </a>
      <header className="topbar">
        <div className="container topbar__inner">
          <p className="wordmark">coldoutbox</p>
        </div>
      </header>

      <main id="main" className="container auth" tabIndex={-1}>
        <section className="auth__intro" aria-labelledby={headingId}>
          <h1 id={headingId} tabIndex={-1}>
            {invitation ? 'Sign in to see your invitation.' : 'cold email made simple.'}
          </h1>
          <p className="lead">
            {invitation
              ? 'Use the Google account the invitation was meant for. You choose whether to join after you sign in.'
              : 'Bring your own contacts, review every message yourself and keep each workspace private.'}
          </p>
        </section>

        <section className="auth__card card" aria-label="Sign in">
          {reason !== 'none' ? (
            <p className="notice" role="status">
              {REASON_TEXT[reason]}
            </p>
          ) : null}

          <h2 className="card__title">Sign in or create an account</h2>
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
          <p className="card__fine">
            Only Google accounts can sign in. There is no password to create. Signing in from a shared computer? Sign
            out when you finish.
          </p>
        </section>

        <section className="auth__more" aria-label="What signing in means">
          <ul className="auth__points">
            <li>
              <strong>Google confirms who you are.</strong> ColdOutbox receives your name and email address, and nothing
              else.
            </li>
            <li>
              <strong>Signing in gives no access to your email.</strong> ColdOutbox cannot read or send mail from this
              account. Connecting a mailbox is a separate step with its own permission.
            </li>
            <li>
              <strong>Your first sign-in creates a private workspace.</strong> Only you can see it until you invite
              someone.
            </li>
          </ul>
        </section>
      </main>

      <footer className="footer">
        <div className="container">
          <p className="footer__inner">
            Open source and self-hostable. No tracking, no pixels, no rewritten links.
            {import.meta.env.DEV ? (
              <>
                {' '}
                <a href="/dev/status">Development status</a>
              </>
            ) : null}
          </p>
        </div>
      </footer>
    </div>
  );
}
