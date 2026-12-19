import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { createOwnWorkspace } from '../api.ts';
import { ErrorNotice, useDocumentTitle } from '../components/common.tsx';
import { useSession, useSignedInSession } from '../session.tsx';

/** Signed in, but a member of no workspace: removed everywhere, or a new account that has not chosen yet. */
export function NoWorkspacePage() {
  const session = useSignedInSession();
  const { refresh, signOut } = useSession();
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
    <div className="shell shell--auth">
      <header className="topbar">
        <div className="container topbar__inner">
          <p className="wordmark">coldoutbox</p>
        </div>
      </header>
      <main id="main" className="container page" tabIndex={-1}>
        <section className="empty-state" aria-labelledby="none-title">
          <h1 id="none-title">You are not in any workspace yet.</h1>
          <p>
            Signed in as {session.user.email}. Create a private workspace that only you can see, or ask an owner to send
            you an invitation link.
          </p>
          <div className="actions">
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
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                void signOut().finally(() => {
                  void navigate('/', { replace: true });
                });
              }}
            >
              Sign out
            </button>
          </div>
          {create.isError ? <ErrorNotice error={create.error} onRetry={() => void refresh()} /> : null}
        </section>
      </main>
    </div>
  );
}
