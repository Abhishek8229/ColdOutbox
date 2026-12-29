import { useState } from 'react';
import { Link } from 'react-router';
import type { RampActionRequest, WarmupOverview } from '@coldoutbox/contracts';
import { warmupRampAction } from '../../api.ts';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { errorText } from '../common.tsx';
import { Badge, formatDay, n, plural } from '../leads.tsx';
import { useWarmupMutation, type WarmupMailbox } from './data.ts';

const STATUS = {
  scheduled: { text: 'Starts soon', tone: 'info' },
  ramping: { text: 'Ramping', tone: 'info' },
  at_target: { text: 'At target', tone: 'ok' },
  paused: { text: 'Paused', tone: 'muted' },
  held: { text: 'Held after a warning', tone: 'warn' },
} as const;

export function Overview({ workspaceId, data }: { workspaceId: string; data: WarmupOverview }) {
  const [stopping, setStopping] = useState<WarmupMailbox | null>(null);
  const act = useWarmupMutation(
    workspaceId,
    (input: RampActionRequest) => warmupRampAction(workspaceId, input),
    () => {
      setStopping(null);
    },
  );
  const ramped = data.mailboxes.filter((m) => m.ramp);
  const unpaused = ramped.filter((m) => m.ramp?.status !== 'paused');
  const without = data.mailboxes.length - ramped.length;
  const send = (mailboxes: WarmupMailbox[], action: RampActionRequest['action']) => {
    if (!act.isPending) act.mutate({ mailboxIds: mailboxes.map((m) => m.id), action });
  };
  return (
    <div className="stack">
      <section className="stack stack--tight" aria-labelledby="warmup-ramps">
        <div className="card__head">
          <h2 id="warmup-ramps" className="card__title">
            Mailbox ramps
          </h2>
          {data.can.pause && unpaused.length > 0 ? (
            <button
              type="button"
              className="btn btn--secondary btn--small"
              disabled={act.isPending}
              onClick={() => {
                send(unpaused, 'pause');
              }}
            >
              Pause all
            </button>
          ) : null}
        </div>
        <p className="faint">
          The allowance is the most a mailbox may send in 24 hours, not a quota. Nothing is sent to fill it.
        </p>
        {act.isError && !stopping ? (
          <p className="notice notice--error" role="alert">
            {errorText(act.error)}
          </p>
        ) : null}
        {ramped.length === 0 ? (
          <p className="notice">
            No mailbox has a ramp yet.{' '}
            {data.mailboxes.length === 0 ? (
              <Link to={`/w/${workspaceId}/mailboxes`}>Connect a mailbox</Link>
            ) : (
              <Link to="?tab=plan">Set one up in Sending Plan</Link>
            )}
          </p>
        ) : (
          <ul className="warmup-cards">
            {ramped.map((m) => (
              <RampCard
                key={m.id}
                mailbox={m}
                can={data.can}
                busy={act.isPending}
                onAction={(action) => {
                  if (action === 'stop') {
                    act.reset();
                    setStopping(m);
                  } else send([m], action);
                }}
              />
            ))}
          </ul>
        )}
        {ramped.length > 0 && without > 0 ? (
          <p className="faint">
            {plural(without, 'mailbox', 'mailboxes')} without a ramp {without === 1 ? 'uses its' : 'use their'} normal
            daily limit.
          </p>
        ) : null}
      </section>

      <Results mailboxes={data.mailboxes} />

      <ConfirmDialog
        open={stopping !== null}
        title="Stop this ramp?"
        confirmLabel="Stop ramp"
        busy={act.isPending}
        error={act.isError ? errorText(act.error) : null}
        onConfirm={() => {
          if (stopping) send([stopping], 'stop');
        }}
        onClose={() => {
          setStopping(null);
        }}
      >
        <p>
          The ramp for <strong>{stopping?.email}</strong> is removed and the mailbox returns to its normal limit of{' '}
          {n(stopping?.dailyLimit ?? 0)} a day, so more mail may leave.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function RampCard({
  mailbox: m,
  can,
  busy,
  onAction,
}: {
  mailbox: WarmupMailbox;
  can: WarmupOverview['can'];
  busy: boolean;
  onAction: (action: RampActionRequest['action']) => void;
}) {
  const ramp = m.ramp;
  if (!ramp) return null;
  const status = STATUS[ramp.status];
  const capped = ramp.allowance > m.dailyLimit;
  return (
    <li className="card warmup-card" aria-label={m.email}>
      <div className="card__head">
        <h3 className="warmup-card__email">{m.email}</h3>
        <Badge tone={status.tone}>{status.text}</Badge>
      </div>
      <dl className="facts">
        <div>
          <dt>Ramp day</dt>
          <dd>
            Day {n(ramp.day)} of {n(ramp.durationDays)}
          </dd>
        </div>
        <div>
          <dt>Allowance today</dt>
          <dd>
            {n(Math.min(ramp.allowance, m.dailyLimit))}
            {capped ? <span className="cell-sub">Held down by the mailbox’s normal limit</span> : null}
          </dd>
        </div>
        <div>
          <dt>Used in last 24 h</dt>
          <dd>{n(m.sent24h)}</dd>
        </div>
        <div>
          <dt>Target</dt>
          <dd>
            {n(ramp.targetDaily)} a day
            {ramp.targetDate ? <span className="cell-sub">on {formatDay(ramp.targetDate)}</span> : null}
          </dd>
        </div>
      </dl>
      <progress
        className="warmup-progress"
        value={ramp.day}
        max={ramp.durationDays}
        aria-label={`Ramp progress for ${m.email}`}
      />
      {ramp.status === 'held' ? (
        <p className="notice notice--warn">
          A delivery failure or a sending hold stopped the increase. Check the mailbox, then press Resume.
        </p>
      ) : null}
      {!m.connected ? (
        <p className="notice notice--warn">This mailbox is not connected.</p>
      ) : !m.canSend ? (
        <p className="notice notice--warn">This mailbox does not have send permission.</p>
      ) : m.held && ramp.status !== 'held' ? (
        <p className="notice notice--warn">This mailbox or its domain is on hold.</p>
      ) : null}
      <div className="actions">
        {can.pause && ramp.status !== 'paused' ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            disabled={busy}
            aria-label={`Pause ramp for ${m.email}`}
            onClick={() => {
              onAction('pause');
            }}
          >
            Pause
          </button>
        ) : null}
        {can.manage && (ramp.status === 'paused' || ramp.status === 'held') ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            disabled={busy}
            aria-label={`Resume ramp for ${m.email}`}
            onClick={() => {
              onAction('resume');
            }}
          >
            Resume
          </button>
        ) : null}
        {can.manage ? (
          <button
            type="button"
            className="btn btn--ghost btn--small"
            disabled={busy}
            aria-label={`Stop ramp for ${m.email}`}
            onClick={() => {
              onAction('stop');
            }}
          >
            Stop
          </button>
        ) : null}
      </div>
    </li>
  );
}

