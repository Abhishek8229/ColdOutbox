import { useId, useMemo, useState } from 'react';
import { calculatePlan, planProblem, todayIn, type PlanInput, type PlanResult } from '@coldoutbox/core';
import { formatDay, n, plural } from '../leads.tsx';
import { DateField, DayChecks, NumberField, browserZone } from './fields.tsx';

const PREVIEW_DAYS = 60;

/** A planning aid worked out in the browser. It saves and sends nothing. */
export function Calculator({ workspaceDaily }: { workspaceDaily: number }) {
  const emailsId = useId();
  const [form, setForm] = useState(() => ({
    mailboxes: '3',
    domains: '1',
    startDaily: '5',
    targetDaily: '30',
    durationDays: '20',
    startDate: todayIn(browserZone(), Date.now()),
    sendDays: [1, 2, 3, 4, 5],
    outreachRecipients: '500',
    emailsPerRecipient: '1',
    testRecipients: '10',
    testsPerMailbox: '1',
    testGapDays: '7',
    domainDaily: '600',
    workspaceDaily: String(workspaceDaily),
  }));
  const change = (patch: Partial<typeof form>) => {
    setForm((f) => ({ ...f, ...patch }));
  };
  const { problem, result } = useMemo(() => {
    const input: PlanInput = {
      mailboxes: Number(form.mailboxes),
      domains: Number(form.domains),
      startDaily: Number(form.startDaily),
      targetDaily: Number(form.targetDaily),
      durationDays: Number(form.durationDays),
      startDate: form.startDate,
      sendDays: form.sendDays,
      outreachRecipients: Number(form.outreachRecipients),
      emailsPerRecipient: Number(form.emailsPerRecipient),
      testRecipients: Number(form.testRecipients),
      testsPerMailbox: Number(form.testsPerMailbox),
      testGapDays: Number(form.testGapDays),
      domainDaily: Number(form.domainDaily),
      workspaceDaily: Number(form.workspaceDaily),
    };
    const limits = [input.domainDaily, input.workspaceDaily].every((v) => Number.isInteger(v) && v >= 1);
    const found = planProblem(input) ?? (limits ? null : 'Enter the daily limits.');
    return { problem: found, result: found ? null : calculatePlan(input) };
  }, [form]);
  const number = (key: Exclude<keyof typeof form, 'sendDays' | 'startDate'>, label: string) => (
    <NumberField
      label={label}
      value={form[key]}
      onChange={(value) => {
        change({ [key]: value });
      }}
    />
  );

  return (
    <section className="card" aria-labelledby="calc-title">
      <h2 id="calc-title" className="card__title">
        Calculator
      </h2>
      <p className="faint">
        Try numbers before you set anything up. It needs no campaign, saves nothing and sends nothing. The results are
        upper bounds, not a guaranteed safe volume or inbox placement.
      </p>
      <div className="form-grid">
        {number('mailboxes', 'Sending mailboxes')}
        {number('domains', 'Sending domains')}
        {number('startDaily', 'Starting volume per mailbox')}
        {number('targetDaily', 'Target volume per mailbox')}
        {number('durationDays', 'Duration (sending days)')}
        <DateField
          label="Plan start date"
          value={form.startDate}
          onChange={(startDate) => {
            change({ startDate });
          }}
        />
        {number('outreachRecipients', 'Outreach recipients')}
        <div className="field">
          <label htmlFor={emailsId}>Emails per recipient</label>
          <select
            id={emailsId}
            className="select"
            value={form.emailsPerRecipient}
            onChange={(e) => {
              change({ emailsPerRecipient: e.target.value });
            }}
          >
            <option value="1">1 (no follow-up)</option>
            <option value="2">2 (one follow-up)</option>
            <option value="3">3 (two follow-ups)</option>
          </select>
        </div>
        {number('testRecipients', 'Test recipients')}
        {number('testsPerMailbox', 'Test messages per mailbox per day')}
        {number('testGapDays', 'Days between tests to one recipient')}
        {number('domainDaily', 'Daily limit per domain')}
        {number('workspaceDaily', 'Daily limit for the workspace')}
      </div>
      <DayChecks
        legend="Plan sending days"
        days={form.sendDays}
        onChange={(sendDays) => {
          change({ sendDays });
        }}
      />
      {result ? (
        <PlanView result={result} />
      ) : (
        <p className="notice notice--warn" role="status">
          {problem}
        </p>
      )}
    </section>
  );
}

