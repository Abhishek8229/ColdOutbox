import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { OUTCOME_KINDS, OUTCOME_TEXT, STEP_LABELS, type OutcomeKind } from '@coldoutbox/core';
import { getOutcomes, getTimeline, recordOutcome, withdrawOutcome } from '../api.ts';
import { ErrorNotice, SkeletonRows, formatDateTime } from './common.tsx';
import { Badge } from './leads.tsx';

export const timelineKey = (workspaceId: string, leadId: string) =>
  ['workspace', workspaceId, 'lead', leadId, 'timeline'] as const;
export const outcomesKey = (workspaceId: string, leadId: string) =>
  ['workspace', workspaceId, 'lead', leadId, 'outcomes'] as const;

const KIND_TONE: Record<string, 'ok' | 'warn' | 'down' | 'muted' | 'info'> = {
  reply: 'ok',
  outcome: 'ok',
  handoff: 'ok',
  label: 'info',
  delivery_report: 'down',
  do_not_contact: 'down',
  automatic_reply: 'muted',
  send: 'info',
};

/**
 * One contact's history in order (1.32): imports, campaigns, drafts,
 * approvals, sends, replies, delivery reports, labels and outcomes. No
 * message text. Mail from mailboxes the reader may not open is left out.
 */
export function Timeline({ workspaceId, leadId }: { workspaceId: string; leadId: string }) {
  const timeline = useQuery({
    queryKey: timelineKey(workspaceId, leadId),
    queryFn: () => getTimeline(workspaceId, leadId),
  });
  if (timeline.isPending) return <SkeletonRows rows={4} label="Loading the history" />;
  if (timeline.isError) return <ErrorNotice error={timeline.error} onRetry={() => void timeline.refetch()} />;
  const t = timeline.data;
  return (
    <div className="stack stack--tight">
      {t.events.length === 0 ? (
        <p className="faint">Nothing has happened with this person yet.</p>
      ) : (
        <ol className="history timeline">
          {t.events.map((e, i) => (
            <li key={`${e.at}-${String(i)}`} className="history__item">
              <p className="history__what">
                <Badge tone={KIND_TONE[e.kind] ?? 'muted'}>{e.text}</Badge>
                {e.step ? ` ${STEP_LABELS[e.step]}` : ''}
              </p>
              <p className="history__by faint">
                {formatDateTime(e.at)}
                {e.campaignName ? ` · ${e.campaignName}` : ''}
                {e.actor ? ` · ${e.actor}` : ''}
                {e.detail ? ` · ${e.detail}` : ''}
              </p>
            </li>
          ))}
        </ol>
      )}
      {t.mailLimited ? <p className="faint">Replies in mailboxes you were not given access to are not shown.</p> : null}
    </div>
  );
}

/** Record what came of a contact: interest, a referral, a meeting, an interview or an offer. */
export function Outcomes({ workspaceId, leadId }: { workspaceId: string; leadId: string }) {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: outcomesKey(workspaceId, leadId),
    queryFn: () => getOutcomes(workspaceId, leadId),
  });
  const [outcome, setOutcome] = useState<OutcomeKind>('interested');
  const [campaignId, setCampaignId] = useState('');
  const [note, setNote] = useState('');
  const ids = { outcome: useId(), campaign: useId(), note: useId() };
  const refresh = (data: Awaited<ReturnType<typeof getOutcomes>>) => {
    client.setQueryData(outcomesKey(workspaceId, leadId), data);
    void client.invalidateQueries({ queryKey: timelineKey(workspaceId, leadId) });
  };
  const add = useMutation({
    mutationFn: () =>
      recordOutcome(workspaceId, leadId, {
        outcome,
        campaignId: campaignId || null,
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onSuccess: (data) => {
      setNote('');
      refresh(data);
    },
  });
  const withdraw = useMutation({
    mutationFn: (id: string) => withdrawOutcome(workspaceId, leadId, id),
    onSuccess: refresh,
  });
  if (list.isPending) return <SkeletonRows rows={2} label="Loading outcomes" />;
  if (list.isError) return <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />;
  const d = list.data;
  return (
    <div className="stack stack--tight">
      {d.outcomes.length === 0 ? (
        <p className="faint">No outcome recorded.</p>
      ) : (
        <ul className="plain-list">
          {d.outcomes.map((o) => (
            <li key={o.id}>
              <Badge tone={o.withdrawnAt ? 'muted' : 'ok'}>{OUTCOME_TEXT[o.outcome]}</Badge>{' '}
              <span className="faint">
                {formatDateTime(o.recordedAt)} · {o.recordedBy ?? 'a member'}
                {o.campaignName ? ` · ${o.campaignName}` : ''}
                {o.withdrawnAt ? ' · withdrawn' : ''}
              </span>
              {o.note ? <span className="cell-sub">{o.note}</span> : null}
              {d.canRecord && !o.withdrawnAt ? (
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  disabled={withdraw.isPending}
                  onClick={() => {
                    withdraw.mutate(o.id);
                  }}
                >
                  Withdraw
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {d.canRecord ? (
        <form
          className="form-row"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
        >
          <div className="field">
            <label htmlFor={ids.outcome}>Outcome</label>
            <select
              id={ids.outcome}
              className="select"
              value={outcome}
              onChange={(e) => {
                setOutcome(e.target.value as OutcomeKind);
              }}
            >
              {OUTCOME_KINDS.map((k) => (
                <option key={k} value={k}>
                  {OUTCOME_TEXT[k]}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={ids.campaign}>Campaign</label>
            <select
              id={ids.campaign}
              className="select"
              value={campaignId}
              onChange={(e) => {
                setCampaignId(e.target.value);
              }}
            >
              <option value="">Not tied to a campaign</option>
              {d.campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={ids.note}>Note (optional)</label>
            <input
              id={ids.note}
              className="input"
              value={note}
              maxLength={300}
              onChange={(e) => {
                setNote(e.target.value);
              }}
            />
          </div>
          <button type="submit" className="btn btn--secondary" disabled={add.isPending}>
            Record outcome
          </button>
          {add.isError ? <ErrorNotice error={add.error} /> : null}
        </form>
      ) : null}
      <p className="faint">
        Outcomes are recorded by people. Nothing is inferred from visits or opens, and nothing is sent.
      </p>
    </div>
  );
}

export function TimelineDialog({
  workspaceId,
  leadId,
  label,
  onClose,
}: {
  workspaceId: string;
  leadId: string | null;
  label: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (leadId && !dialog.open) dialog.showModal();
    if (!leadId && dialog.open) dialog.close();
  }, [leadId]);
  return (
    <dialog
      ref={ref}
      className="drawer"
      aria-labelledby={titleId}
      onClose={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="drawer__bar">
        <h2 id={titleId} className="drawer__title">
          History of {label}
        </h2>
        <button type="button" className="btn btn--secondary btn--small" onClick={onClose}>
          Close
        </button>
      </div>
      {leadId ? (
        <div className="drawer__body">
          <section className="drawer__section" aria-label="History">
            <Timeline workspaceId={workspaceId} leadId={leadId} />
          </section>
          <section className="drawer__section" aria-label="Outcomes">
            <h3 className="drawer__heading">Outcomes</h3>
            <Outcomes workspaceId={workspaceId} leadId={leadId} />
          </section>
        </div>
      ) : null}
    </dialog>
  );
}
