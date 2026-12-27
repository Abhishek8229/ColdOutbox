import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import type { OutreachResumeResult, ResumableCampaign, ResumableStep } from '@coldoutbox/contracts';
import { getOutreachResume, resumeOutreach } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime } from './common.tsx';
import { Badge, n, plural } from './leads.tsx';

const TONE: Record<ResumableCampaign['runState'], 'ok' | 'warn' | 'muted'> = {
  running: 'ok',
  paused: 'warn',
  cancelled: 'muted',
  completed: 'muted',
  not_launched: 'muted',
};

/**
 * The review after "Restore and review pending outreach": per campaign, the steps deleting this lead
 * cancelled, when each could go out, or why it cannot. Nothing is chosen in advance and nothing is sent
 * from here: chosen steps are planned again by the campaign's schedule and pass every check before
 * sending. A follow-up can be chosen only with (or after) the step it follows.
 */
export function OutreachResumeDialog({
  workspaceId,
  leadId,
  leadName,
  onClose,
  onDone,
}: {
  workspaceId: string;
  leadId: string;
  leadName: string;
  onClose: () => void;
  onDone: (result: OutreachResumeResult) => void;
}) {
  const client = useQueryClient();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const review = useQuery({
    queryKey: [...workspaceKey(workspaceId), 'outreach-resume', leadId],
    queryFn: () => getOutreachResume(workspaceId, leadId),
    staleTime: 0,
  });
  const resume = useMutation({
    mutationFn: () => resumeOutreach(workspaceId, leadId, [...chosen]),
    onSuccess: (result) => {
      void client.invalidateQueries({ queryKey: workspaceKey(workspaceId) });
      onDone(result);
    },
    // A refusal means something changed since the review: show it as it is now.
    onError: () => void review.refetch(),
  });
  const steps = review.data?.campaigns.flatMap((c) => c.steps) ?? [];
  /** Choosing a step; un-choosing it also un-chooses the follow-ups that need it. */
  const toggle = (s: ResumableStep) => {
    const next = new Set(chosen);
    if (next.has(s.intentId)) {
      const drop = [s.intentId];
      while (drop.length > 0) {
        const id = drop.pop() ?? '';
        next.delete(id);
        for (const x of steps) if (x.needs === id && next.has(x.intentId)) drop.push(x.intentId);
      }
    } else next.add(s.intentId);
    setChosen(next);
  };
  const data = review.data;
  return (
    <ConfirmDialog
      open
      wide
      tone="primary"
      title={`Review pending outreach for ${leadName}`}
      confirmLabel={chosen.size > 0 ? `Resume ${plural(chosen.size, 'step')}` : 'Resume'}
      confirmDisabled={chosen.size === 0}
      cancelLabel="Keep them cancelled"
      busy={resume.isPending}
      error={resume.isError ? errorText(resume.error) : null}
      onConfirm={() => {
        if (chosen.size > 0) resume.mutate();
      }}
      onClose={onClose}
    >
      <p>
        The lead is restored and nothing was resumed. Choose the cancelled steps that may go out again, one by one.
        Emails that were sent are never sent again. Chosen steps keep their original mailbox, are planned by the
        campaign’s schedule and pace, and pass every check again before sending.
      </p>
      {review.isPending ? (
        <SkeletonRows rows={3} label="Loading cancelled steps" />
      ) : review.isError ? (
        <ErrorNotice error={review.error} onRetry={() => void review.refetch()} />
      ) : data && data.campaigns.length === 0 ? (
        <p className="notice">Nothing to resume: deleting this lead cancelled no campaign step that could go out.</p>
      ) : data ? (
        <div className="resume-list">
          {data.campaigns.map((c) => (
            <section key={c.campaignId} className="resume-campaign" aria-labelledby={`resume-${c.campaignId}`}>
              <header className="resume-campaign__head">
                <h3 id={`resume-${c.campaignId}`} className="resume-campaign__title">
                  {c.name}
                </h3>
                <Badge tone={TONE[c.runState]}>{c.statusText}</Badge>
              </header>
              <dl className="resume-facts">
                <div>
                  <dt>Mailbox</dt>
                  <dd>{c.mailbox.email}</dd>
                </div>
                <div>
                  <dt>Sent before</dt>
                  <dd className="num">{n(c.sent)}</dd>
                </div>
                <div>
                  <dt>Last contacted</dt>
                  <dd>
                    {c.lastContactedAt ? (
                      <time dateTime={c.lastContactedAt}>{formatDateTime(c.lastContactedAt)}</time>
                    ) : (
                      'Never'
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Cancelled steps</dt>
                  <dd className="num">{n(c.steps.length)}</dd>
                </div>
              </dl>
              {c.reasons.length > 0 ? (
                <div className="notice notice--warn" role="note">
                  <p>Nothing here can resume:</p>
                  <ul className="plain-list">
                    {c.reasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <fieldset className="resume-steps">
                <legend className="visually-hidden">Cancelled steps in {c.name}</legend>
                {c.steps.map((s) => {
                  const waiting = s.needs !== null && !chosen.has(s.needs);
                  const disabled = !s.resumable || (waiting && !chosen.has(s.intentId));
                  const hint = `resume-hint-${s.intentId}`;
                  return (
                    <div key={s.intentId} className="resume-step" data-disabled={disabled || undefined}>
                      <label className="resume-step__choice">
                        <input
                          type="checkbox"
                          checked={chosen.has(s.intentId)}
                          disabled={disabled}
                          aria-describedby={hint}
                          onChange={() => {
                            toggle(s);
                          }}
                        />
                        <span className="resume-step__label">{s.label}</span>
                      </label>
                      <div id={hint} className="resume-step__info">
                        {s.resumable ? (
                          <p>
                            {s.earliestAt ? (
                              <>
                                Earliest: <time dateTime={s.earliestAt}>{formatDateTime(s.earliestAt)}</time>
                              </>
                            ) : (
                              s.earliestText
                            )}
                            {waiting ? ' Choose the step before it first.' : ''}
                          </p>
                        ) : (
                          <ul className="plain-list">
                            {(s.reasons.length > 0 ? s.reasons : ['It cannot resume while the campaign cannot.']).map(
                              (r) => (
                                <li key={r}>{r}</li>
                              ),
                            )}
                          </ul>
                        )}
                      </div>
                    </div>
                  );
                })}
              </fieldset>
            </section>
          ))}
        </div>
      ) : null}
      {data && data.heldComposeEmails > 0 ? (
        <p className="faint">
          {plural(data.heldComposeEmails, 'email written in Compose stays', 'emails written in Compose stay')} on hold.
          They are never resumed here: <Link to={`/w/${workspaceId}/compose`}>open Compose</Link> to check and confirm
          them again.
        </p>
      ) : null}
    </ConfirmDialog>
  );
}
