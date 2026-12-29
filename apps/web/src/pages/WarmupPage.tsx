import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router';
import { getWarmup } from '../api.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, useDocumentTitle } from '../components/common.tsx';
import { n } from '../components/leads.tsx';
import { warmupKey } from '../components/warmup/data.ts';
import { WarmupInbox } from '../components/warmup/inbox.tsx';
import { Overview } from '../components/warmup/overview.tsx';
import { Plan } from '../components/warmup/plan.tsx';
import { Recipients } from '../components/warmup/recipients.tsx';

const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'plan', label: 'Sending Plan' },
  { key: 'recipients', label: 'Test Recipients' },
  { key: 'inbox', label: 'Warm-up Inbox' },
] as const;

/** Ramp mailboxes up gently, test delivery with people who agreed, and read their replies. */
export function WarmupPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Warm-up · ${workspace.name}`);
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((t) => t.key === params.get('tab'))?.key ?? 'overview';
  const canRead = workspace.permissions.includes('inbox.read');
  const overview = useQuery({
    queryKey: warmupKey(workspace.id),
    queryFn: () => getWarmup(workspace.id),
    refetchInterval: 30_000,
  });
  const data = overview.data;
  const unread = canRead ? (data?.unreadReplies ?? 0) : 0;
  return (
    <div className="stack warmup-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Warm-up</h1>
          <p className="tool-head__lead">Raise sending slowly and check where your test messages arrive.</p>
        </div>
      </header>
      <div className="tabs-bar">
        <div className="view-tabs" role="tablist" aria-label="Warm-up views">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              className="tab"
              aria-selected={tab === t.key}
              onClick={() => {
                setParams(t.key === 'overview' ? {} : { tab: t.key });
              }}
            >
              {t.label}
              {t.key === 'inbox' && unread > 0 ? (
                <span className="tab__count num">
                  {n(unread)}
                  <span className="visually-hidden"> unread</span>
                </span>
              ) : null}
            </button>
          ))}
        </div>
      </div>
      {data?.outbound === 'off' ? (
        <p className="notice notice--warn">Sending is turned off on this server. No message leaves.</p>
      ) : null}
      {data?.stopped ? (
        <p className="notice notice--warn">Sending is stopped for this workspace. No message leaves until resumed.</p>
      ) : null}
      <div className="stack" role="tabpanel" aria-label={TABS.find((t) => t.key === tab)?.label}>
        {tab === 'inbox' ? (
          canRead ? (
            <WarmupInbox key={workspace.id} workspaceId={workspace.id} />
          ) : (
            <p className="notice">Your role cannot read mailbox conversations. Ask an owner if you need access.</p>
          )
        ) : overview.isError && !data ? (
          <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
        ) : !data ? (
          <SkeletonRows rows={5} label="Loading Warm-up" />
        ) : tab === 'plan' ? (
          <Plan key={workspace.id} workspaceId={workspace.id} data={data} />
        ) : tab === 'recipients' ? (
          <Recipients key={workspace.id} workspaceId={workspace.id} data={data} />
        ) : (
          <Overview key={workspace.id} workspaceId={workspace.id} data={data} />
        )}
      </div>
    </div>
  );
}
