import { useQuery } from '@tanstack/react-query';
import type { CSSProperties, ReactNode } from 'react';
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
  HourglassIcon,
  ImportIcon,
  LeadsIcon,
  MailQuestionIcon,
  MailboxIcon,
  PauseIcon,
  ReplyIcon,
  TeamIcon,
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

  // Each step is done only when the thing it names is true today: a mailbox
  // that can send, leads on file, a campaign that was actually launched. A
  // draft that was never launched leaves the last step open.
  const mailboxTotal = mailboxes.data?.total ?? 0;
  const mailboxConnected = mailboxes.data?.connected ?? 0;
  const leadCount = facets.data?.active ?? 0;
  const allCampaigns = [...(campaigns.data?.campaigns ?? []), ...(campaigns.data?.archived ?? [])];
  const launched = allCampaigns.filter((c) => c.runState !== 'not_launched').length;
  const drafts = (campaigns.data?.campaigns ?? []).filter((c) => c.runState === 'not_launched');
  const onlyDraft = drafts.length === 1 ? drafts[0] : undefined;
  const steps: Step[] = [
    {
      key: 'mailboxes',
      done: mailboxConnected > 0,
      title: 'Connect inboxes',
      text:
        mailboxTotal > 0 && mailboxConnected === 0
          ? `${plural(mailboxTotal, 'mailbox', 'mailboxes')} added, none connected. Reconnect one so it can send.`
          : mailboxConnected > 0
            ? `${plural(mailboxConnected, 'mailbox', 'mailboxes')} connected.`
            : 'Google Workspace or Microsoft 365, each with its own permission.',
      to: `${base}/mailboxes`,
      action: mailboxTotal > 0 ? 'Open Mailboxes' : 'Connect a mailbox',
      icon: <MailboxIcon aria-hidden />,
      shown: can.has('mailboxes.view'),
      known: !can.has('mailboxes.view') || mailboxes.data !== undefined,
    },
    {
      key: 'leads',
      done: leadCount > 0,
      title: 'Load leads',
      text:
        leadCount > 0
          ? `${plural(leadCount, 'lead')} on file.`
          : 'Upload a CSV or Excel file and review it before anything is saved.',
      to: `${base}/imports/new`,
      action: 'Import a file',
      icon: <ImportIcon aria-hidden />,
      shown: can.has('leads.import'),
      known: !can.has('leads.view') || facets.data !== undefined,
    },
    {
      key: 'launch',
      done: launched > 0,
      title: 'Launch a campaign',
      text:
        launched > 0
          ? `${plural(launched, 'campaign')} launched.`
          : drafts.length > 0
            ? `${plural(drafts.length, 'draft')} not launched yet. Approve the messages, simulate, then confirm.`
            : 'Pick an audience and senders, approve the drafts, simulate, then confirm.',
      to: onlyDraft ? `${base}/campaigns/${onlyDraft.id}` : `${base}/campaigns`,
      action: onlyDraft ? 'Continue the draft' : drafts.length > 0 ? 'Open drafts' : 'Create a campaign',
      icon: <CampaignIcon aria-hidden />,
      shown: can.has('campaigns.view'),
      known: !can.has('campaigns.view') || campaigns.data !== undefined,
    },
  ].filter((s) => s.shown);
  const stepsKnown = steps.every((s) => s.known);
  const onboarding = stepsKnown && steps.some((s) => !s.done);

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
          <div className="home__main">
            <section className="panel">
              <SkeletonRows rows={4} label="Loading the workspace" />
            </section>
          </div>
          <aside className="home__side">
            <section className="panel panel--placeholder" aria-hidden="true" />
          </aside>
        </div>
      ) : (
        <div className="home__grid">
          <div className="home__main">
            <section className="panel home__attention" aria-labelledby="attention-title">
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

            {can.has('activity.view') ? <RecentActivity workspaceId={workspace.id} /> : null}
          </div>

          <aside className="home__side" aria-label="Workspace at a glance">
            {onboarding ? <GettingStarted steps={steps} /> : null}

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
                    <dt>
                      <HourglassIcon aria-hidden /> Waiting
                    </dt>
                    <dd className="num">{n(sending.data.counts.waiting)}</dd>
                  </div>
                  <div data-warn={sending.data.counts.held > 0 || undefined}>
                    <dt>
                      <PauseIcon aria-hidden /> On hold
                    </dt>
                    <dd className="num">{n(sending.data.counts.held)}</dd>
                  </div>
                  <div data-down={sending.data.counts.unknown > 0 || undefined}>
                    <dt>
                      <MailQuestionIcon aria-hidden /> Uncertain
                    </dt>
                    <dd className="num">{n(sending.data.counts.unknown)}</dd>
                  </div>
                </dl>
                <div className="sending-limit">
                  <p className="sending-limit__text">
                    <Link className="link" to={`/w/${workspace.id}/sending/limits`}>
                      Global workspace limit
                    </Link>
                    <span className="num">
                      {n(sending.data.reserved24h)} of {n(sending.data.dailyLimit)} used in the last 24 hours
                    </span>
                  </p>
                  <span className="sending-limit__track" aria-hidden="true">
                    <span
                      className="sending-limit__fill"
                      style={
                        {
                          '--share': String(
                            sending.data.dailyLimit > 0
                              ? Math.min(1, sending.data.reserved24h / sending.data.dailyLimit)
                              : 0,
                          ),
                        } as CSSProperties
                      }
                    />
                  </span>
                </div>
                <p className="panel__fine">{sending.data.outboundExplanation}</p>
              </section>
            ) : sending.isError ? (
              <ErrorNotice error={sending.error} onRetry={() => void sending.refetch()} />
            ) : (
              <section className="panel panel--placeholder" aria-hidden="true" />
            )}

            <section className="panel home__glance" aria-labelledby="glance-title">
              <h2 id="glance-title" className="card__title">
                Workspace statistics
              </h2>
              <ul className="glance">
                {can.has('leads.view') ? (
                  <li>
                    <Link to={`${base}/leads`}>
                      <LeadsIcon aria-hidden />
                      <span>Leads</span>
                      <span className="num">{facets.data ? n(facets.data.active) : '–'}</span>
                    </Link>
                  </li>
                ) : null}
                {can.has('mailboxes.view') ? (
                  <li>
                    <Link to={`${base}/mailboxes`}>
                      <MailboxIcon aria-hidden />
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
                      <CampaignIcon aria-hidden />
                      <span>Campaigns sending</span>
                      <span className="num">
                        {campaigns.data ? `${n(running)} of ${n(campaigns.data.campaigns.length)}` : '–'}
                      </span>
                    </Link>
                  </li>
                ) : null}
                <li>
                  <Link to={`${base}/team`}>
                    <TeamIcon aria-hidden />
                    <span>Team</span>
                    <span className="num">{plural(workspace.memberCount, 'member')}</span>
                  </Link>
                </li>
              </ul>
            </section>
          </aside>
        </div>
      )}
    </div>
  );
}

