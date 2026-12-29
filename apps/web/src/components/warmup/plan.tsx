import { useState } from 'react';
import type { RampRequest, WarmupOverview } from '@coldoutbox/contracts';
import { rampProblem, todayIn } from '@coldoutbox/core';
import { saveWarmupRamps } from '../../api.ts';
import { errorText } from '../common.tsx';
import { n } from '../leads.tsx';
import { Calculator } from './calculator.tsx';
import { useWarmupMutation } from './data.ts';
import { DateField, MailboxChecks, NumberField, WindowFields, browserZone, toWindow } from './fields.tsx';

export function Plan({ workspaceId, data }: { workspaceId: string; data: WarmupOverview }) {
  return (
    <div className="stack">
      <RampForm workspaceId={workspaceId} data={data} />
      <Calculator workspaceDaily={data.workspaceDaily} />
    </div>
  );
}

function RampForm({ workspaceId, data }: { workspaceId: string; data: WarmupOverview }) {
  const [form, setForm] = useState(() => {
    const timeZone = browserZone();
    return {
      mailboxIds: [] as string[],
      startDaily: '5',
      targetDaily: '30',
      durationDays: '20',
      startDate: todayIn(timeZone, Date.now()),
      sendDays: [1, 2, 3, 4, 5],
      windowStart: '09:00',
      windowEnd: '17:00',
      timeZone,
    };
  });
  const save = useWarmupMutation(workspaceId, (input: RampRequest) => saveWarmupRamps(workspaceId, input));
  const change = (patch: Partial<typeof form>) => {
    if (!save.isPending) save.reset();
    setForm((f) => ({ ...f, ...patch }));
  };

  const connected = data.mailboxes.filter((m) => m.connected);
  const mailboxIds = form.mailboxIds.filter((id) => connected.some((m) => m.id === id));
  const config = {
    startDaily: Number(form.startDaily),
    targetDaily: Number(form.targetDaily),
    durationDays: Number(form.durationDays),
    startDate: form.startDate,
    ...toWindow(form),
  };
  const problem = mailboxIds.length === 0 ? 'Choose at least one mailbox.' : rampProblem(config);

  return (
    <section className="card" aria-labelledby="ramp-title">
      <h2 id="ramp-title" className="card__title">
        Ramp up your mailboxes
      </h2>
      {!data.can.manage ? (
        <p className="faint">Only an owner can set up or change a ramp.</p>
      ) : (
        <form
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem && !save.isPending) save.mutate({ mailboxIds, ...config });
          }}
        >
          <p className="faint">
            Start low and raise each mailbox’s daily allowance step by step. The allowance applies from now to all mail
            from that mailbox (campaigns, Compose, replies and tests) and never raises the mailbox’s normal limit.
            Campaign timing still follows each campaign’s own hours.
          </p>
          <MailboxChecks
            legend="Mailboxes to ramp"
            selected={mailboxIds}
            mailboxes={connected.map((m) => ({
              id: m.id,
              email: m.email,
              note: [
                `Normal limit ${n(m.dailyLimit)} a day`,
                ...(m.canSend ? [] : ['cannot send: no send permission']),
                ...(m.held ? ['on hold'] : []),
                ...(m.ramp ? ['has a ramp'] : []),
              ].join(', '),
            }))}
            onChange={(ids) => {
              change({ mailboxIds: ids });
            }}
          />
          <div className="form-grid">
            <NumberField
              label="Starting allowance per mailbox (a day)"
              value={form.startDaily}
              onChange={(startDaily) => {
                change({ startDaily });
              }}
            />
            <NumberField
              label="Target allowance per mailbox (a day)"
              value={form.targetDaily}
              onChange={(targetDaily) => {
                change({ targetDaily });
              }}
            />
            <NumberField
              label="Ramp length (sending days)"
              value={form.durationDays}
              onChange={(durationDays) => {
                change({ durationDays });
              }}
            />
            <DateField
              label="Start date"
              value={form.startDate}
              onChange={(startDate) => {
                change({ startDate });
              }}
            />
          </div>
          <WindowFields value={form} onChange={change} />
          <p className="faint">Saving restarts the ramp from day 1 for the chosen mailboxes.</p>
          {problem ? <p className="field__hint">{problem}</p> : null}
          {save.isError ? (
            <p className="notice notice--error" role="alert">
              {errorText(save.error)}
            </p>
          ) : null}
          {save.isSuccess ? (
            <p className="notice notice--ok" role="status">
              Ramp saved.
            </p>
          ) : null}
          <div className="actions">
            <button type="submit" className="btn btn--primary" disabled={problem !== null || save.isPending}>
              Save ramp
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
