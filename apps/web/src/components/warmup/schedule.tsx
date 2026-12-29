import { useId, useState } from 'react';
import type { TestScheduleRequest, WarmupOverview } from '@coldoutbox/contracts';
import { OPT_OUT_FOOTER, scheduleProblem, withOptOutFooter } from '@coldoutbox/core';
import { activateWarmupSchedule, saveWarmupSchedule, stopWarmupSchedule } from '../../api.ts';
import { ConfirmDialog } from '../ConfirmDialog.tsx';
import { errorText } from '../common.tsx';
import { Badge, n, plural } from '../leads.tsx';
import { useWarmupMutation, type WarmupSchedule } from './data.ts';
import { MailboxChecks, NumberField, WindowFields, browserZone, clock, daysText, toWindow } from './fields.tsx';

const STATE = {
  off: { text: 'Off', tone: 'muted' },
  active: { text: 'Active', tone: 'ok' },
  paused: { text: 'Paused', tone: 'warn' },
} as const;

function formFrom(s: WarmupSchedule | null) {
  return s
    ? {
        mailboxIds: s.mailboxIds,
        testsPerMailbox: String(s.testsPerMailbox),
        recipientGapDays: String(s.recipientGapDays),
        sendDays: s.sendDays,
        windowStart: clock(s.windowStart),
        windowEnd: clock(s.windowEnd),
        timeZone: s.timeZone,
        subject: s.subject,
        body: s.body,
      }
    : {
        mailboxIds: [] as string[],
        testsPerMailbox: '1',
        recipientGapDays: '7',
        sendDays: [1, 2, 3, 4, 5],
        windowStart: '09:00',
        windowEnd: '17:00',
        timeZone: browserZone(),
        subject: 'Test message',
        body: 'This is a delivery test. Please check which folder it arrived in. No reply is needed.',
      };
}

