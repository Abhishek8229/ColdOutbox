import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { createOwnWorkspace } from '../api.ts';
import { ErrorNotice, initials, useDocumentTitle } from '../components/common.tsx';
import { LinkIcon, LockIcon } from '../components/icons.ts';
import { SignOutButton } from '../components/SignOutButton.tsx';
import { useSession, useSignedInSession } from '../session.tsx';
import { SoloFrame } from './SoloFrame.tsx';

/** Signed in, but a member of no workspace: removed everywhere, or a new account that has not chosen yet. */
export function NoWorkspacePage() {
  const session = useSignedInSession();
  const { refresh } = useSession();
  const navigate = useNavigate();
  useDocumentTitle('No workspace');
  const create = useMutation({
    mutationFn: createOwnWorkspace,
    onSuccess: async ({ workspaceId }) => {
      await refresh();
      await navigate(`/w/${workspaceId}`, { replace: true });
    },
  });

  return (
    <SoloFrame labelledBy="none-title">
      <p className="solo__who">
        <span className="avatar" aria-hidden="true">
          {initials(session.user.displayName)}
        </span>
        <span>
          Signed in as <strong>{session.user.email}</strong>
        </span>
      </p>
      <h1 id="none-title" className="solo__title">
        You are not in any workspace yet.
      </h1>
      <p className="solo__lead">Create a private workspace of your own, or join one through an invitation link.</p>
      <ul className="solo__choices">
        <li>
          <LockIcon aria-hidden />
          <span>
            <strong>A private workspace</strong> is visible only to you until you invite someone. Nothing is sent from
            it until you connect a mailbox and approve a campaign.
          </span>
        </li>
        <li>
          <LinkIcon aria-hidden />
          <span>
            <strong>To join a team,</strong> ask an owner to send you an invitation link and open it while signed in
            with this account.
          </span>
        </li>
      </ul>
      <div className="actions solo__actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={create.isPending}
          onClick={() => {
            create.mutate();
          }}
        >
          {create.isPending ? 'Creating…' : 'Create my private workspace'}
        </button>
        <SignOutButton />
      </div>
      {create.isError ? <ErrorNotice error={create.error} onRetry={() => void refresh()} /> : null}
    </SoloFrame>
  );
}
