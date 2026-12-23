import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from '@coldoutbox/core';
import { ApiError, acceptInvitation, createOwnWorkspace, declineInvitation, previewInvitation } from '../api.ts';
import { ErrorNotice, Splash, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { SignOutButton } from '../components/SignOutButton.tsx';
import { SESSION_KEY, useSession, useSignedInSession } from '../session.tsx';
import { SignInPage } from './SignInPage.tsx';
import { SoloFrame } from './SoloFrame.tsx';
import { UserPlusIcon } from '../components/icons.ts';

const SECRET = /^[A-Za-z0-9_-]{43}$/;
/** Keyed by the secret so a second link pasted into the same tab never shows the first link's details. Memory only. */
const previewKey = (secret: string) => ['invitation-preview', secret] as const;

/**
 * /invite#<secret>. The secret lives in the URL fragment, which browsers never
 * send to a server or in a Referer header. It is posted in a request body.
 */
export function InvitationPage() {
  const location = useLocation();
  const secret = useMemo(() => {
    const value = location.hash.replace(/^#/, '');
    return SECRET.test(value) ? value : null;
  }, [location.hash]);
  const { state, refresh } = useSession();
  useDocumentTitle('Invitation');

  if (!secret) {
    return (
      <Frame>
        <h1 className="solo__title">This invitation link is incomplete.</h1>
        <p>Ask the person who invited you to send the whole link again. It ends with a long code after a # sign.</p>
        <Link className="btn btn--secondary" to="/">
          Go to the start page
        </Link>
      </Frame>
    );
  }
  if (state.status === 'loading') return <Splash />;
  if (state.status === 'error') {
    return (
      <Frame>
        <ErrorNotice error={state.error} onRetry={() => void refresh()} />
      </Frame>
    );
  }
  if (state.status === 'signed-out') return <SignInPage invitation reason={state.reason} />;
  return <InvitationDecision secret={secret} />;
}

function Frame({ children, quiet = false }: { children: ReactNode; quiet?: boolean }) {
  return <SoloFrame tone={quiet ? 'quiet' : undefined}>{children}</SoloFrame>;
}
const STATE_TEXT = {
  accepted: 'This invitation has already been used.',
  declined: 'This invitation was declined, so it can no longer be used.',
  revoked: 'The workspace owner withdrew this invitation.',
  expired: 'This invitation has expired.',
} as const;

function InvitationDecision({ secret }: { secret: string }) {
  const session = useSignedInSession();
  const { adopt, refresh } = useSession();
  const client = useQueryClient();
  const navigate = useNavigate();

  const preview = useQuery({ queryKey: previewKey(secret), queryFn: () => previewInvitation(secret), retry: false });
  // Forget the preview (and with it any trace of the link) when leaving the page.
  useEffect(
    () => () => {
      client.removeQueries({ queryKey: previewKey(secret) });
    },
    [client, secret],
  );

  const accept = useMutation({
    mutationFn: () => acceptInvitation(secret),
    onSuccess: async (result) => {
      adopt(result.session);
      // Replace the /invite#... entry, so the link is not left in this tab's history.
      await navigate(`/w/${result.workspaceId}`, { replace: true });
    },
  });
  const decline = useMutation({
    mutationFn: () => declineInvitation(secret),
    onSuccess: async (result) => {
      await refresh();
      await navigate(result.workspaceId ? `/w/${result.workspaceId}` : '/', { replace: true });
    },
  });
  const ownWorkspace = useMutation({
    mutationFn: createOwnWorkspace,
    onSuccess: async ({ workspaceId }) => {
      await client.invalidateQueries({ queryKey: SESSION_KEY });
      await navigate(`/w/${workspaceId}`, { replace: true });
    },
  });

  const continueLink = session.activeWorkspaceId ? (
    <Link className="btn btn--primary" to={`/w/${session.activeWorkspaceId}`} replace>
      Go to your workspace
    </Link>
  ) : (
    <button
      type="button"
      className="btn btn--primary"
      disabled={ownWorkspace.isPending}
      onClick={() => {
        ownWorkspace.mutate();
      }}
    >
      Create my private workspace
    </button>
  );

  if (preview.isPending) return <Splash label="Opening invitation" />;
  if (preview.isError) {
    const notFound = preview.error instanceof ApiError && preview.error.status === 404;
    return (
      <Frame>
        <h1 className="solo__title">
          {notFound ? 'This invitation link is not valid.' : 'The invitation could not be opened.'}
        </h1>
        {notFound ? (
          <p>Check that you copied the whole link, or ask the person who invited you for a new one.</p>
        ) : (
          <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} />
        )}
        <div className="actions solo__actions">{continueLink}</div>
      </Frame>
    );
  }

  const invitation = preview.data;
  if (invitation.state !== 'pending') {
    return (
      <Frame quiet>
        <h1 className="solo__title">{STATE_TEXT[invitation.state]}</h1>
        <p>Ask the owner of {invitation.workspaceName} for a new link if you still need access.</p>
        <div className="actions solo__actions">{continueLink}</div>
        {ownWorkspace.isError ? <ErrorNotice error={ownWorkspace.error} /> : null}
      </Frame>
    );
  }
  if (invitation.alreadyMember) {
    return (
      <Frame>
        <h1 className="solo__title">You are already a member of {invitation.workspaceName}.</h1>
        <div className="actions solo__actions">{continueLink}</div>
      </Frame>
    );
  }
  if (!invitation.forThisAccount) {
    return (
      <Frame>
        <h1 className="solo__title">This invitation is for another Google account.</h1>
        <p>
          It was sent to <strong>{invitation.intendedFor}</strong>. You are signed in as{' '}
          <strong>{session.user.email}</strong>. Sign out, then sign in with the invited account. The link keeps working
          until it is used or expires.
        </p>
        <div className="actions solo__actions">
          <SignOutButton label="Sign out and switch account" className="btn btn--primary" goHome={false} />
          {session.activeWorkspaceId ? (
            <Link className="btn btn--secondary" to={`/w/${session.activeWorkspaceId}`} replace>
              Back to my workspace
            </Link>
          ) : null}
        </div>
      </Frame>
    );
  }

  const busy = accept.isPending || decline.isPending;
  return (
    <Frame>
      <div className="solo__ws" aria-hidden="true">
        <span className="solo__ws-badge">{invitation.workspaceName.trim().charAt(0).toUpperCase() || 'W'}</span>
        <UserPlusIcon />
      </div>
      <h1 className="solo__title">Join {invitation.workspaceName}?</h1>
      <p className="solo__lead">
        {invitation.invitedBy} invited you as <strong>{ROLE_LABELS[invitation.role]}</strong>.{' '}
        {ROLE_DESCRIPTIONS[invitation.role]}
      </p>
      <dl className="facts solo__facts">
        <div>
          <dt>For</dt>
          <dd>{invitation.intendedFor}</dd>
        </div>
        <div>
          <dt>Usable</dt>
          <dd>Once, until {formatDateTime(invitation.expiresAt)}</dd>
        </div>
      </dl>
      <p className="solo__fine">
        Joining gives the workspace no access to your email. Mailboxes are connected separately.
      </p>
      <div className="actions solo__actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy}
          onClick={() => {
            accept.mutate();
          }}
        >
          {accept.isPending ? 'Joining…' : `Join ${invitation.workspaceName}`}
        </button>
        <button
          type="button"
          className="btn btn--secondary"
          disabled={busy}
          onClick={() => {
            decline.mutate();
          }}
        >
          {decline.isPending ? 'Declining…' : 'Decline'}
        </button>
      </div>
      {accept.isError ? <ErrorNotice error={accept.error} onRetry={() => void preview.refetch()} /> : null}
      {decline.isError ? <ErrorNotice error={decline.error} onRetry={() => void preview.refetch()} /> : null}
    </Frame>
  );
}