export function TestSchedule({ workspaceId, data }: { workspaceId: string; data: WarmupOverview }) {
  const id = useId();
  const saved = data.schedule;
  // Null while nothing is edited, so the form shows what the server has.
  const [draft, setDraft] = useState<ReturnType<typeof formFrom> | null>(null);
  const [confirming, setConfirming] = useState<WarmupSchedule | null>(null);
  const form = draft ?? formFrom(saved);
  const save = useWarmupMutation(
    workspaceId,
    (input: TestScheduleRequest) => saveWarmupSchedule(workspaceId, input),
    () => {
      setDraft(null);
    },
  );
  const activate = useWarmupMutation(
    workspaceId,
    (revision: number) => activateWarmupSchedule(workspaceId, revision),
    () => {
      setConfirming(null);
    },
  );
  const halt = useWarmupMutation(workspaceId, (action: 'pause' | 'stop') => stopWarmupSchedule(workspaceId, action));
  const change = (patch: Partial<typeof form>) => {
    if (!save.isPending) save.reset();
    setDraft({ ...form, ...patch });
  };

  const connected = data.mailboxes.filter((m) => m.connected);
  const config: TestScheduleRequest = {
    mailboxIds: form.mailboxIds.filter((x) => connected.some((m) => m.id === x)),
    testsPerMailbox: Number(form.testsPerMailbox),
    recipientGapDays: Number(form.recipientGapDays),
    subject: form.subject,
    body: form.body,
    ...toWindow(form),
  };
  const problem = scheduleProblem(config);
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(formFrom(saved));
  const eligible = data.recipients.filter((r) => r.consentAt && !r.disabledAt && !r.blocked && !r.isLead).length;
  const state = saved?.state ?? 'off';
  const emailOf = (mailboxId: string) => data.mailboxes.find((m) => m.id === mailboxId)?.email ?? 'Removed mailbox';

  const whyNot =
    data.outbound === 'off'
      ? 'Sending is turned off on this server, so testing cannot be activated.'
      : !saved
        ? 'Save the schedule first.'
        : dirty
          ? 'Save your changes first.'
          : null;

  return (
    <section className="card" aria-labelledby={`${id}-t`}>
      <div className="card__head">
        <h2 id={`${id}-t`} className="card__title">
          Scheduled tests
        </h2>
        <Badge tone={STATE[state].tone}>{STATE[state].text}</Badge>
      </div>
      <p className="faint">
        Sends your test message to recipients who are due, never to fill an allowance. Nothing is sent until you save
        and then activate.
      </p>
      {halt.isError ? (
        <p className="notice notice--error" role="alert">
          {errorText(halt.error)}
        </p>
      ) : null}
      {data.can.pause && state !== 'off' ? (
        <div className="actions">
          {state === 'active' ? (
            <button
              type="button"
              className="btn btn--secondary"
              disabled={halt.isPending}
              onClick={() => {
                halt.mutate('pause');
              }}
            >
              Pause tests
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn--secondary"
            disabled={halt.isPending}
            onClick={() => {
              halt.mutate('stop');
            }}
          >
            Stop tests
          </button>
        </div>
      ) : null}
      {data.can.manage ? (
        <form
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem && !save.isPending) save.mutate(config);
          }}
        >
          <MailboxChecks
            legend="Send tests from"
            selected={config.mailboxIds}
            mailboxes={connected.map((m) => ({
              id: m.id,
              email: m.email,
              note: m.canSend ? (m.held ? 'On hold' : null) : 'Cannot send: no send permission',
            }))}
            onChange={(mailboxIds) => {
              change({ mailboxIds });
            }}
          />
          <div className="form-grid">
            <NumberField
              label="Tests per mailbox per day"
              value={form.testsPerMailbox}
              onChange={(testsPerMailbox) => {
                change({ testsPerMailbox });
              }}
            />
            <NumberField
              label="Days between tests to one person"
              value={form.recipientGapDays}
              onChange={(recipientGapDays) => {
                change({ recipientGapDays });
              }}
            />
          </div>
          <WindowFields value={form} onChange={change} />
          <div className="field">
            <label htmlFor={`${id}-s`}>Subject</label>
            <input
              id={`${id}-s`}
              className="input"
              maxLength={200}
              value={form.subject}
              onChange={(e) => {
                change({ subject: e.target.value });
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-b`}>Message</label>
            <textarea
              id={`${id}-b`}
              className="input"
              rows={5}
              maxLength={5000}
              value={form.body}
              aria-describedby={`${id}-footer`}
              onChange={(e) => {
                change({ body: e.target.value });
              }}
            />
            <p className="field__hint" id={`${id}-footer`}>
              This line is added at the end of every test: “{OPT_OUT_FOOTER}”
            </p>
          </div>
          {state !== 'off' ? (
            <p className="faint">Saving a change turns testing off until you activate again.</p>
          ) : null}
          {problem ? <p className="field__hint">{problem}</p> : null}
          {save.isError ? (
            <p className="notice notice--error" role="alert">
              {errorText(save.error)}
            </p>
          ) : null}
          {save.isSuccess && !dirty && state === 'off' ? (
            <p className="notice notice--ok" role="status">
              Schedule saved. Testing is off until you activate it.
            </p>
          ) : null}
          <div className="actions">
            <button type="submit" className="btn btn--secondary" disabled={problem !== null || save.isPending}>
              Save schedule
            </button>
            {state !== 'active' ? (
              <button
                type="button"
                className="btn btn--primary"
                disabled={whyNot !== null}
                aria-describedby={whyNot ? `${id}-why` : undefined}
                onClick={() => {
                  activate.reset();
                  setConfirming(saved);
                }}
              >
                Activate
              </button>
            ) : null}
          </div>
          {state !== 'active' && whyNot ? (
            <p className="field__hint" id={`${id}-why`}>
              {whyNot}
            </p>
          ) : null}
        </form>
      ) : saved ? (
        <ScheduleFacts schedule={saved} emailOf={emailOf} />
      ) : (
        <p className="faint">No schedule yet. An owner sets it up.</p>
      )}
      <ConfirmDialog
        open={confirming !== null}
        title="Activate scheduled tests?"
        confirmLabel="Activate tests"
        tone="primary"
        busy={activate.isPending}
        error={activate.isError ? errorText(activate.error) : null}
        onConfirm={() => {
          if (confirming) activate.mutate(confirming.revision);
        }}
        onClose={() => {
          setConfirming(null);
        }}
      >
        {confirming ? (
          <>
            <ScheduleFacts schedule={confirming} emailOf={emailOf} />
            <p>
              <strong>{plural(eligible, 'eligible recipient')}</strong> now (consented, enabled, not blocked and not a
              lead).
            </p>
            <pre className="mail-body">{withOptOutFooter(confirming.body)}</pre>
            <p>Messages are then sent automatically until you pause or stop them.</p>
          </>
        ) : null}
      </ConfirmDialog>
    </section>
  );
}

function ScheduleFacts({ schedule: s, emailOf }: { schedule: WarmupSchedule; emailOf: (id: string) => string }) {
  return (
    <dl className="facts">
      <div>
        <dt>Mailboxes</dt>
        <dd className="warmup-wrap">{s.mailboxIds.map(emailOf).join(', ')}</dd>
      </div>
      <div>
        <dt>Frequency</dt>
        <dd>
          Up to {plural(s.testsPerMailbox, 'test')} per mailbox per sending day; one person at most every{' '}
          {n(s.recipientGapDays)} {s.recipientGapDays === 1 ? 'day' : 'days'}
        </dd>
      </div>
      <div>
        <dt>Window</dt>
        <dd>
          {daysText(s.sendDays)}, {clock(s.windowStart)} to {clock(s.windowEnd)} ({s.timeZone})
        </dd>
      </div>
      <div>
        <dt>Subject</dt>
        <dd className="warmup-wrap">{s.subject}</dd>
      </div>
    </dl>
  );
}
