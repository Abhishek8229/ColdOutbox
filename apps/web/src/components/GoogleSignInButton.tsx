import { useEffect, useRef, useState } from 'react';
import type { Session } from '@coldoutbox/contracts';
import { ApiError, completeGoogleSignIn, startLoginAttempt } from '../api.ts';
import { loadGoogleIdentity, type CredentialResponse } from '../google.ts';

type Phase = 'preparing' | 'ready' | 'checking' | 'library-blocked' | 'server-unavailable';

/** What to tell the person when the server refuses a sign-in. Server messages are already plain language. */
export function signInFailureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'rate_limited')
      return 'Too many sign-in attempts from this network. Wait a minute and try again.';
    if (error.code === 'network_error') return 'ColdOutbox did not answer. Check your connection and try again.';
    return error.message;
  }
  return 'Sign-in did not finish. Try again.';
}

interface Props {
  clientId: string;
  /** Started from an invitation: do not create a private workspace yet. */
  deferWorkspace: boolean;
  onSignedIn: (session: Session) => void;
}

/**
 * The real "Continue with Google" button. Each attempt gets a fresh nonce from
 * the server, bound to this browser by an HttpOnly cookie. If the popup is
 * closed, nothing happens and the button stays ready. Before the nonce expires,
 * and after every failed attempt, the button is prepared again with a new one.
 */
export function GoogleSignInButton({ clientId, deferWorkspace, onSignedIn }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>('preparing');
  const [message, setMessage] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const latest = useRef({ deferWorkspace, onSignedIn });
  useEffect(() => {
    latest.current = { deferWorkspace, onSignedIn };
  }, [deferWorkspace, onSignedIn]);

  useEffect(() => {
    // An object, so checks after each await read the current value.
    const run = { cancelled: false };
    const stopped = () => run.cancelled;
    let refreshTimer: number | undefined;

    async function handleCredential(response: CredentialResponse) {
      if (stopped()) return;
      if (!response.credential) {
        setMessage('Google did not return a sign-in. Try again.');
        setGeneration((g) => g + 1);
        return;
      }
      setPhase('checking');
      setMessage(null);
      try {
        const session = await completeGoogleSignIn({
          credential: response.credential,
          deferWorkspace: latest.current.deferWorkspace,
        });
        if (!stopped()) latest.current.onSignedIn(session);
      } catch (error) {
        if (stopped()) return;
        setMessage(signInFailureMessage(error));
        setGeneration((g) => g + 1);
      }
    }

    async function prepare() {
      setPhase((current) => (current === 'checking' ? current : 'preparing'));
      let gsi;
      try {
        gsi = await loadGoogleIdentity();
      } catch {
        if (!stopped()) setPhase('library-blocked');
        return;
      }
      let attempt;
      try {
        attempt = await startLoginAttempt();
      } catch (error) {
        if (stopped()) return;
        setMessage(signInFailureMessage(error));
        setPhase('server-unavailable');
        return;
      }
      if (stopped() || !container.current) return;
      gsi.initialize({
        client_id: clientId,
        nonce: attempt.nonce,
        callback: (response) => void handleCredential(response),
        ux_mode: 'popup',
        auto_select: false,
        cancel_on_tap_outside: true,
        context: 'signin',
        itp_support: true,
      });
      container.current.replaceChildren();
      gsi.renderButton(container.current, {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        text: 'continue_with',
        shape: 'pill',
        logo_alignment: 'left',
        width: 300,
      });
      setPhase('ready');
      // Prepare a new nonce a minute before this one expires, so an idle page still works.
      const refreshIn = Math.max(30_000, Date.parse(attempt.expiresAt) - Date.now() - 60_000);
      refreshTimer = window.setTimeout(() => {
        setGeneration((g) => g + 1);
      }, refreshIn);
    }

    void prepare();
    return () => {
      run.cancelled = true;
      window.clearTimeout(refreshTimer);
    };
  }, [clientId, generation]);

  const blocked = phase === 'library-blocked' || phase === 'server-unavailable';

  return (
    <div className="gsi" aria-busy={phase === 'preparing' || phase === 'checking'}>
      <div
        ref={container}
        className="gsi__button"
        data-phase={phase}
        hidden={blocked}
        // While the server checks a credential, the button cannot start a second sign-in.
        inert={phase === 'checking'}
      />
      {phase === 'preparing' ? (
        <p className="gsi__note" aria-hidden="true">
          Preparing Google sign-in…
        </p>
      ) : null}
      <div role="status" aria-live="polite" className="gsi__status">
        {phase === 'checking' ? <p>Confirming your Google sign-in…</p> : null}
      </div>
      {phase === 'library-blocked' ? (
        <div className="notice notice--error" role="alert">
          <p>
            Google sign-in could not be loaded. A browser extension, a network filter or being offline can block it.
          </p>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              setGeneration((g) => g + 1);
            }}
          >
            Try again
          </button>
        </div>
      ) : null}
      {message ? (
        <div className="notice notice--error" role="alert">
          <p>{message}</p>
          {phase === 'server-unavailable' ? (
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                setMessage(null);
                setGeneration((g) => g + 1);
              }}
            >
              Try again
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
