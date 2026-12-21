import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { getActivity } from '../api.ts';
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from '@coldoutbox/core';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { RenameWorkspace } from '../components/RenameWorkspace.tsx';
import { ErrorNotice, SkeletonRows, formatDate, formatDateTime, useDocumentTitle } from '../components/common.tsx';

export function WorkspaceHomePage() {
  const { workspace, session } = useWorkspaceOutlet();
  useDocumentTitle(workspace.name);
  const canManage = workspace.permissions.includes('members.manage');
  const alone = workspace.memberCount === 1;
  const canSeeActivity = workspace.permissions.includes('activity.view');

  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">Workspace</p>
        <div className="page-head__title">
          <h1>{workspace.name}</h1>
          {workspace.permissions.includes('workspace.rename') ? (
            <RenameWorkspace workspaceId={workspace.id} name={workspace.name} />
          ) : null}
        </div>
        <p className="lead">
          You are {workspace.role === 'owner' || workspace.role === 'operator' ? 'an' : 'a'}{' '}
          <strong>{ROLE_LABELS[workspace.role]}</strong> here. {ROLE_DESCRIPTIONS[workspace.role]}
        </p>
      </header>

      <div className="tiles">
        <section className="card tile" aria-labelledby="team-tile">
          <h2 id="team-tile" className="card__title">
            Team
          </h2>
          <p className="tile__figure num">
            {workspace.memberCount} {workspace.memberCount === 1 ? 'member' : 'members'}
          </p>
          <p className="tile__text">
            {alone
              ? 'Only you can see this workspace.'
              : 'Everyone listed on the team page can open this workspace with their own role.'}
          </p>
          <Link className="btn btn--secondary" to={`/w/${workspace.id}/team`}>
            {canManage ? (alone ? 'Invite someone' : 'Manage the team') : 'See the team'}
          </Link>
        </section>

        <section className="card tile" aria-labelledby="account-tile">
          <h2 id="account-tile" className="card__title">
            Your sign-in
          </h2>
          <p className="tile__text">
            Signed in with Google as <span className="nowrap">{session.user.email}</span>. Signing in lets ColdOutbox
            confirm who you are. It cannot read or send email from this account.
          </p>
          <p className="tile__meta">Workspace created {formatDate(workspace.createdAt)}.</p>
        </section>

        {workspace.permissions.includes('campaigns.view') ? (
          <section className="card tile" aria-labelledby="campaigns-tile">
            <h2 id="campaigns-tile" className="card__title">
              Campaigns
            </h2>
            <p className="tile__text">
              Prepare campaigns, review and approve the exact drafts, and simulate the workload. Sending arrives in a
              later stage; nothing is sent from here.
            </p>
            <Link className="btn btn--secondary" to={`/w/${workspace.id}/campaigns`}>
              Open campaigns
            </Link>
          </section>
        ) : null}
      </div>

      {canSeeActivity ? <RecentActivity workspaceId={workspace.id} /> : null}
    </div>
  );
}
function RecentActivity({ workspaceId }: { workspaceId: string }) {
  const recent = useQuery({
    queryKey: ['workspace', workspaceId, 'activity', 'recent'],
    queryFn: () => getActivity(workspaceId, undefined, 3),
    refetchInterval: 30_000,
  });
  return (
    <section className="card" aria-labelledby="recent-title">
      <div className="card__head">
        <h2 id="recent-title" className="card__title">
          Recent activity
        </h2>
        <Link to={`/w/${workspaceId}/activity`} className="link">
          See all activity
        </Link>
      </div>
      {recent.isPending ? (
        <SkeletonRows rows={2} label="Loading recent activity" />
      ) : recent.isError ? (
        <ErrorNotice error={recent.error} onRetry={() => void recent.refetch()} />
      ) : recent.data.entries.length === 0 ? (
        <p className="tile__text">Nothing has happened here yet.</p>
      ) : (
        <ul className="recent">
          {recent.data.entries.map((entry) => (
            <li key={entry.id}>
              <strong>{entry.actionLabel}</strong> by {entry.actor}
              <span className="tile__meta">
                {' '}
                · <time dateTime={entry.occurredAt}>{formatDateTime(entry.occurredAt)}</time>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