interface Step {
  key: string;
  done: boolean;
  title: string;
  text: string;
  to: string;
  action: string;
  icon: ReactNode;
  shown: boolean;
  known: boolean;
}

/**
 * The set-up checklist: a ring with the share done, each step with its real
 * state, and one primary action on the first open step. Other open steps keep
 * a plain link so every step stays reachable in any order.
 */
function GettingStarted({ steps }: { steps: Step[] }) {
  const done = steps.filter((s) => s.done).length;
  const next = steps.find((s) => !s.done);
  const share = steps.length === 0 ? 0 : done / steps.length;
  return (
    <section className="panel setup" aria-labelledby="onboard-title">
      <div className="setup__head">
        <svg className="setup__ring" viewBox="0 0 44 44" aria-hidden="true">
          <circle className="setup__ring-track" cx="22" cy="22" r="18" pathLength={100} />
          <circle
            className="setup__ring-fill"
            cx="22"
            cy="22"
            r="18"
            pathLength={100}
            style={{ '--progress': String(100 - share * 100) } as CSSProperties}
          />
        </svg>
        <div>
          <h2 id="onboard-title" className="card__title">
            Get set up
          </h2>
          <p className="setup__count">
            {done} of {steps.length} done. Nothing sends until you approve and confirm.
          </p>
        </div>
      </div>
      <ol className="setup__steps">
        {steps.map((s, i) => (
          <li key={s.key} className="setup__step" data-done={s.done || undefined} data-next={s === next || undefined}>
            <span className="setup__mark" aria-hidden="true">
              {s.done ? <CheckIcon aria-hidden /> : String(i + 1)}
            </span>
            <div className="setup__text">
              <h3>
                {s.title}
                <span className="visually-hidden">{s.done ? ' (done)' : ' (not done yet)'}</span>
              </h3>
              <p>{s.text}</p>
              {s.done ? null : s === next ? (
                <Link className="btn btn--primary btn--small setup__action" to={s.to}>
                  {s.icon}
                  {s.action}
                </Link>
              ) : (
                <Link className="link setup__link" to={s.to}>
                  {s.action}
                </Link>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function RecentActivity({ workspaceId }: { workspaceId: string }) {
  const recent = useQuery({
    queryKey: ['workspace', workspaceId, 'activity', 'recent'],
    queryFn: () => getActivity(workspaceId, undefined, 8),
    refetchInterval: 30_000,
  });
  return (
    <section className="panel home__recent" aria-labelledby="recent-title">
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
            <li key={entry.id} className="recent__item">
              <span className="recent__dot" aria-hidden="true" />
              <span className="recent__text">
                <strong>{entry.actionLabel}</strong> <span className="faint">by {entry.actor}</span>
              </span>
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
