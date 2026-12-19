import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Session } from '@coldoutbox/contracts';
import { ApiError, getSessionStatus, logout, onSignedOut, setCsrfRefresher, setCsrfToken } from './api.ts';

/**
 * The signed-in session, held in memory. The browser never stores credentials:
 * the session cookie is HttpOnly and the CSRF token lives in this module only.
 *
 * Whenever the account changes (sign-in, sign-out, expiry, another tab) every
 * cached query except the session is dropped, so nothing from the previous
 * account or workspace can appear on screen.
 */

export const SESSION_KEY = ['session'] as const;
const CHANNEL = 'coldoutbox-session';

export type SignedOutReason = 'none' | 'expired' | 'signed-out' | 'ended';

export type SessionState =
  | { status: 'loading' }
  | { status: 'error'; error: Error }
  | { status: 'signed-out'; reason: SignedOutReason }
  | { status: 'signed-in'; session: Session };

interface SessionContextValue {
  state: SessionState;
  /** Store a session returned by sign-in or invitation acceptance. */
  adopt: (session: Session) => void;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** Drop everything except the session itself. */
export function clearAccountData(client: QueryClient): void {
  client.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_KEY[0] });
}

function broadcast(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage({ type: 'session-changed' });
  channel.close();
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [reason, setReason] = useState<SignedOutReason>('none');
  const lastUserId = useRef<string | null>(null);

  const query = useQuery({
    queryKey: SESSION_KEY,
    queryFn: async (): Promise<Session | null> => {
      let status = await getSessionStatus();
      // The session was renewed while this request was in flight; the browser now holds the new cookie.
      if (status.signedOutReason === 'session_replaced') status = await getSessionStatus();
      // Set before any screen renders with this session, so its first change request carries the token.
      setCsrfToken(status.session?.csrfToken ?? null);
      // A different account (or none): drop the previous account's data before anything renders with it.
      const userId = status.session?.user.id ?? null;
      if (lastUserId.current !== null && userId !== lastUserId.current) clearAccountData(client);
      if (status.session === null && status.signedOutReason === 'session_expired') setReason('expired');
      return status.session;
    },
    retry: (count, error) => !(error instanceof ApiError && error.status !== null) && count < 2,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  });

  const data = query.data;
  useEffect(() => {
    if (data === undefined) return;
    const userId = data?.user.id ?? null;
    setCsrfToken(data?.csrfToken ?? null);
    if (userId !== lastUserId.current) {
      if (lastUserId.current !== null) clearAccountData(client);
      if (lastUserId.current !== null && userId === null)
        setReason((current) => (current === 'none' ? 'ended' : current));
      lastUserId.current = userId;
    }
  }, [data, client]);

  // Any request that finds the session gone signs this page out at once.
  useEffect(
    () =>
      onSignedOut((error) => {
        setReason(error.code === 'session_expired' ? 'expired' : 'ended');
        setCsrfToken(null);
        clearAccountData(client);
        client.setQueryData(SESSION_KEY, null);
      }),
    [client],
  );

  // Another tab may renew the shared session cookie. A change refused for a stale CSRF token
  // fetches the current token once and is sent again (api.ts).
  useEffect(() => {
    setCsrfRefresher(async () => {
      const status = await getSessionStatus();
      setCsrfToken(status.session?.csrfToken ?? null);
    });
    return () => {
      setCsrfRefresher(null);
    };
  }, []);

  // Another tab signed in or out: re-check this tab's session.
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = () => {
      void client.invalidateQueries({ queryKey: SESSION_KEY });
    };
    return () => {
      channel.close();
    };
  }, [client]);

  const adopt = useCallback(
    (session: Session) => {
      clearAccountData(client);
      setCsrfToken(session.csrfToken);
      lastUserId.current = session.user.id;
      setReason('none');
      client.setQueryData(SESSION_KEY, session);
      broadcast();
    },
    [client],
  );

  // Only a confirmed sign-out clears the screen. If the server did not confirm it, the session may still
  // be live, so the error reaches the caller and the page keeps saying who is signed in.
  const signOut = useCallback(async () => {
    await logout();
    setCsrfToken(null);
    clearAccountData(client);
    lastUserId.current = null;
    setReason('signed-out');
    client.setQueryData(SESSION_KEY, null);
    broadcast();
  }, [client]);

  const refresh = useCallback(async () => {
    await client.invalidateQueries({ queryKey: SESSION_KEY });
  }, [client]);

  const state: SessionState = useMemo(() => {
    if (data === undefined) return query.isError ? { status: 'error', error: query.error } : { status: 'loading' };
    if (data === null) return { status: 'signed-out', reason };
    return { status: 'signed-in', session: data };
  }, [data, query.isError, query.error, reason]);

  const value = useMemo(() => ({ state, adopt, signOut, refresh }), [state, adopt, signOut, refresh]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider.');
  return value;
}

/** The signed-in session. Only for components rendered behind the signed-in guard. */
export function useSignedInSession(): Session {
  const { state } = useSession();
  if (state.status !== 'signed-in') throw new Error('This screen needs a signed-in session.');
  return state.session;
}
