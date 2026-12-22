import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import {
  getActivity,
  getApprovalsOverview,
  getConversations,
  getLeadFacets,
  getMailboxes,
  getNotifications,
  listCampaigns,
} from '../api.ts';
import { ROLE_LABELS } from '@coldoutbox/core';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { ErrorNotice, LeadAvatar, SkeletonRows, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import {
  AlertIcon,
  ApprovalsIcon,
  CampaignIcon,
  CheckIcon,
  ClockIcon,
  ImportIcon,
  MailboxIcon,
  PauseIcon,
  ReplyIcon,
  WarnIcon,
} from '../components/icons.ts';
import { n, plural } from '../components/leads.tsx';
import { notificationsKey, useSendingOverview } from '../components/sending.tsx';

/**
 * Home: what needs the person next. New workspaces get the three steps in
 * order (connect inboxes, load leads, launch a campaign); returning users see
 * replies, waiting approvals, paused or held work and warnings first, then the
 * sending state and recent activity. Every figure is the server's own count.
 */
type Attention = {
  key: string;
  icon: ReactNode;
  title: string;
  detail: string;
  to: string;
  action: string;
  tone?: 'warn' | 'down';
};

function ago(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)} h`;
  return formatDateTime(iso);
}

export function WorkspaceHomePage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(workspace.name);
  const can = new Set(workspace.permissions);
  const base = `/w/${workspace.id}`;

  const mailboxes = useQuery({
    queryKey: ['workspace', workspace.id, 'mailboxes'],
    queryFn: () => getMailboxes(workspace.id),
    enabled: can.has('mailboxes.view'),
  });
  const facets = useQuery({
    queryKey: ['workspace', workspace.id, 'home', 'lead-facets'],
    queryFn: () => getLeadFacets(workspace.id),
    enabled: can.has('leads.view'),
  });
  const campaigns = useQuery({
    queryKey: ['workspace', workspace.id, 'campaigns'],
    queryFn: () => listCampaigns(workspace.id),
    enabled: can.has('campaigns.view'),
  });
  const approvals = useQuery({
    queryKey: ['workspace', workspace.id, 'approvals-overview'],
    queryFn: () => getApprovalsOverview(workspace.id),
    enabled: can.has('campaigns.view'),
  });
  const replies = useQuery({
    queryKey: ['workspace', workspace.id, 'inbox', 'home-unread'],
    queryFn: () => getConversations(workspace.id, { unread: true }),
    enabled: can.has('inbox.read'),
    refetchInterval: 60_000,
  });
  const notes = useQuery({
    queryKey: notificationsKey(workspace.id),
    queryFn: () => getNotifications(workspace.id),
    enabled: can.has('notifications.view'),
  });
  const sending = useSendingOverview(workspace.id);

  const mailboxCount = mailboxes.data?.total ?? 0;
  const leadCount = facets.data?.active ?? 0;
  const campaignCount = (campaigns.data?.campaigns.length ?? 0) + (campaigns.data?.archived.length ?? 0);
  const steps = [
    {
      done: mailboxCount > 0,
      title: 'Connect inboxes',
      text: 'Google Workspace or Microsoft 365, each with its own permission.',
      to: `${base}/mailboxes`,
      action: 'Connect a mailbox',
      icon: <MailboxIcon aria-hidden />,
      shown: can.has('mailboxes.view'),
      known: !can.has('mailboxes.view') || mailboxes.data !== undefined,
    },
    {
      done: leadCount > 0,
      title: 'Load leads',
      text: 'Upload a CSV or Excel file and review it before anything is saved.',
      to: `${base}/imports/new`,
      action: 'Import a file',
      icon: <ImportIcon aria-hidden />,
      shown: can.has('leads.import'),
      known: !can.has('leads.view') || facets.data !== undefined,
    },
    {
      done: campaignCount > 0,
      title: 'Launch a campaign',
      text: 'Pick an audience and senders, approve the drafts, simulate, then confirm.',
      to: `${base}/campaigns`,
      action: 'Create a campaign',
      icon: <CampaignIcon aria-hidden />,
      shown: can.has('campaigns.view'),
      known: !can.has('campaigns.view') || campaigns.data !== undefined,
    },
  ].filter((s) => s.shown);
  const stepsKnown = steps.every((s) => s.known);
  const onboarding = stepsKnown && steps.some((s) => !s.done);
  const nextStep = steps.find((s) => !s.done);

  const attention: Attention[] = [];
  const unread = replies.data?.counts.unread ?? 0;
  if (unread > 0)
    attention.push({
      key: 'replies',
      icon: <ReplyIcon aria-hidden />,
      title: plural(unread, 'unread reply', 'unread replies'),
      detail: 'Answer from the same mailbox, mark interest or stop contact.',
      to: `${base}/inbox?unread=1`,
      action: 'Open inbox',
    });
  const awaiting = approvals.data?.campaigns.reduce((s, c) => s + c.awaiting, 0) ?? 0;
  if (awaiting > 0)
    attention.push({
      key: 'approvals',
      icon: <ApprovalsIcon aria-hidden />,
      title: `${plural(awaiting, 'draft')} waiting for approval`,
      detail: 'Nothing sends until a person approves the exact version.',
      to: `${base}/approvals`,
      action: 'Review drafts',
    });
  const counts = sending.data?.counts;
  if (counts && counts.unknown > 0)
    attention.push({
      key: 'unknown',
      icon: <AlertIcon aria-hidden />,
      title: `${plural(counts.unknown, 'message')} with an unknown outcome`,
      detail: 'Held until a person checks the mailbox. Never resent automatically.',
      to: `${base}/campaigns`,
      action: 'Resolve',
      tone: 'down',
    });
  if (counts && counts.held > 0)
    attention.push({
      key: 'held',
      icon: <PauseIcon aria-hidden />,
      title: `${plural(counts.held, 'message')} on hold`,
      detail: 'Each hold has a reason to resolve before it can continue.',
      to: `${base}/protection`,
      action: 'See holds',
      tone: 'warn',
    });
  const paused = campaigns.data?.campaigns.filter((c) => c.runState === 'paused') ?? [];
  if (paused.length > 0)
    attention.push({
      key: 'paused',
      icon: <PauseIcon aria-hidden />,
      title: `${plural(paused.length, 'campaign')} paused`,
      detail: paused
        .map((c) => c.name)
        .slice(0, 3)
        .join(', '),
      to: `${base}/campaigns?tab=paused`,
      action: 'Open',
      tone: 'warn',
    });
  const boxIssues = mailboxes.data?.needsAttention ?? 0;
  if (boxIssues > 0)
    attention.push({
      key: 'mailboxes',
      icon: <WarnIcon aria-hidden />,
      title: `${plural(boxIssues, 'mailbox', 'mailboxes')} need attention`,
      detail: 'Reconnect or review them. Their work is paused meanwhile.',
      to: `${base}/mailboxes`,
      action: 'Open Mailboxes',
      tone: 'warn',
    });
  for (const note of (notes.data?.notifications ?? [])
    .filter((x) => !x.dismissedAt && x.severity === 'urgent')
    .slice(0, 2))
    attention.push({
      key: note.id,
      icon: <AlertIcon aria-hidden />,
      title: note.title,
      detail: note.body,
      to: note.link ?? `${base}/notifications`,
      action: 'Open',
      tone: 'down',
    });
  const attentionLoading =
    (can.has('inbox.read') && replies.isPending) ||
    (can.has('campaigns.view') && approvals.isPending) ||
    sending.isPending;

  const running = campaigns.data?.campaigns.filter((c) => c.runState === 'running').length ?? 0;

  return (
    <div className="home">
      <header className="home__head">
        <div>
          <h1>{workspace.name}</h1>
          <p className="home__greeting">
            You are {workspace.role === 'owner' || workspace.role === 'operator' ? 'an' : 'a'}{' '}
            {ROLE_LABELS[workspace.role]} here.
          </p>
        </div>
        <div className="actions">
          {can.has('leads.import') ? (
            <Link className="btn btn--secondary" to={`${base}/imports/new`}>
              <ImportIcon aria-hidden /> Import leads
            </Link>
          ) : null}
          {can.has('campaigns.view') && campaigns.data?.canCreate ? (
            <Link className="btn btn--primary" to={`${base}/campaigns?new=1`}>
              <CampaignIcon aria-hidden /> New campaign
            </Link>
          ) : null}
        </div>
      </header>

      {!stepsKnown ? (
        <div className="home__grid" aria-busy="true">
          <section className="home__main panel">
            <SkeletonRows rows={4} label="Loading the workspace" />
          </section>
          <aside className="home__side">
            <section className="panel panel--placeholder" aria-hidden="true" />
          </aside>
        </div>
      ) : null}
      {stepsKnown && onboarding ? (
        <section className="onboard cut" aria-labelledby="onboard-title">
          <div className="onboard__head">
            <h2 id="onboard-title">Get set up in three steps</h2>
            <p>
              {steps.filter((s) => s.done).length} of {steps.length} done. Nothing sends until you approve and confirm.
            </p>
          </div>
          <ol className="onboard__steps">
            {steps.map((s, i) => (
              <li
                key={s.title}
                className="onboard__step"
                data-done={s.done || undefined}
                data-next={s === nextStep || undefined}
              >
                <span className="onboard__num" aria-hidden="true">
                  {s.done ? <CheckIcon aria-hidden /> : String(i + 1).padStart(2, '0')}
                </span>
                <div className="onboard__text">
                  <h3>
                    {s.title}
                    {s.done ? <span className="visually-hidden"> (done)</span> : null}
                  </h3>
                  <p>{s.text}</p>
                </div>
                {!s.done ? (
                  <Link
                    className={s === nextStep ? 'btn btn--primary btn--small' : 'btn btn--secondary btn--small'}
                    to={s.to}
                  >
                    {s.icon}
                    {s.action}
                  </Link>
                ) : (
                  <span className="status-text" data-tone="ok">
                    Done
                  </span>
                )}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {stepsKnown ? (
        <div className="home__grid">
          <section className="home__main panel" aria-labelledby="attention-title">
            <div className="card__head">
              <h2 id="attention-title" className="card__title">
                Needs attention
              </h2>
              {attention.length > 0 ? (
                <span className="badge" data-tone="info">
                  {n(attention.length)}
                </span>
              ) : null}
            </div>
            {attentionLoading && attention.length === 0 ? (
              <SkeletonRows rows={3} label="Checking what needs attention" />
            ) : attention.length === 0 ? (
              <div className="home__clear">
                <CheckIcon aria-hidden />
                <p>Nothing needs you right now.</p>
              </div>
            ) : (
              <ul className="attention">
                {attention.map((a) => (
                  <li key={a.key} className="attention__item" data-tone={a.tone}>
                    <span className="attention__icon">{a.icon}</span>
                    <div className="attention__text">
                      <p className="attention__title">{a.title}</p>
                      <p className="attention__detail">{a.detail}</p>
                    </div>
                    <Link className="btn btn--secondary btn--small" to={a.to}>
                      {a.action}
                    </Link>
                  </li>
                ))}
              </ul>
            )}

            {can.has('inbox.read') && (replies.data?.conversations.length ?? 0) > 0 ? (
              <div className="home__replies">
                <div className="card__head">
                  <h3 className="home__sub">Latest unread replies</h3>
                  <Link className="link" to={`${base}/inbox?unread=1`}>
                    All replies
                  </Link>
                </div>
                <ul className="reply-list">
                  {replies.data?.conversations.slice(0, 4).map((c) => {
                    const who =
                      c.leads[0]?.name ?? c.lastFrom?.name ?? c.lastFrom?.address ?? c.participants[0] ?? 'Unknown';
                    return (
                      <li key={c.id}>
                        <Link className="reply-row" to={`${base}/inbox?c=${c.id}`}>
                          <LeadAvatar name={who} />
                          <span className="reply-row__text">
                            <span className="reply-row__top">
                              <span className="reply-row__who">{who}</span>
                              <time className="reply-row__when" dateTime={c.lastMessageAt}>
                                {ago(c.lastMessageAt)}
                              </time>
                            </span>
                            <span className="reply-row__subject">{c.subject || '(no subject)'}</span>
                            {c.preview ? <span className="reply-row__preview">{c.preview}</span> : null}
                          </span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
          </section>

          <aside className="home__side" aria-label="Workspace at a glance">
            {sending.data ? (
              <section className="panel" aria-labelledby="sending-title">
                <div className="card__head">
                  <h2 id="sending-title" className="card__title">
                    Sending
                  </h2>
                  {sending.data.stop.stopped ? (
                    <span className="status-text" data-tone="down">
                      Stopped
                    </span>
                  ) : (
                    <span className="status-text" data-tone={sending.data.outbound === 'off' ? 'muted' : 'ok'}>
                      {sending.data.outbound === 'off'
                        ? 'Off on this server'
                        : sending.data.outbound === 'simulated'
                          ? 'Simulated'
                          : 'Live'}
                    </span>
                  )}
                </div>
                <dl className="mini-stats">
                  <div>
                    <dt>
                      <ClockIcon aria-hidden /> Scheduled
                    </dt>
                    <dd className="num">{n(sending.data.counts.scheduled)}</dd>
                  </div>
                  <div>
                    <dt>Waiting</dt>
                    <dd className="num">{n(sending.data.counts.waiting)}</dd>
                  </div>
                  <div>
                    <dt>On hold</dt>
                    <dd className="num">{n(sending.data.counts.held)}</dd>
                  </div>
                  <div>
                    <dt>Uncertain</dt>
                    <dd className="num">{n(sending.data.counts.unknown)}</dd>
                  </div>
                </dl>
                <p className="panel__fine">{sending.data.outboundExplanation}</p>
                <p className="panel__fine">
                  Daily limit {n(sending.data.dailyLimit)}, {n(sending.data.reserved24h)} reserved in the last 24 hours.
                </p>
              </section>
            ) : sending.isError ? (
              <ErrorNotice error={sending.error} onRetry={() => void sending.refetch()} />
            ) : (
              <section className="panel panel--placeholder" aria-hidden="true" />
            )}

            <section className="panel" aria-labelledby="glance-title">
              <h2 id="glance-title" className="card__title">
                Workspace
              </h2>
              <ul className="glance">
                {can.has('leads.view') ? (
                  <li>
                    <Link to={`${base}/leads`}>
                      <span>Leads</span>
                      <span className="num">{facets.data ? n(facets.data.active) : '–'}</span>
                    </Link>
                  </li>
                ) : null}
                {can.has('mailboxes.view') ? (
                  <li>
                    <Link to={`${base}/mailboxes`}>
                      <span>Mailboxes connected</span>
                      <span className="num">
                        {mailboxes.data ? `${n(mailboxes.data.connected)} of ${n(mailboxes.data.total)}` : '–'}
                      </span>
                    </Link>
                  </li>
                ) : null}
                {can.has('campaigns.view') ? (
                  <li>
                    <Link to={`${base}/campaigns`}>
                      <span>Campaigns sending</span>
                      <span className="num">
                        {campaigns.data ? `${n(running)} of ${n(campaigns.data.campaigns.length)}` : '–'}
                      </span>
                    </Link>
                  </li>
                ) : null}
                <li>
                  <Link to={`${base}/team`}>
                    <span>Team</span>
                    <span className="num">{plural(workspace.memberCount, 'member')}</span>
                  </Link>
                </li>
              </ul>
            </section>

            {can.has('activity.view') ? <RecentActivity workspaceId={workspace.id} /> : null}
          </aside>
        </div>
      ) : null}
    </div>
  );
}

function RecentActivity({ workspaceId }: { workspaceId: string }) {
  const recent = useQuery({
    queryKey: ['workspace', workspaceId, 'activity', 'recent'],
    queryFn: () => getActivity(workspaceId, undefined, 5),
    refetchInterval: 30_000,
  });
  return (
    <section className="panel" aria-labelledby="recent-title">
      <div className="card__head">
        <h2 id="recent-title" className="card__title">
          Recent activity
        </h2>
        <Link to={`/w/${workspaceId}/activity`} className="link">
          See all activity
        </Link>
      </div>
      {recent.isPending ? (
        <SkeletonRows rows={3} label="Loading recent activity" />
      ) : recent.isError ? (
        <ErrorNotice error={recent.error} onRetry={() => void recent.refetch()} />
      ) : recent.data.entries.length === 0 ? (
        <p className="faint">Nothing has happened here yet.</p>
      ) : (
        <ul className="recent">
          {recent.data.entries.map((entry) => (
            <li key={entry.id}>
              <strong>{entry.actionLabel}</strong> <span className="faint">by {entry.actor}</span>{' '}
              <time className="recent__when" dateTime={entry.occurredAt}>
                {ago(entry.occurredAt)}
              </time>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
