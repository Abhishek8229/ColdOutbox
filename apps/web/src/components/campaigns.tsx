import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { DraftStepView, DraftVersionView, DraftView, SimulationResult } from '@coldoutbox/contracts';
import {
  DRAFT_APPROVAL_TEXT,
  ELIGIBILITY_TEXT,
  PERMISSION_BASES,
  PERMISSION_BASIS_TEXT,
  STEP_LABELS,
  type DraftApprovalState,
  type EligibilityReason,
  type PermissionBasis,
  type RecipientWarning,
  type SequenceStep,
} from '@coldoutbox/core';
import { acknowledgeWarning, decideDraft, editDraft, getDraft, recordPermission, withdrawPermission } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDate, formatDateTime } from './common.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { InlineIssues, ProblemList, fixLink, focusField } from './draft-problems.tsx';
import { AiDraftPanel, VersionInputs } from './campaign-writing.tsx';
import { AlertIcon, BanIcon, CheckIcon, CircleXIcon, ClockIcon, WarnIcon } from './icons.ts';
import { Badge, formatDay, n, plural, type Tone } from './leads.tsx';

/** Shared pieces of the campaign screens (S05). Colour always comes with text. */

export const campaignKey = (workspaceId: string, campaignId: string) =>
  [...workspaceKey(workspaceId), 'campaign', campaignId] as const;

export const STATE_TONE: Record<DraftApprovalState, Tone> = {
  approved: 'ok',
  awaiting: 'info',
  rejected: 'down',
  needs_details: 'warn',
  not_allowed: 'down',
  needs_acknowledgment: 'warn',
};

const STATE_ICON: Record<DraftApprovalState, typeof CheckIcon> = {
  approved: CheckIcon,
  awaiting: ClockIcon,
  rejected: CircleXIcon,
  needs_details: AlertIcon,
  not_allowed: BanIcon,
  needs_acknowledgment: WarnIcon,
};

export function StateBadge({ state }: { state: DraftApprovalState }) {
  const Glyph = STATE_ICON[state];
  return (
    <Badge tone={STATE_TONE[state]}>
      <Glyph aria-hidden className="state-badge__icon" />
      {DRAFT_APPROVAL_TEXT[state]}
    </Badge>
  );
}

export function EligibilityBadge({ status }: { status: 'eligible' | 'held' | 'blocked' }) {
  return (
    <Badge tone={status === 'eligible' ? 'ok' : status === 'held' ? 'warn' : 'down'}>
      {status === 'eligible' ? 'Eligible' : status === 'held' ? 'On hold' : 'Blocked'}
    </Badge>
  );
}

export function ReasonBadges({ reasons, warnings = [] }: { reasons: string[]; warnings?: string[] }) {
  if (reasons.length === 0 && warnings.length === 0) return <span className="faint">No problems found</span>;
  return (
    <span className="badges">
      {reasons.map((r) => {
        const t = ELIGIBILITY_TEXT[r as EligibilityReason];
        return (
          <Badge key={r} tone="warn" title={t.explanation}>
            {t.label}
          </Badge>
        );
      })}
      {warnings.map((w) => {
        const t = ELIGIBILITY_TEXT[w as RecipientWarning];
        return (
          <Badge key={w} tone="muted" title={t.explanation}>
            {t.label}
          </Badge>
        );
      })}
    </span>
  );
}