function PlanView({ result: r }: { result: PlanResult }) {
  const [all, setAll] = useState(false);
  const shown = all ? r.days : r.days.slice(0, PREVIEW_DAYS);
  const reached = Math.min(r.rampOutreach, r.totalMessages);
  return (
    <div className="stack stack--tight">
      <h3 className="subhead">Result</h3>
      <dl className="facts" aria-label="Calculator result" aria-live="polite">
        <div>
          <dt>Target volume achievable</dt>
          <dd>{r.targetAchievable ? 'Yes' : 'No'}</dd>
        </div>
        <div>
          <dt>Outreach finishes within the ramp</dt>
          <dd>{r.totalMessages === 0 ? 'No outreach entered' : r.fitsDuration ? 'Yes' : 'No'}</dd>
        </div>
        <div>
          <dt>Mailboxes needed to finish in time</dt>
          <dd>
            {r.totalMessages === 0
              ? 'No outreach entered'
              : r.requiredMailboxes === null
                ? 'Not possible with these limits'
                : n(r.requiredMailboxes)}
          </dd>
        </div>
        <div>
          <dt>Domains needed</dt>
          <dd>{r.requiredDomains === null ? 'No outreach entered' : n(r.requiredDomains)}</dd>
        </div>
        <div>
          <dt>Daily capacity at target</dt>
          <dd>
            {n(r.dailyCapacityAtTarget)} ({n(r.outreachPerDayAtTarget)} outreach, {n(r.testsPerDay)} delivery tests)
          </dd>
        </div>
        <div>
          <dt>Total capacity during the ramp</dt>
          <dd>
            {n(r.rampCapacity)} ({n(r.rampOutreach)} outreach, {n(r.rampTests)} delivery tests)
          </dd>
        </div>
        <div>
          <dt>Outreach completed</dt>
          <dd>
            {r.totalMessages === 0
              ? 'No outreach entered'
              : r.completionDays === null || r.completionDate === null
                ? 'Never with these numbers'
                : `After ${plural(r.completionDays, 'sending day')}, on ${formatDay(r.completionDate)}`}
          </dd>
        </div>
        <div>
          <dt>Test recipients needed</dt>
          <dd>{n(r.testRecipientsNeeded)}</dd>
        </div>
      </dl>
      {r.notes.length > 0 ? (
        <ul className="notice notice--warn warmup-notes" aria-label="Calculator notes">
          {r.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}
      {r.totalMessages > 0 ? (
        <div className="field">
          <span className="field__label">
            By the end of the ramp: {n(reached)} of {plural(r.totalMessages, 'outreach message')}
          </span>
          <progress
            className="warmup-progress"
            value={reached}
            max={r.totalMessages}
            aria-label="Outreach reached by the end of the ramp"
          />
        </div>
      ) : null}
      <h3 className="subhead" id="calc-days">
        Day by day
      </h3>
      <div className="table-scroll table-scroll--short" role="region" aria-label="Day by day preview" tabIndex={0}>
        <table className="grid grid--keep" aria-labelledby="calc-days">
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Date</th>
              <th scope="col" className="num">
                Per mailbox
              </th>
              <th scope="col" className="num">
                Total
              </th>
              <th scope="col" className="num">
                Tests
              </th>
              <th scope="col" className="num">
                Outreach
              </th>
              <th scope="col" className="num">
                Outreach so far
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((d) => (
              <tr key={d.day}>
                <th scope="row">{n(d.day)}</th>
                <td className="warmup-nowrap">{formatDay(d.date)}</td>
                <td className="num">{n(d.perMailbox)}</td>
                <td className="num">{n(d.capacity)}</td>
                <td className="num">{n(d.tests)}</td>
                <td className="num">{n(d.outreach)}</td>
                <td className="num">{n(d.totalOutreach)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {r.days.length > PREVIEW_DAYS ? (
        <div className="actions">
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={() => {
              setAll((v) => !v);
            }}
          >
            {all ? `Show first ${String(PREVIEW_DAYS)}` : `Show all ${n(r.days.length)} days`}
          </button>
        </div>
      ) : null}
    </div>
  );
}
