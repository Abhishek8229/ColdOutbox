import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { CampaignRun, CampaignStatus, IntentRowView } from '@coldoutbox/contracts';
import { STEP_LABELS } from '@coldoutbox/core';
import {
  campaignRunAction,
  getCampaign,
  getCampaignMessages,
  getCampaignRun,
  getCampaignStatus,
  launchCampaign,
  resolveMessage,
} from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { OkIcon, WarnIcon } from '../components/icons.ts';
import { Badge, n, plural, type Tone } from '../components/leads.tsx';
import { RestoreReleasePanel } from './RestoreReleasePanel.tsx';

const RUN_LABEL: Record<CampaignRun['runState'], { label: string; tone: Tone }> = {
  not_launched: { label: 'Not launched', tone: 'muted' },
  running: { label: 'Sending', tone: 'ok' },
  paused: { label: 'Paused', tone: 'warn' },
  cancelled: { label: 'Cancelled', tone: 'down' },
  completed: { label: 'Finished', tone: 'info' },
};

const STATUS_TONE: Record<IntentRowView['status'], Tone> = {
  waiting: 'muted',
  scheduled: 'info',
  held: 'warn',
  submitting: 'info',
  accepted: 'info',
  sent: 'ok',
  unknown: 'down',
  failed: 'down',
  cancelled: 'muted',
};

const TABS = [
  ['upcoming', 'Upcoming'],
  ['held', 'On hold'],
  ['unknown', 'Uncertain'],
  ['sent', 'Sent'],
  ['failed', 'Refused'],
  ['cancelled', 'Cancelled'],
  ['all', 'All'],
] as const;

/**
 * The polled figures that can change who may be launched. Progress through the queue (scheduled to sent)
 * does not, so it does not make the page check every recipient again.
 */
function readinessMark(s: CampaignStatus): string {
  const total = Object.values(s.counts).reduce((sum, count) => sum + count, 0);
  return [s.revision, s.runState, s.outbound, s.workspaceStopped, total, s.counts.held, s.counts.cancelled].join('|');
}

/**
 * A campaign's sending (S06): launch after the checks, pause, resume and
 * cancel, what is scheduled, held, sent or uncertain and why. Every message is
 * checked again by the worker just before it goes out; this page shows the
 * server's answer.
 */
