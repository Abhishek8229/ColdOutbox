import { useQuery } from '@tanstack/react-query';
import { ROLE_LABELS } from '@coldoutbox/core';
import { getMembers } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, formatDate, initials, useDocumentTitle } from '../components/common.tsx';

export const membersKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'members'] as const;

export function TeamPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Team · ${workspace.name}`);
  const members = useQuery({
    queryKey: membersKey(workspace.id),
    queryFn: () => getMembers(workspace.id),
    refetchInterval: 30_000,
  });

  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Team</h1>
        <p className="lead">People who can open this workspace, and what each of them may do.</p>
      </header>

      <section className="card" aria-labelledby="members-title">
        <div className="card__head">
          <h2 id="members-title" className="card__title">
            Members
          </h2>
          {members.data ? <p className="readout">{members.data.members.length} in total</p> : null}
        </div>
        {members.isPending ? (
          <SkeletonRows label="Loading members" />
        ) : members.isError ? (
          <ErrorNotice error={members.error} onRetry={() => void members.refetch()} />
        ) : (
          <ul className="people" aria-label="Members">
            {members.data.members.map((m) => (
              <li key={m.userId} className="person">
                <span className="avatar" aria-hidden="true">
                  {initials(m.displayName)}
                </span>
                <div className="person__who">
                  <p className="person__name">
                    {m.displayName}
                    {m.isYou ? <span className="pill">You</span> : null}
                  </p>
                  <p className="person__email">{m.email}</p>
                </div>
                <p className="person__role">
                  <span className="visually-hidden">Role: </span>
                  {ROLE_LABELS[m.role]}
                </p>
                <p className="person__meta">Joined {formatDate(m.joinedAt)}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