/** A line-by-line comparison of two versions: removed lines, then added lines, in order. */
export function TextDiff({ before, after, label }: { before: string; after: string; label: string }) {
  const a = before.split('\n');
  const b = after.split('\n');
  // Longest common subsequence over lines; messages are short, so the table stays small.
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table: number[] = new Array<number>(rows * cols).fill(0);
  for (let i = a.length - 1; i >= 0; i -= 1)
    for (let j = b.length - 1; j >= 0; j -= 1)
      table[i * cols + j] =
        a[i] === b[j]
          ? (table[(i + 1) * cols + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
  const out: { kind: 'same' | 'removed' | 'added'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) {
      out.push({ kind: 'removed', text: a[i] ?? '' });
      i += 1;
    } else {
      out.push({ kind: 'added', text: b[j] ?? '' });
      j += 1;
    }
  }
  while (i < a.length) out.push({ kind: 'removed', text: a[i++] ?? '' });
  while (j < b.length) out.push({ kind: 'added', text: b[j++] ?? '' });
  return (
    <div className="diff" role="group" aria-label={label}>
      {out.map((line, k) => (
        <p key={k} className="diff__line" data-kind={line.kind}>
          <span className="visually-hidden">
            {line.kind === 'added' ? 'Added: ' : line.kind === 'removed' ? 'Removed: ' : ''}
          </span>
          <span aria-hidden="true" className="diff__mark">
            {line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}
          </span>
          {line.text || ' '}
        </p>
      ))}
    </div>
  );
}

/** The exact message as the person would receive it. */
export function MessagePreview({
  from,
  to,
  subject,
  body,
  links,
  attribution,
}: {
  from: string | null;
  to: string;
  subject: string;
  body: string;
  links: string[];
  /**
   * Mailbox website attribution, when the campaign uses it: the link of the mailbox that sends this
   * exact message (already in the body above), whether it is used, and link problems.
   */
  attribution?: { url: string | null; used: boolean; problems: string[] } | null | undefined;
}) {
  return (
    <article className="mail-preview" aria-label="Exact message">
      <dl className="mail-preview__head">
        <div>
          <dt>From</dt>
          <dd>{from ?? <span className="faint">No sending mailbox</span>}</dd>
        </div>
        <div>
          <dt>To</dt>
          <dd>{to}</dd>
        </div>
        <div>
          <dt>Subject</dt>
          <dd>{subject || <span className="faint">No subject</span>}</dd>
        </div>
      </dl>
      <pre className="mail-preview__body">{body || ' '}</pre>
      {attribution ? (
        <div className="mail-preview__attr" role="note">
          {attribution.problems.includes('website_link_foreign') ? (
            <p className="mailbox__problem">
              This message contains another mailbox’s website link. Use {'{{portfolio_link}}'} so this mailbox sends its
              own.
            </p>
          ) : null}
          {attribution.problems.includes('website_link_missing') ? (
            <p className="mailbox__problem">
              Website attribution is on, but this first email has no link. Add {'{{portfolio_link}}'} once.
            </p>
          ) : null}
          {attribution.problems.includes('website_link_repeated') ? (
            <p className="mailbox__problem">The website link appears more than once. Keep it once.</p>
          ) : null}
          {attribution.url === null ? (
            <p>
              Website attribution is on, but this message’s sending mailbox has no website link. {'{{portfolio_link}}'}{' '}
              stays unfilled until it is set up under Mailboxes.
            </p>
          ) : attribution.used ? (
            <p>
              Website link for this recipient (from the sending mailbox):{' '}
              <span className="cell-mono">{attribution.url}</span>. It names the mailbox, never the recipient.
            </p>
          ) : (
            <p className="faint">
              This message does not use the sending mailbox’s website link (
              <span className="cell-mono">{attribution.url}</span>).
            </p>
          )}
        </div>
      ) : null}{' '}
      <div className="mail-preview__links">
        <p className="faint">
          {links.length === 0
            ? 'No links. Plain text only; nothing is added to the message.'
            : `Direct links, sent exactly as written (${n(links.length)}):`}
        </p>
        {links.length > 0 ? (
          <ul className="plain-list">
            {links.map((l) => (
              <li key={l} className="cell-mono">
                {l}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </article>
  );
}

/** Quality findings with "I reviewed this warning" for advisory ones. Blocking rules have no checkbox. */
export function Findings({
  findings,
  canAcknowledge,
  onAcknowledge,
  busy,
}: {
  findings: {
    code: string;
    blocking: boolean;
    label: string;
    explanation: string;
    sample: string | null;
    acknowledged: boolean;
  }[];
  canAcknowledge: boolean;
  onAcknowledge: (code: string) => void;
  busy: boolean;
}) {
  if (findings.length === 0) return <p className="faint">No warnings for this version.</p>;
  return (
    <ul className="finding-list">
      {findings.map((f) => (
        <li key={f.code} className="finding" data-blocking={f.blocking}>
          <p>
            <Badge tone={f.blocking ? 'down' : f.acknowledged ? 'muted' : 'warn'}>
              {f.blocking ? 'Not allowed' : f.acknowledged ? 'Reviewed' : 'Warning'}
            </Badge>{' '}
            <strong>{f.label}</strong>
            {f.sample ? <span className="faint"> · {f.sample}</span> : null}
          </p>
          <p className="faint">{f.explanation}</p>
          {!f.blocking && !f.acknowledged ? (
            <label className="check">
              <input
                type="checkbox"
                disabled={!canAcknowledge || busy}
                onChange={(e) => {
                  if (e.target.checked) onAcknowledge(f.code);
                }}
              />{' '}
              I reviewed this warning
            </label>
          ) : null}
          {f.blocking ? (
            <p className="faint">This is a plain-text rule. Change the text; it cannot be acknowledged.</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

const draftKey = (workspaceId: string, campaignId: string, leadId: string) =>
  [...campaignKey(workspaceId, campaignId), 'draft', leadId] as const;

/**
 * One person's exact drafts in a side panel: what they would receive, the
 * facts used, missing details, warnings, changes since the previous approval,
 * approve, reject and edit, and the permission evidence on record.
 */
export function DraftDrawer({
  workspaceId,
  campaignId,
  leadId,
  initialStep,
  onClose,
  onChanged,
}: {
  workspaceId: string;
  campaignId: string;
  leadId: string | null;
  initialStep?: SequenceStep;
  onClose: () => void;
  onChanged: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const client = useQueryClient();
  const [chosen, setChosen] = useState<{ leadId: string | null; step: SequenceStep } | null>(null);
  const step: SequenceStep = chosen && chosen.leadId === leadId ? chosen.step : (initialStep ?? 'initial');
  const setStep = (s: SequenceStep) => {
    setChosen({ leadId, step: s });
  };
  const draft = useQuery({
    queryKey: draftKey(workspaceId, campaignId, leadId ?? ''),
    queryFn: () => getDraft(workspaceId, campaignId, leadId ?? ''),
    enabled: leadId !== null,
  });
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (leadId && !dialog.open) dialog.showModal();
    if (!leadId && dialog.open) dialog.close();
  }, [leadId]);

  const update = (d: DraftView) => {
    client.setQueryData(draftKey(workspaceId, campaignId, d.lead.id), d);
    onChanged();
  };
  const d = draft.data;
  const current = d?.steps.find((s) => s.step === step) ?? d?.steps[0];
  return (
    <dialog
      ref={ref}
      className="drawer drawer--wide"
      aria-labelledby={titleId}
      onClose={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="drawer__bar">
        <h2 id={titleId} className="drawer__title">
          {d ? (d.lead.name ?? d.lead.email) : 'Draft'}
        </h2>
        <button type="button" className="btn btn--secondary btn--small" onClick={onClose}>
          Close
        </button>
      </div>
      {draft.isPending && leadId ? (
        <SkeletonRows rows={6} label="Loading the drafts" />
      ) : draft.isError ? (
        <ErrorNotice error={draft.error} onRetry={() => void draft.refetch()} />
      ) : d && current ? (
        <div className="drawer__body">
          <div className="drawer__identity">
            <p className="cell-mono">{d.lead.email}</p>
            <EligibilityBadge status={d.status} />
            {d.variant ? <Badge tone="info">A/B test: variant {d.variant.toUpperCase()}</Badge> : null}
          </div>
          <ReasonBadges reasons={d.reasons} warnings={d.warnings} />
          {d.status === 'blocked' ? (
            <p className="notice notice--error">
              This person is blocked. No approval can change that; the drafts are shown for reference only.
            </p>
          ) : null}
          <div className="segmented" role="tablist" aria-label="Steps">
            {d.steps.map((s) => (
              <button
                key={s.step}
                type="button"
                role="tab"
                aria-selected={s.step === current.step}
                className={s.step === current.step ? 'btn btn--primary btn--small' : 'btn btn--secondary btn--small'}
                onClick={() => {
                  setStep(s.step);
                }}
              >
                {STEP_LABELS[s.step]} · {DRAFT_APPROVAL_TEXT[s.state]}
              </button>
            ))}
          </div>
          <StepReview
            key={`${current.step}-${current.fingerprint}`}
            workspaceId={workspaceId}
            campaignId={campaignId}
            draft={d}
            s={current}
            onUpdated={update}
            onAcknowledged={() => {
              void draft.refetch();
              onChanged();
            }}
          />
          <FactsUsed draft={d} />
          <PermissionSection workspaceId={workspaceId} campaignId={campaignId} draft={d} onUpdated={update} />
          <section className="drawer__section" aria-labelledby={`${titleId}-history`}>
            <h3 id={`${titleId}-history`} className="drawer__heading">
              Decision history
            </h3>
            {d.history.length === 0 ? (
              <p className="faint">No decisions yet.</p>
            ) : (
              <ol className="history">
                {d.history.map((h) => (
                  <li key={h.id} className="history__item">
                    <p className="history__what">
                      <strong>
                        {h.step ? STEP_LABELS[h.step] : 'Plan'} {h.decision === 'approved' ? 'approved' : 'rejected'}
                      </strong>{' '}
                      {h.batch ? <Badge tone="muted">Batch</Badge> : null}{' '}
                      {h.current ? null : <Badge tone="muted">No longer counts</Badge>}
                    </p>
                    <p className="history__by faint">
                      {h.decidedBy ?? 'A member'} · {formatDateTime(h.decidedAt)} · revision {h.revision}
                    </p>
                    {h.note ? <p className="history__reason">{h.note}</p> : null}
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      ) : null}
    </dialog>
  );
}

function FactsUsed({ draft }: { draft: DraftView }) {
  return (
    <section className="drawer__section" aria-label="Facts available for this person">
      <h3 className="drawer__heading">Facts available for personalization</h3>
      {draft.facts.length === 0 ? (
        <p className="faint">No fields recorded for this person.</p>
      ) : (
        <dl className="facts">
          {draft.facts.map((f) => (
            <div key={f.key}>
              <dt>{f.label}</dt>
              <dd>{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="faint">
        Placeholders use these imported fields. An AI draft uses only the fields the campaign allows; each AI version
        lists exactly what it was written from.
      </p>
    </section>
  );
}

function StepReview({
  workspaceId,
  campaignId,
  draft,
  s,
  onUpdated,
  onAcknowledged,
}: {
  workspaceId: string;
  campaignId: string;
  draft: DraftView;
  s: DraftStepView;
  onUpdated: (d: DraftView) => void;
  onAcknowledged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [pasted, setPasted] = useState(false);
  const [subject, setSubject] = useState(s.editSource.subject);
  const [body, setBody] = useState(s.editSource.body);
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const subjectId = useId();
  const bodyId = useId();
  const noteId = useId();
  const decide = useMutation({
    mutationFn: (input: { decision: 'approved' | 'rejected'; note?: string }) =>
      decideDraft(workspaceId, campaignId, draft.lead.id, s.step, { ...input, fingerprint: s.fingerprint }),
    onSuccess: (d) => {
      setRejecting(false);
      setNote('');
      onUpdated(d);
    },
  });
  const edit = useMutation({
    mutationFn: (revert: boolean) =>
      editDraft(workspaceId, campaignId, draft.lead.id, s.step, {
        fingerprint: s.fingerprint,
        ...(revert ? { revert: true } : { subject, body, origin: pasted ? ('pasted' as const) : ('manual' as const) }),
      }),
    onSuccess: (d) => {
      setEditing(false);
      setPasted(false);
      onUpdated(d);
    },
  });
  const ack = useMutation({
    mutationFn: (code: string) =>
      acknowledgeWarning(workspaceId, campaignId, {
        step: s.step,
        leadId: s.ackTarget.leadId,
        fingerprint: s.ackTarget.fingerprint,
        code,
      }),
    onSuccess: onAcknowledged,
  });
  const changed =
    s.previousApproved !== null && (s.previousApproved.subject !== s.subject || s.previousApproved.body !== s.body);
  const error = decide.error ?? edit.error ?? ack.error;
  return (
    <section className="drawer__section" aria-label={`${STEP_LABELS[s.step]} draft`}>
      <h3 className="drawer__heading">
        {STEP_LABELS[s.step]} <StateBadge state={s.state} />{' '}
        {s.origin === 'ai' ? (
          <Badge tone="info">Written by AI</Badge>
        ) : s.origin === 'pasted' ? (
          <Badge tone="info">Pasted from another tool</Badge>
        ) : s.edited ? (
          <Badge tone="info">Edited by hand</Badge>
        ) : (
          <Badge tone="muted">From the template</Badge>
        )}
      </h3>
      {s.step !== 'initial' ? (
        <p className="faint">
          Sent {plural(s.delayDays, 'day')} after the previous step, in the same conversation, only after that step was
          sent and observed. A reply, bounce, opt-out or stop cancels it. Approving the text authorizes nothing to be
          sent now.
        </p>
      ) : null}
      {s.problems && s.problems.length > 0 ? (
        <ProblemList
          problems={s.problems}
          fixFor={(p) => {
            const personal = Boolean(draft.writingMethod);
            // This person's own text is fixed right here; a shared template, the signature or senders in the builder.
            if ((p.fix === 'edit' || p.fix === 'write') && draft.can.edit && (personal || s.edited))
              return {
                kind: 'action',
                run: () => {
                  setEditing(true);
                  focusField(p.field === 'subject' ? subjectId : bodyId, p.token);
                },
              };
            return {
              kind: 'link',
              to: fixLink({ workspaceId, campaignId, leadId: draft.lead.id, personal }, p),
            };
          }}
        />
      ) : s.missing.length > 0 ? (
        <div className="notice notice--warn" role="status">
          <p>
            <strong>Missing details.</strong> This draft cannot be approved until these are filled in:
          </p>
          <ul className="plain-list">
            {s.missing.map((m) => (
              <li key={m.field}>{m.label}</li>
            ))}
          </ul>
          <p className="faint">
            Add the value to the lead, give the placeholder a fallback such as {'{{first_name|there}}'}, or edit this
            draft.
          </p>
        </div>
      ) : null}
      {editing ? (
        <form
          className="stack stack--tight"
          onSubmit={(e) => {
            e.preventDefault();
            edit.mutate(false);
          }}
        >
          <div className="field">
            <label htmlFor={subjectId}>Subject</label>
            <input
              id={subjectId}
              className="input"
              value={subject}
              maxLength={200}
              onChange={(e) => {
                setSubject(e.target.value);
              }}
            />
            <InlineIssues id={`${subjectId}-issues`} step={s.step} field="subject" value={subject} />
          </div>
          <div className="field">
            <label htmlFor={bodyId}>
              {draft.writingMethod
                ? 'Message (the signature is added automatically)'
                : 'Message, including the signature'}
            </label>
            <textarea
              id={bodyId}
              className="textarea textarea--mail"
              value={body}
              rows={12}
              maxLength={12_000}
              onChange={(e) => {
                setBody(e.target.value);
              }}
            />
            <InlineIssues id={`${bodyId}-issues`} step={s.step} field="body" value={body} />
            <p className="field__hint">Placeholders such as {'{{first_name}}'} still work. Plain text only.</p>
          </div>
          <label className="check">
            <input
              type="checkbox"
              checked={pasted}
              onChange={(e) => {
                setPasted(e.target.checked);
              }}
            />{' '}
            I pasted this text from another tool
          </label>
          <div className="actions">
            <button type="submit" className="btn btn--primary" disabled={edit.isPending || !body.trim()}>
              Save this person’s version
            </button>
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </div>
          <p className="faint">The edited version needs its own approval, whatever the campaign’s mode.</p>
        </form>
      ) : (
        <MessagePreview
          from={draft.sender ? `${draft.sender.name ? `${draft.sender.name} ` : ''}<${draft.sender.email}>` : null}
          to={draft.lead.email}
          subject={s.subject}
          body={s.body}
          links={s.links}
          attribution={s.attribution}
        />
      )}
      {draft.can.edit && !editing ? (
        <AiDraftPanel
          workspaceId={workspaceId}
          campaignId={campaignId}
          draft={draft}
          s={s}
          onWritten={onAcknowledged}
        />
      ) : null}
      {changed && s.previousApproved ? (
        <details open>
          <summary>
            Changes since the approval by {s.previousApproved.decidedBy ?? 'a member'} on{' '}
            {formatDate(s.previousApproved.decidedAt)}
          </summary>
          {s.previousApproved.subject !== s.subject ? (
            <TextDiff before={s.previousApproved.subject} after={s.subject} label="Subject changes" />
          ) : null}
          <TextDiff before={s.previousApproved.body} after={s.body} label="Message changes" />
        </details>
      ) : null}
      <h4 className="subhead">Warnings</h4>
      <Findings
        findings={s.findings}
        canAcknowledge={draft.can.approve}
        busy={ack.isPending}
        onAcknowledge={(code) => {
          ack.mutate(code);
        }}
      />
      {!s.edited && s.findings.some((f) => !f.blocking) ? (
        <p className="faint">
          These warnings come from the campaign template. Reviewing one here records it for every draft made from this
          version of the template.
        </p>
      ) : null}
      {error ? <ErrorNotice error={error} /> : null}
      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!s.canApprove || decide.isPending}
          aria-describedby={s.blocker ? `${noteId}-why` : undefined}
          onClick={() => {
            decide.mutate({ decision: 'approved' });
          }}
        >
          Approve this exact version
        </button>
        {draft.can.approve ? (
          <button
            type="button"
            className="btn btn--secondary"
            disabled={decide.isPending || s.state === 'needs_details' || s.state === 'not_allowed'}
            onClick={() => {
              setRejecting(true);
            }}
          >
            Reject
          </button>
        ) : null}
        {draft.can.edit && !editing ? (
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              setSubject(s.editSource.subject);
              setBody(s.editSource.body);
              setEditing(true);
            }}
          >
            Edit for this person
          </button>
        ) : null}
        {draft.can.edit && s.edited ? (
          <button
            type="button"
            className="btn btn--secondary"
            disabled={edit.isPending}
            onClick={() => {
              edit.mutate(true);
            }}
          >
            {draft.writingMethod ? 'Discard this draft' : 'Use the template again'}
          </button>
        ) : null}
      </div>
      {s.blocker && s.state !== 'approved' ? (
        <p id={`${noteId}-why`} className="faint">
          {s.blocker}
        </p>
      ) : null}
      <DraftVersions workspaceId={workspaceId} versions={s.versions ?? []} />
      {s.latest ? (
        <p className="faint">
          Latest decision: {s.latest.decision === 'approved' ? 'approved' : 'rejected'} by{' '}
          {s.latest.decidedBy ?? 'a member'} on {formatDateTime(s.latest.decidedAt)}
          {s.latest.current ? '' : '. It no longer counts because the draft changed since.'}
        </p>
      ) : null}
      <ConfirmDialog
        open={rejecting}
        title={`Reject the ${STEP_LABELS[s.step].toLowerCase()}`}
        confirmLabel="Reject this version"
        busy={decide.isPending}
        confirmDisabled={note.trim().length < 3}
        error={decide.error ? errorText(decide.error) : null}
        onConfirm={() => {
          decide.mutate({ decision: 'rejected', note: note.trim() });
        }}
        onClose={() => {
          setRejecting(false);
        }}
      >
        <div className="field">
          <label htmlFor={noteId}>
            Why? <span className="field__required">(Required)</span>
          </label>
          <textarea
            id={noteId}
            className="textarea"
            rows={3}
            maxLength={300}
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
          <p className="field__hint">The reason stays in the history. Editing the draft returns it for review.</p>
        </div>
      </ConfirmDialog>
    </section>
  );
}

function PermissionSection({
  workspaceId,
  campaignId,
  draft,
  onUpdated,
}: {
  workspaceId: string;
  campaignId: string;
  draft: DraftView;
  onUpdated: (d: DraftView) => void;
}) {
  const client = useQueryClient();
  const [basis, setBasis] = useState<PermissionBasis | ''>('');
  const [reference, setReference] = useState('');
  const [withdrawing, setWithdrawing] = useState(false);
  const [note, setNote] = useState('');
  const basisId = useId();
  const refId = useId();
  const noteId = useId();
  const active = draft.permission.find((p) => !p.withdrawnAt) ?? null;
  const withdrawn = active ? null : (draft.permission.find((p) => p.withdrawnAt) ?? null);
  const [agreedAgain, setAgreedAgain] = useState(false);
  const ready = basis !== '' && reference.trim().length >= 3 && (!withdrawn || agreedAgain);
  const record = useMutation({
    mutationFn: () => {
      if (!basis) throw new Error('Choose a basis first.');
      return recordPermission(workspaceId, campaignId, {
        leadIds: [draft.lead.id],
        basis,
        reference: reference.trim(),
        ...(withdrawn ? { reinstateWithdrawn: true } : {}),
      });
    },
    onSuccess: async () => {
      setReference('');
      setAgreedAgain(false);
      await client.invalidateQueries({ queryKey: campaignKey(workspaceId, campaignId) });
    },
  });
  const withdraw = useMutation({
    mutationFn: () => withdrawPermission(workspaceId, campaignId, draft.lead.id, note.trim()),
    onSuccess: (d) => {
      setWithdrawing(false);
      setNote('');
      onUpdated(d);
    },
  });
  return (
    <section className="drawer__section" aria-label="Permission evidence">
      <h3 className="drawer__heading">Permission evidence</h3>
      <p className="faint">
        An imported, checked or “valid” address is not permission. Record why this person may be contacted, with where
        the evidence is kept. It applies across the workspace until withdrawn or its review date.
      </p>
      {active ? (
        <div className="well">
          <p>
            <strong>{PERMISSION_BASIS_TEXT[active.basis].label}</strong> · {active.reference}
          </p>
          <p className="faint">
            Recorded by {active.recordedBy ?? 'a member'} on {formatDate(active.recordedAt)}. Review by{' '}
            {formatDay(active.reviewOn)}.
          </p>
          {draft.can.recordPermission ? (
            <button
              type="button"
              className="btn btn--secondary btn--small"
              onClick={() => {
                setWithdrawing(true);
              }}
            >
              Withdraw
            </button>
          ) : null}
        </div>
      ) : draft.can.recordPermission ? (
        <form
          className="form-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) record.mutate();
          }}
        >
          {withdrawn ? (
            <div className="field">
              <p className="notice notice--warn">
                Permission was withdrawn on {formatDate(withdrawn.withdrawnAt ?? withdrawn.recordedAt)}
                {withdrawn.withdrawnNote ? `: ${withdrawn.withdrawnNote}` : '.'}
              </p>
              <label className="check">
                <input
                  type="checkbox"
                  checked={agreedAgain}
                  onChange={(e) => {
                    setAgreedAgain(e.target.checked);
                  }}
                />{' '}
                They have agreed again since then, and the evidence below shows it
              </label>
            </div>
          ) : null}
          <div className="field">
            <label htmlFor={basisId}>Basis</label>
            <select
              id={basisId}
              className="select"
              value={basis}
              onChange={(e) => {
                setBasis(e.target.value as PermissionBasis | '');
              }}
            >
              <option value="">Choose a basis</option>
              {PERMISSION_BASES.map((b) => (
                <option key={b} value={b}>
                  {PERMISSION_BASIS_TEXT[b].label}
                </option>
              ))}
            </select>
            {basis ? <p className="field__hint">{PERMISSION_BASIS_TEXT[basis].explanation}</p> : null}
          </div>
          <div className="field">
            <label htmlFor={refId}>
              Where the evidence is kept <span className="field__required">(Required)</span>
            </label>
            <input
              id={refId}
              className="input"
              value={reference}
              maxLength={300}
              onChange={(e) => {
                setReference(e.target.value);
              }}
            />
          </div>
          <button type="submit" className="btn btn--secondary" disabled={record.isPending || !ready}>
            Record evidence
          </button>
          {record.isError ? <ErrorNotice error={record.error} /> : null}
          {record.isSuccess ? <p className="faint">Recorded. The checks update in a moment.</p> : null}
        </form>
      ) : (
        <p className="faint">No evidence recorded. Owners and operators can record it.</p>
      )}
      <ConfirmDialog
        open={withdrawing}
        title="Withdraw permission evidence"
        confirmLabel="Withdraw"
        busy={withdraw.isPending}
        confirmDisabled={note.trim().length < 3}
        error={withdraw.error ? errorText(withdraw.error) : null}
        onConfirm={() => {
          withdraw.mutate();
        }}
        onClose={() => {
          setWithdrawing(false);
        }}
      >
        <div className="field">
          <label htmlFor={noteId}>
            Why? <span className="field__required">(Required)</span>
          </label>
          <input
            id={noteId}
            className="input"
            value={note}
            maxLength={300}
            onChange={(e) => {
              setNote(e.target.value);
            }}
          />
        </div>
      </ConfirmDialog>
    </section>
  );
}

/** The forecast, clearly marked as a simulation. */
export function ForecastView({ result }: { result: SimulationResult }) {
  const f = result.forecast;
  const a = result.audience;
  const max = f.days.reduce((m, d) => Math.max(m, d.initial + d.followUp1 + d.followUp2), 0);
  const shown = f.days.slice(0, 120);
  return (
    <div className="stack">
      <p className="notice notice--warn">
        <strong>Simulation only.</strong> Nothing was sent, scheduled or reserved, no AI was used and no live counter
        changed. Real readiness: not ready. {result.realReadiness.reasons.join(' ')}
      </p>
      {result.planning ? (
        <p className="notice">
          <strong>Hypothetical capacity.</strong>{' '}
          {plural(result.planning.mailboxes, 'assumed mailbox', 'assumed mailboxes')} at up to{' '}
          {plural(result.planning.perMailboxDaily, 'email', 'emails')} a day each, on one domain. These are estimates,
          not your mailboxes or a provider allowance.
        </p>
      ) : null}
      <dl className="tally" aria-label="Audience in the simulation">
        <Tally label="Unique people" value={a.unique} />
        <Tally label="Eligible" value={a.eligible} tone="ok" />
        <Tally label="On hold" value={a.held} />
        <Tally label="Blocked" value={a.blocked} tone={a.blocked > 0 ? 'down' : undefined} />
        <Tally label="Awaiting approval" value={a.awaitingApproval} />
        <Tally label="Missing details" value={a.missingDetails} />
        <Tally label="Included in this forecast" value={a.included} />
      </dl>
      <dl className="tally" aria-label="Messages">
        <Tally label="Initial emails" value={f.totals.initial} />
        <Tally label="Follow-up 1" value={f.totals.followUp1} />
        <Tally label="Follow-up 2" value={f.totals.followUp2} />
        <Tally label="Most possible" value={f.totals.maxPossible} />
        <Tally label="Busiest day" value={f.peakDay} />
        <Tally label="Average per sending day" value={f.averagePerSendingDay} />
      </dl>
      {f.problems.length > 0 ? (
        <ul className="notice notice--warn plain-list">
          {f.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      <dl className="facts">
        <div>
          <dt>Next eligible time</dt>
          <dd>{f.nextEligibleAt ? `${formatDateTime(f.nextEligibleAt)} (your clock)` : 'None in the schedule'}</dd>
        </div>
        <div>
          <dt>First and last sending day</dt>
          <dd>
            {f.firstSendDate ? `${formatDay(f.firstSendDate)} to ${formatDay(f.lastSendDate ?? f.firstSendDate)}` : '—'}{' '}
            ({result.timeZone})
          </dd>
        </div>
        <div>
          <dt>Estimated completion</dt>
          <dd>
            {f.lastSendDate && f.unfinished.messages === 0
              ? `${formatDay(f.lastSendDate)}, after ${plural(f.sendingDays, 'sending day')} over ${plural(f.calendarDays, 'calendar day')}`
              : f.unfinished.messages > 0
                ? 'Does not finish within the schedule'
                : '—'}
          </dd>
        </div>
        <div>
          <dt>Pace per mailbox on a busy day</dt>
          <dd>{f.spacingMinutes ? `About one message every ${plural(f.spacingMinutes, 'minute')}` : '—'}</dd>
        </div>
      </dl>
      {f.unfinished.messages > 0 ? (
        <div className="notice notice--error" role="status">
          <p>
            <strong>
              {plural(f.unfinished.messages, 'message')} for {plural(f.unfinished.contacts, 'person', 'people')} do not
              fit.
            </strong>{' '}
            Initial {n(f.unfinished.initial)}, Follow-up 1 {n(f.unfinished.followUp1)}, Follow-up 2{' '}
            {n(f.unfinished.followUp2)}. ColdOutbox never raises a limit to meet a date: extend the end date, add
            sending days or mailboxes, or reduce the audience.
          </p>
          {f.unfitted.length > 0 ? (
            <details>
              <summary>People who do not fit (first {n(f.unfitted.length)})</summary>
              <ul className="plain-list">
                {f.unfitted.map((u) => (
                  <li key={u.leadId} className="cell-mono">
                    {u.email}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
      {f.limiting.length > 0 ? (
        <section aria-label="Limiting factors">
          <h4 className="subhead">What limits the pace</h4>
          <ul className="flag-list">
            {f.limiting.map((l) => (
              <li key={l.factor}>
                <span className="flag-list__count">{n(l.days)}</span>{' '}
                {l.factor === 'end_date' || l.factor === 'horizon' ? '' : 'days: '}
                {l.text}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {f.clockChanges.length > 0 || f.windowNotes.length > 0 ? (
        <section aria-label="Clock changes">
          <h4 className="subhead">Clock changes</h4>
          <ul className="plain-list">
            {f.clockChanges.map((c) => (
              <li key={c.date}>
                {formatDay(c.date)}: the zone moves from {c.from} to {c.to}. The window stays at the same local times.
              </li>
            ))}
            {f.windowNotes.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {shown.length > 0 ? (
        <section aria-label="Daily workload">
          <h4 className="subhead">
            Daily workload{f.days.length > shown.length ? ` (first ${n(shown.length)} sending days)` : ''}
          </h4>
          <div className="workload" role="img" aria-label={`Messages per sending day, at most ${n(max)}`}>
            {shown.map((d) => {
              const total = d.initial + d.followUp1 + d.followUp2;
              return (
                <span
                  key={d.date}
                  className="workload__bar"
                  title={`${d.date}: ${String(d.initial)} initial, ${String(d.followUp1)} follow-up 1, ${String(d.followUp2)} follow-up 2`}
                  style={{ height: `${String(max > 0 ? Math.max(4, Math.round((total / max) * 100)) : 0)}%` }}
                >
                  <span
                    className="workload__fu"
                    style={{
                      height: `${String(total > 0 ? Math.round(((d.followUp1 + d.followUp2) / total) * 100) : 0)}%`,
                    }}
                  />
                </span>
              );
            })}
          </div>
          <p className="faint">Lower part: initial emails. Upper part: follow-ups. Hover a bar for the day.</p>
        </section>
      ) : null}
      <div className="table-scroll table-scroll--short">
        <table className="grid">
          <caption className="visually-hidden">Workload per mailbox</caption>
          <thead>
            <tr>
              <th scope="col">Mailbox</th>
              <th scope="col">Domain</th>
              <th scope="col" className="num">
                Initial
              </th>
              <th scope="col" className="num">
                Follow-ups
              </th>
              <th scope="col" className="num">
                Total
              </th>
              <th scope="col" className="num">
                Busiest day
              </th>
            </tr>
          </thead>
          <tbody>
            {f.perMailbox.map((m) => (
              <tr key={m.id}>
                <th scope="row" className="cell-mono">
                  {m.email}
                </th>
                <td>{m.domain}</td>
                <td className="num">{n(m.initial)}</td>
                <td className="num">{n(m.followUps)}</td>
                <td className="num">{n(m.total)}</td>
                <td className="num">{n(m.peak)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {f.perDomain.length > 0 ? (
        <ul className="flag-list">
          {f.perDomain.map((d) => (
            <li key={d.domain}>
              <span className="flag-list__count">{n(d.total)}</span> from {d.domain} (
              {plural(d.mailboxes, 'mailbox', 'mailboxes')}, busiest day {n(d.peak)})
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function Tally({ label, value, tone }: { label: string; value: number; tone?: 'ok' | 'down' }) {
  return (
    <div className="tally__item" data-tone={tone}>
      <dt>{label}</dt>
      <dd>{n(value)}</dd>
    </div>
  );
}

export function Pager({
  page,
  pageCount,
  onPage,
  label,
}: {
  page: number;
  pageCount: number;
  onPage: (p: number) => void;
  label: string;
}): ReactNode {
  if (pageCount <= 1) return null;
  return (
    <nav className="pager" aria-label={label}>
      <button
        type="button"
        className="btn btn--secondary btn--small"
        disabled={page <= 1}
        onClick={() => {
          onPage(page - 1);
        }}
      >
        Previous
      </button>
      <span className="readout">
        Page {n(page)} of {n(pageCount)}
      </span>
      <button
        type="button"
        className="btn btn--secondary btn--small"
        disabled={page >= pageCount}
        onClick={() => {
          onPage(page + 1);
        }}
      >
        Next
      </button>
    </nav>
  );
}

const ORIGIN_TEXT: Record<DraftVersionView['origin'], string> = {
  manual: 'Edited by hand',
  pasted: 'Pasted from another tool',
  ai: 'Written by AI',
  template: 'Filled from the structure',
  external_ai: 'Imported from an external AI',
  reverted: 'Returned to the template',
};

/** Every saved version of this person's draft (1.49): nothing is lost when editing or regenerating. */
function DraftVersions({ workspaceId, versions }: { workspaceId: string; versions: DraftVersionView[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (versions.length === 0) return null;
  return (
    <details className="versions">
      <summary>Earlier versions ({n(versions.length)})</summary>
      <ol className="history">
        {versions.map((v) => (
          <li key={v.id} className="history__item">
            <p className="history__what">
              <strong>{ORIGIN_TEXT[v.origin]}</strong> {v.current ? <Badge tone="info">Current</Badge> : null}
            </p>
            <p className="history__by faint">
              {v.createdBy ?? 'A member'} · {formatDateTime(v.createdAt)}
            </p>
            {v.origin !== 'reverted' ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                aria-expanded={open === v.id}
                onClick={() => {
                  setOpen(open === v.id ? null : v.id);
                }}
              >
                {open === v.id ? 'Hide' : 'Show this version'}
              </button>
            ) : null}
            {open === v.id ? (
              <div className="stack stack--tight">
                <pre className="well well--message">
                  {v.subject ? `Subject: ${v.subject}\n\n` : ''}
                  {v.body}
                </pre>
                {v.aiTaskId ? <VersionInputs workspaceId={workspaceId} taskId={v.aiTaskId} /> : null}
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </details>
  );
}