export function CampaignSendingPage() {
  const { workspace } = useWorkspaceOutlet();
  const { campaignId = '' } = useParams();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const tab = params.get('status') ?? 'upcoming';
  const page = Number(params.get('page') ?? '1') || 1;
  const key = [...workspaceKey(workspace.id), 'campaign-sending', campaignId] as const;
  const detail = useQuery({
    queryKey: [...key, 'detail'],
    queryFn: () => getCampaign(workspace.id, campaignId),
  });
  const run = useQuery({
    queryKey: [...key, 'run'],
    queryFn: () => getCampaignStatus(workspace.id, campaignId),
    refetchInterval: (q) => (q.state.data?.runState === 'running' ? 10_000 : 30_000),
  });
  // Checking every recipient is the costly part, so it is not polled. It is read on open, after an action
  // here (the invalidation below), before a confirmation, and when the polled figures above change it.
  // One query throughout, so the last check stays on screen when a newer one fails.
  const mark = run.data ? readinessMark(run.data) : null;
  const checked = useQuery({
    queryKey: [...key, 'readiness'],
    queryFn: () => getCampaignRun(workspace.id, campaignId),
    enabled: mark !== null,
    gcTime: 0,
  });
  const { refetch: recheck } = checked;
  const checkedMark = useRef(mark);
  useEffect(() => {
    if (mark !== null && checkedMark.current !== null && checkedMark.current !== mark)
      void recheck({ cancelRefetch: false });
    checkedMark.current = mark;
  }, [mark, recheck]);
  const messages = useQuery({
    queryKey: [...key, 'messages', tab, page],
    queryFn: () => getCampaignMessages(workspace.id, campaignId, tab, page),
    refetchInterval: run.data?.runState === 'running' ? 10_000 : false,
  });
  useDocumentTitle(`Sending · ${detail.data?.name ?? 'Campaign'}`);
  const refresh = () => client.invalidateQueries({ queryKey: key });

  if (detail.isPending || run.isPending) return <SkeletonRows rows={5} label="Loading sending" />;
  // Only a first read replaces the page. A later refresh that fails leaves what was read, with a notice.
  if (!detail.data) return <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />;
  if (!run.data) return <ErrorNotice error={run.error} onRetry={() => void run.refetch()} />;
  if (!checked.data) {
    if (checked.isError) return <ErrorNotice error={checked.error} onRetry={() => void checked.refetch()} />;
    return <SkeletonRows rows={5} label="Checking recipients" />;
  }
  const failed = [detail, run, checked].find((q) => q.isError);
  const d = detail.data;
  // While a newer check is loading or has failed, the last figures stay on screen but launching is off.
  const r: CampaignRun = {
    ...run.data,
    readiness: checked.data.readiness,
    can: { ...run.data.can, launch: !checked.isFetching && !checked.isError && checked.data.can.launch },
  };
  /** Read the campaign and every recipient again before showing a confirmation. */
  const review = async () => {
    const [campaign, fresh] = await Promise.all([detail.refetch(), checked.refetch()]);
    return !campaign.isError && !fresh.isError && fresh.data?.can.launch === true;
  };
  const state = RUN_LABEL[r.runState];

  const blockers = r.readiness.blockers;
  // The server repeats the "sending is off" explanation as a launch blocker; show it once.
  const showOutbound = r.outbound !== 'live' && !blockers.includes(d.sending.explanation);

  return (
    <div className="stack sending-page">
      <div className="builder-head">
        <p className="crumbs">
          <Link to={`/w/${workspace.id}/campaigns`}>Campaigns</Link> /{' '}
          <Link to={`/w/${workspace.id}/campaigns/${d.id}?step=review`}>{d.name}</Link>
        </p>
        <header className="tool-head">
          <div>
            <div className="sending-title">
              <h1 className="tool-head__title">Sending</h1>
              <Badge tone={state.tone}>{state.label}</Badge>
            </div>
            <p className="tool-head__lead">
              {r.launchedAt ? `Launched ${formatDateTime(r.launchedAt)}. ` : 'Not launched yet. '}
              {r.nextDueAt && r.runState === 'running'
                ? `Next message due ${r.nextDueEstimated ? 'no earlier than ' : ''}${formatDateTime(r.nextDueAt)}.`
                : ''}
            </p>
          </div>
          <RunControls workspaceId={workspace.id} campaignId={d.id} run={r} onDone={refresh} />
        </header>
      </div>

      {failed ? (
        <ErrorNotice error={failed.error} onRetry={() => void failed.refetch()}>
          This page could not be updated, so it may be out of date. {errorText(failed.error)}
        </ErrorNotice>
      ) : null}
      {showOutbound ? <p className="notice">{d.sending.explanation}</p> : null}
      {r.workspaceStopped ? (
        <p className="notice notice--error">
          The emergency stop is on for this workspace. Nothing leaves until someone resumes sending.
        </p>
      ) : null}
      {r.safety ? <SafetyCard run={r} /> : null}

      <div className="sending-layout">
        <div className="sending-layout__main">
          <section className="sending-panel" aria-labelledby="counts-title">
            <div className="sending-panel__head">
              <h2 id="counts-title" className="sending-panel__title">
                Messages
              </h2>
              {r.gradual.enabled ? (
                <p className="readout">
                  Gradual sending: {n(r.gradual.todayLimit)} today{r.gradual.frozen ? ', frozen after a warning' : ''}
                </p>
              ) : null}
            </div>
            <div className="send-stats">
              {COUNT_GROUPS.map((g) => (
                <div key={g.label} className="send-stats__group" data-group={g.tone}>
                  <p className="send-stats__label">{g.label}</p>
                  <dl className="send-stats__items">
                    {g.items.map(([k, label]) => (
                      <div key={k} className="send-stats__item" data-zero={r.counts[k] === 0 ? '' : undefined}>
                        <dt>{label}</dt>
                        <dd>{n(r.counts[k])}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}
            </div>
            <details className="sending-fine">
              <summary>What “accepted” and “sent” mean</summary>
              <p>
                A provider accepting a message is not proof of delivery, and never means it reached the inbox. A message
                counts as sent once it appears in the mailbox’s Sent folder in its conversation.
              </p>
            </details>
            {r.reasons.length > 0 ? (
              <>
                <h3 className="subhead">Reasons</h3>
                <ul className="flag-list">
                  {r.reasons.map((x) => (
                    <li key={`${x.status}-${x.reason}`}>
                      <span className="flag-list__count">{n(x.count)}</span> {x.label}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </section>

          {r.can.resolve && r.reasons.some((x) => x.reason === 'restored_from_backup') ? (
            <RestoreReleasePanel workspaceId={workspace.id} campaignId={d.id} queryKey={key} onDone={refresh} />
          ) : null}

          <section className="sending-panel" aria-labelledby="list-title">
            <div className="sending-panel__head">
              <h2 id="list-title" className="sending-panel__title">
                Message list
              </h2>
            </div>
            <div className="view-tabs sending-tabs" role="group" aria-label="Show">
              {TABS.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className="tab"
                  aria-pressed={tab === value}
                  onClick={() => {
                    setParams({ status: value });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {messages.isPending ? (
              <SkeletonRows rows={3} label="Loading messages" />
            ) : messages.isError ? (
              <ErrorNotice error={messages.error} onRetry={() => void messages.refetch()} />
            ) : messages.data.rows.length === 0 ? (
              <div className="sending-none">
                <p className="sending-none__title">No messages here.</p>
                <p className="faint">
                  {r.runState === 'not_launched'
                    ? 'Messages are listed once the campaign is launched.'
                    : 'Try another group above.'}
                </p>
              </div>
            ) : (
              <>
                <div className="table-scroll sending-table">
                  <table className="grid">
                    <thead>
                      <tr>
                        <th scope="col">Person</th>
                        <th scope="col">Step</th>
                        <th scope="col">Status</th>
                        <th scope="col">When</th>
                        <th scope="col">Mailbox</th>
                        <th scope="col">
                          <span className="visually-hidden">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {messages.data.rows.map((m) => (
                        <MessageRow
                          key={m.id}
                          workspaceId={workspace.id}
                          message={m}
                          canResolve={r.can.resolve}
                          onDone={refresh}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
                {messages.data.pageCount > 1 ? (
                  <div className="actions">
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      disabled={page <= 1}
                      onClick={() => {
                        setParams({ status: tab, page: String(page - 1) });
                      }}
                    >
                      Previous
                    </button>
                    <span className="readout">
                      Page {n(page)} of {n(messages.data.pageCount)}
                    </span>
                    <button
                      type="button"
                      className="btn btn--secondary btn--small"
                      disabled={page >= messages.data.pageCount}
                      onClick={() => {
                        setParams({ status: tab, page: String(page + 1) });
                      }}
                    >
                      Next
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </div>
        <aside className="sending-layout__side" aria-label="Launch">
          <LaunchCard
            workspaceId={workspace.id}
            campaignId={d.id}
            revision={d.revision}
            run={r}
            mailboxes={d.mailboxes.filter((m) => m.selected).map((m) => m.email)}
            onReview={review}
            onDone={refresh}
          />
        </aside>
      </div>
    </div>
  );
}

const COUNT_GROUPS: {
  label: string;
  tone: 'queue' | 'attention' | 'done';
  items: [keyof CampaignRun['counts'], string][];
}[] = [
  {
    label: 'In the queue',
    tone: 'queue',
    items: [
      ['scheduled', 'Scheduled'],
      ['waiting', 'Waiting for previous step'],
      ['submitting', 'Sending now'],
    ],
  },
  {
    label: 'Needs a look',
    tone: 'attention',
    items: [
      ['held', 'On hold'],
      ['unknown', 'Uncertain'],
      ['failed', 'Refused'],
    ],
  },
  {
    label: 'Handed over',
    tone: 'done',
    items: [
      ['accepted', 'Accepted, not yet in Sent'],
      ['sent', 'Sent'],
      ['cancelled', 'Cancelled'],
    ],
  },
];

function SafetyCard({ run }: { run: CampaignRun }) {
  const s = run.safety;
  if (!s) return null;
  return (
    <section className="notice notice--error" aria-labelledby="safety-title">
      <h2 id="safety-title" className="card__title">
        Paused by a safety rule
      </h2>
      <p>
        {plural(s.failures, 'permanent address failure')} among the last {plural(s.sample, 'person', 'people')} whose
        first message was accepted. The campaign stays paused until a person reviews the evidence and resumes it, saying
        what was checked. Rule {s.rule}
        {s.at ? `, ${formatDateTime(s.at)}` : ''}. These thresholds are product safeguards, not provider allowances.
      </p>
    </section>
  );
}

function LaunchCard({
  workspaceId,
  campaignId,
  revision,
  run,
  mailboxes,
  onReview,
  onDone,
}: {
  workspaceId: string;
  campaignId: string;
  revision: number;
  run: CampaignRun;
  mailboxes: string[];
  onReview: () => Promise<boolean>;
  onDone: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const titleId = useId();
  const first = run.runState === 'not_launched' || run.runState === 'completed';
  const launch = useMutation({
    mutationFn: () =>
      launchCampaign(workspaceId, campaignId, {
        expectedRevision: revision,
        confirmPeople: run.readiness.ready,
        confirmPlan: run.readiness.planDigest,
      }),
    onSuccess: async () => {
      setOpen(false);
      await onDone();
    },
    // A refused launch shows the current figures, to be confirmed again.
    onError: onDone,
  });
  const rd = run.readiness;
  return (
    <section
      className="sending-panel launch-panel"
      aria-labelledby={titleId}
      data-ready={run.can.launch ? '' : undefined}
    >
      <div className="sending-panel__head">
        <h2 id={titleId} className="sending-panel__title">
          {first ? 'Launch' : 'Apply new approvals'}
        </h2>
      </div>
      <dl className="launch-panel__figures">
        <div>
          <dt>{rd.ready === 1 ? 'Person ready' : 'People ready'}</dt>
          <dd>{n(rd.ready)}</dd>
        </div>
        <div>
          <dt>{rd.messages === 1 ? 'Planned message' : 'Planned messages'}</dt>
          <dd>{n(rd.messages)}</dd>
        </div>
        {rd.refreshMessages > rd.replaceMessages ? (
          <div>
            <dt>Held, to put back</dt>
            <dd>{n(rd.refreshMessages - rd.replaceMessages)}</dd>
          </div>
        ) : null}
        {rd.replaceMessages > 0 ? (
          <div>
            <dt>Scheduled, to update</dt>
            <dd>{n(rd.replaceMessages)}</dd>
          </div>
        ) : null}
        {rd.alreadyLaunched > 0 ? (
          <div>
            <dt>Already launched</dt>
            <dd>{n(rd.alreadyLaunched)}</dd>
          </div>
        ) : null}
      </dl>
      {rd.blockers.length > 0 ? (
        <ul className="launch-panel__blockers" aria-label="Not ready">
          {rd.blockers.map((b) => (
            <li key={b}>
              <WarnIcon aria-hidden />
              <span>{b}</span>
            </li>
          ))}
        </ul>
      ) : run.can.launch ? (
        <p className="launch-panel__ok">
          <OkIcon aria-hidden />
          Ready. Every check passes for the people above.
        </p>
      ) : null}
      {rd.notes.length > 0 ? (
        <ul className="plain-list faint">
          {rd.notes.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        className="btn btn--primary launch-panel__cta"
        disabled={!run.can.launch || reviewing}
        onClick={() => {
          launch.reset();
          setReviewing(true);
          void onReview()
            .then(setOpen)
            .finally(() => {
              setReviewing(false);
            });
        }}
      >
        {first ? 'Launch campaign' : 'Apply approvals'}
      </button>
      <details className="sending-fine">
        <summary>Who is launched</summary>
        <p>
          Only people who are eligible, have every planned message approved and an assigned mailbox with send permission
          are launched. An imported address is never permission. New list members and later approvals join only when you
          apply them here.
        </p>
      </details>
      <ConfirmDialog
        open={open}
        title={first ? 'Launch this campaign?' : 'Apply new approvals?'}
        confirmLabel={first ? `Launch for ${plural(rd.ready, 'person', 'people')}` : 'Apply approvals'}
        tone="primary"
        busy={launch.isPending}
        confirmDisabled={!run.can.launch}
        error={launch.isError ? errorText(launch.error) : null}
        onConfirm={() => {
          launch.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <ul className="plain-list">
          <li>
            {plural(rd.messages, 'message')} in total, never more. Any that no longer fit before the end date are held,
            not sent.
          </li>
          <li>
            {plural(rd.ready, 'newly eligible, approved person', 'newly eligible, approved people')}:{' '}
            {plural(rd.messages - rd.refreshMessages, 'new message')}.
          </li>
          {rd.refreshMessages > rd.replaceMessages ? (
            <li>
              {plural(rd.refreshMessages - rd.replaceMessages, 'previously held message')}
              {rd.replaceMessages > 0 ? null : <> to {plural(rd.refreshPeople, 'person', 'people')}</>} put back on the
              schedule.
            </li>
          ) : null}
          {rd.replaceMessages > 0 ? (
            <li>
              {plural(rd.replaceMessages, 'unsent message')} still on the schedule changed to the newly approved text.
              Applying sends nothing, and no message moves earlier.
            </li>
          ) : null}
          <li>
            From {mailboxes.length > 0 ? mailboxes.join(', ') : 'no mailbox'}. A message never moves to another mailbox.
          </li>
          <li>
            Follow-ups go only after the previous step is in the Sent folder, in the same conversation. A reply, bounce,
            opt-out or stop cancels or holds the rest.
          </li>
          <li>Every limit, hold and approval is checked again just before each message goes out.</li>
        </ul>
        <p className="faint">Added under every campaign message: “{run.footer}”</p>
      </ConfirmDialog>
    </section>
  );
}

function RunControls({
  workspaceId,
  campaignId,
  run,
  onDone,
}: {
  workspaceId: string;
  campaignId: string;
  run: CampaignRun;
  onDone: () => Promise<void>;
}) {
  const [pending, setPending] = useState<'pause' | 'resume' | 'cancel' | null>(null);
  const [note, setNote] = useState('');
  const noteId = useId();
  const act = useMutation({
    mutationFn: (a: 'pause' | 'resume' | 'cancel') =>
      campaignRunAction(workspaceId, campaignId, a, note.trim() || undefined),
    onSuccess: async () => {
      setPending(null);
      setNote('');
      await onDone();
    },
  });
  if (!run.can.pause && !run.can.resume && !run.can.cancel) return null;
  const needsNote = pending === 'resume' && run.pauseReason === 'safety';
  return (
    <div className="actions">
      {run.can.pause ? (
        <button
          type="button"
          className="btn btn--secondary"
          onClick={() => {
            setPending('pause');
          }}
        >
          Pause sending
        </button>
      ) : null}
      {run.can.resume ? (
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => {
            setPending('resume');
          }}
        >
          Resume sending
        </button>
      ) : null}
      {run.can.cancel ? (
        <button
          type="button"
          className="btn btn--danger"
          onClick={() => {
            setPending('cancel');
          }}
        >
          Cancel sending
        </button>
      ) : null}
      <ConfirmDialog
        open={pending !== null}
        title={
          pending === 'pause'
            ? 'Pause this campaign?'
            : pending === 'resume'
              ? 'Resume this campaign?'
              : 'Cancel this campaign’s sending?'
        }
        confirmLabel={pending === 'pause' ? 'Pause' : pending === 'resume' ? 'Resume' : 'Cancel sending'}
        tone={pending === 'cancel' ? 'danger' : 'primary'}
        busy={act.isPending}
        confirmDisabled={needsNote && note.trim().length < 3}
        error={act.isError ? errorText(act.error) : null}
        onConfirm={() => {
          if (pending) act.mutate(pending);
        }}
        onClose={() => {
          setPending(null);
        }}
      >
        <p>
          {pending === 'pause'
            ? 'Nothing more from this campaign goes out until someone resumes it. A message already handed to a provider may still arrive.'
            : pending === 'resume'
              ? 'Scheduled and held messages are checked again one by one before they go out; anything still blocked stays held with its reason.'
              : 'Every message not yet sent is cancelled for good and the people are released for other campaigns. Sent messages keep their history.'}
        </p>
        {pending === 'resume' || pending === 'pause' ? (
          <div className="field">
            <label htmlFor={noteId}>
              {needsNote ? 'What you checked (required after a safety pause)' : 'Note (optional)'}
            </label>
            <input
              id={noteId}
              className="input"
              maxLength={300}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}

function MessageRow({
  workspaceId,
  message: m,
  canResolve,
  onDone,
}: {
  workspaceId: string;
  message: IntentRowView;
  canResolve: boolean;
  onDone: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<'sent' | 'not_sent'>('not_sent');
  const [note, setNote] = useState('');
  const noteId = useId();
  const resolve = useMutation({
    mutationFn: () => resolveMessage(workspaceId, m.id, outcome, note.trim()),
    onSuccess: async () => {
      setOpen(false);
      await onDone();
    },
  });
  const when = m.sentAt ?? m.acceptedAt ?? m.submittedAt ?? m.dueAt;
  return (
    <tr>
      <th scope="row">
        {m.leadName ?? m.recipient}
        <span className="cell-sub">{m.recipient}</span>
      </th>
      <td>{m.step ? STEP_LABELS[m.step] : '—'}</td>
      <td>
        <Badge tone={STATUS_TONE[m.status]}>{m.statusLabel}</Badge>
        {m.reasonText ? <span className="cell-sub">{m.reasonText}</span> : null}
      </td>
      <td>
        {when ? (
          `${m.dueEstimated && when === m.dueAt ? 'Not before ' : ''}${formatDateTime(when)}`
        ) : (
          <span className="faint">{m.status === 'scheduled' ? 'No confirmed time' : 'After the previous step'}</span>
        )}
      </td>
      <td>
        {m.sender}
        {m.simulated ? <span className="cell-sub">Simulated</span> : null}
      </td>
      <td>
        {canResolve && (m.status === 'unknown' || m.status === 'accepted') ? (
          <>
            <button
              type="button"
              className="btn btn--secondary btn--small"
              onClick={() => {
                setOpen(true);
              }}
            >
              Record outcome
            </button>
            <ConfirmDialog
              open={open}
              title="What did the mailbox show?"
              confirmLabel="Record"
              tone="primary"
              busy={resolve.isPending}
              confirmDisabled={note.trim().length < 3}
              error={resolve.isError ? errorText(resolve.error) : null}
              onConfirm={() => {
                resolve.mutate();
              }}
              onClose={() => {
                setOpen(false);
              }}
            >
              <p>
                Check the Sent folder of {m.sender} for this message to {m.recipient}. ColdOutbox never sends it again
                automatically. A missing Sent item alone does not prove it was not sent.
              </p>
              <fieldset className="stack stack--tight">
                <legend className="visually-hidden">Outcome</legend>
                <label className="check">
                  <input
                    type="radio"
                    name={`${noteId}-outcome`}
                    checked={outcome === 'sent'}
                    onChange={() => {
                      setOutcome('sent');
                    }}
                  />{' '}
                  It is in the Sent folder: it was sent
                </label>
                <label className="check">
                  <input
                    type="radio"
                    name={`${noteId}-outcome`}
                    checked={outcome === 'not_sent'}
                    onChange={() => {
                      setOutcome('not_sent');
                    }}
                  />{' '}
                  It was not sent: cancel it and the steps after it
                </label>
              </fieldset>
              <div className="field">
                <label htmlFor={noteId}>What you checked</label>
                <input
                  id={noteId}
                  className="input"
                  maxLength={300}
                  value={note}
                  onChange={(e) => {
                    setNote(e.target.value);
                  }}
                />
              </div>
            </ConfirmDialog>
          </>
        ) : null}
      </td>
    </tr>
  );
}