/** What people saw in test mailboxes. Kept apart from campaign figures. */
function Results({ mailboxes }: { mailboxes: WarmupMailbox[] }) {
  const other = mailboxes.some((m) => m.results.otherTab > 0);
  return (
    <section className="stack stack--tight" aria-labelledby="warmup-results">
      <h2 id="warmup-results" className="card__title">
        Test results by mailbox
      </h2>
      <p className="faint">
        These are test messages only, not campaign figures. Results are what a person saw in the test mailbox; nothing
        is detected automatically.
      </p>
      {mailboxes.length === 0 ? (
        <p className="faint">No mailbox yet.</p>
      ) : (
        <div className="table-scroll" role="region" aria-label="Test results table" tabIndex={0}>
          <table className="grid" aria-labelledby="warmup-results">
            <thead>
              <tr>
                <th scope="col">Mailbox</th>
                <th scope="col" className="num">
                  Inbox
                </th>
                <th scope="col" className="num">
                  Promotions
                </th>
                <th scope="col" className="num">
                  Spam
                </th>
                <th scope="col" className="num">
                  Not received
                </th>
                <th scope="col" className="num">
                  Pending
                </th>
                {other ? (
                  <th scope="col" className="num">
                    Other tab
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {mailboxes.map((m) => (
                <tr key={m.id}>
                  <th scope="row" className="warmup-mailcell">
                    {m.email}
                  </th>
                  <td className="num" data-label="Inbox">
                    {n(m.results.inbox)}
                  </td>
                  <td className="num" data-label="Promotions">
                    {n(m.results.promotions)}
                  </td>
                  <td className="num" data-label="Spam">
                    {n(m.results.spam)}
                  </td>
                  <td className="num" data-label="Not received">
                    {n(m.results.notReceived)}
                  </td>
                  <td className="num" data-label="Pending">
                    {n(m.results.pending)}
                  </td>
                  {other ? (
                    <td className="num" data-label="Other tab">
                      {n(m.results.otherTab)}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
