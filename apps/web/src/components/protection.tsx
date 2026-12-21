import { useMutation } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { HoldView, RecipientEventView, SuppressionReasonValue } from '@coldoutbox/contracts';
import {
  AUTO_KIND_LABELS,
  CHECK_STATUS_LABELS,
  FAILURE_CATEGORY_LABELS,
  FAILURE_TEXT,
  HOLD_SCOPE_LABELS,
  HOLD_TEXT,
  type CheckStatus,
  type FailureCategory,
} from '@coldoutbox/core';
import { releaseHold } from '../api.ts';
import { errorText, formatDate, formatDateTime } from './common.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from './fields.tsx';
import { Badge, type Tone } from './leads.tsx';

/** Shared pieces of the S04 screens: holds, recipient history and check results. Colour always comes with text. */

/** Why an address is on the do-not-contact list, and whether it can be withdrawn. */
export const SUPPRESSION_REASON_TEXT: Record<SuppressionReasonValue, { label: string; explanation: string }> = {
  manual: {
    label: 'Marked by hand',
    explanation: 'A member stopped contact. An owner can withdraw a mistaken entry, with a reason.',
  },
  imported_refusal: {
    label: 'Refusal in an imported file',
    explanation: 'A file recorded that this person refused contact. It cannot be withdrawn.',
  },
  recipient_request: {
    label: 'The person asked to stop',
    explanation: 'The recipient’s own request. It can never be withdrawn.',
  },
  delivery_failure: {
    label: 'Address failed permanently',
    explanation: 'A delivery report said the address does not exist. An owner can withdraw it if the report was wrong.',
  },
};

export const CHECK_TONE: Record<CheckStatus, Tone> = {
  ok: 'ok',
  warning: 'warn',
  missing: 'down',
  incorrect: 'down',
  unknown: 'muted',
};

export function CheckBadge({ status }: { status: CheckStatus }) {
  return <Badge tone={CHECK_TONE[status]}>{CHECK_STATUS_LABELS[status]}</Badge>;
}

export const CATEGORY_TONE: Record<FailureCategory, Tone> = {
  permanent: 'down',
  temporary: 'warn',
  sender_restriction: 'down',
  unclear: 'muted',
};

const date = (value: string) => formatDate(`${value}T12:00:00Z`);

/** A form field that must be filled, with its error under it. */
export function RequiredNote({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
}) {
  const id = useId();
  const [touched, setTouched] = useState(false);
  const missing = touched && !isFilled(value);
  return (
    <div className="field">
      <RequiredLabel htmlFor={id}>{label}</RequiredLabel>
      {hint ? (
        <p id={`${id}-hint`} className="field__hint">
          {hint}
        </p>
      ) : null}
      <input
        id={id}
        className="input"
        value={value}
        maxLength={300}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        onBlur={() => {
          setTouched(true);
        }}
        {...requiredInputProps({ invalid: missing, errorId: `${id}-error`, ...(hint ? { hintId: `${id}-hint` } : {}) })}
      />
      <FieldError id={`${id}-error`} message={missing ? 'Enter a reason in a few words.' : null} />
    </div>
  );
}

/** Release one hold with a reason. The server checks the role again. */
export function ReleaseHoldButton({
  workspaceId,
  hold,
  onReleased,
  label = 'Release',
}: {
  workspaceId: string;
  hold: HoldView;
  onReleased: () => void;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const release = useMutation({
    mutationFn: () => releaseHold(workspaceId, hold.id, note),
    onSuccess: () => {
      setOpen(false);
      setNote('');
      onReleased();
    },
  });
  if (!hold.canRelease) return null;
  const text = HOLD_TEXT[hold.reason];
  return (
    <>
      <button
        type="button"
        className="btn btn--secondary btn--small"
        aria-label={`${label}: ${text.label}, ${hold.target}`}
        onClick={() => {
          release.reset();
          setOpen(true);
        }}
      >
        {label}
      </button>
      <ConfirmDialog
        open={open}
        title={`Release this hold?`}
        confirmLabel="Release hold"
        tone="primary"
        busy={release.isPending}
        confirmDisabled={!isFilled(note)}
        error={release.isError ? errorText(release.error) : null}
        onConfirm={() => {
          release.mutate();
        }}
        onClose={() => {
          setOpen(false);
        }}
      >
        <p>
          <strong>{text.label}</strong> on {HOLD_SCOPE_LABELS[hold.scope].toLowerCase()} {hold.target}. {text.action}
        </p>
        <p className="faint">
          Releasing does not send anything. The hold and your reason stay in the history. A do-not-contact entry is
          never affected.
        </p>
        <RequiredNote label="Why is it safe to release?" value={note} onChange={setNote} />
      </ConfirmDialog>
    </>
  );
}

export function HoldItem({
  workspaceId,
  hold,
  onChanged,
  showTarget = true,
  extra,
}: {
  workspaceId: string;
  hold: HoldView;
  onChanged: () => void;
  showTarget?: boolean;
  extra?: ReactNode;
}) {
  const text = HOLD_TEXT[hold.reason];
  return (
    <li className="hold" data-active={hold.applies}>
      <div className="hold__main">
        <p className="hold__title">
          <Badge tone={hold.releasedAt ? 'muted' : hold.applies ? 'warn' : 'muted'}>
            {hold.releasedAt ? 'Released' : hold.applies ? 'On hold' : 'Ended'}
          </Badge>{' '}
          <strong>{text.label}</strong>
          {showTarget ? (
            <>
              {' · '}
              {HOLD_SCOPE_LABELS[hold.scope]}:{' '}
              {hold.lead ? (
                <Link to={`/w/${workspaceId}/leads?lead=${hold.lead.id}`}>{hold.target}</Link>
              ) : (
                <span className="cell-mono">{hold.target}</span>
              )}
            </>
          ) : null}
        </p>
        <p className="faint">
          {text.explanation}
          {hold.untilOn ? ` Back on ${date(hold.untilOn)} (as the reply stated).` : ''}
          {hold.reason === 'out_of_office' && !hold.untilOn ? ' The reply gave no clear return date.' : ''}
          {hold.detail ? ` Report code ${hold.detail}.` : ''}
        </p>
        {hold.note ? <p className="faint">Note: “{hold.note}”</p> : null}
        <p className="faint">
          {hold.source === 'person' ? `Added by ${hold.createdBy ?? 'a former member'}` : 'Added automatically'} ·{' '}
          {formatDateTime(hold.createdAt)}
          {hold.releasedAt
            ? ` · released ${formatDateTime(hold.releasedAt)}${hold.releasedBy ? ` by ${hold.releasedBy}` : ''}${hold.releaseNote ? `: “${hold.releaseNote}”` : ''}`
            : ''}
        </p>
        {!hold.releasedAt ? <p className="hold__action">Next step: {text.action}</p> : null}
      </div>
      <div className="hold__actions">
        {extra}
        {!hold.releasedAt ? <ReleaseHoldButton workspaceId={workspaceId} hold={hold} onReleased={onChanged} /> : null}
      </div>
    </li>
  );
}

export function HoldList({
  workspaceId,
  holds,
  onChanged,
  empty,
  showTarget = true,
  label,
}: {
  workspaceId: string;
  holds: HoldView[];
  onChanged: () => void;
  empty: string;
  showTarget?: boolean;
  label: string;
}) {
  if (holds.length === 0) return <p className="faint">{empty}</p>;
  return (
    <ul className="hold-list" aria-label={label}>
      {holds.map((h) => (
        <HoldItem key={h.id} workspaceId={workspaceId} hold={h} onChanged={onChanged} showTarget={showTarget} />
      ))}
    </ul>
  );
}

/** What one recipient event was, in words, with its next step. */
export function eventText(e: RecipientEventView): {
  label: string;
  tone: Tone;
  explanation: string;
  action: string | null;
} {
  if (e.kind === 'delivery_failure' && e.category) {
    const reason = FAILURE_TEXT[e.reason ?? 'unclear'];
    return {
      label: `${FAILURE_CATEGORY_LABELS[e.category]}: ${reason.label}`,
      tone: CATEGORY_TONE[e.category],
      explanation: reason.explanation,
      action: reason.action,
    };
  }
  if (e.kind === 'out_of_office') {
    return {
      label: AUTO_KIND_LABELS.out_of_office,
      tone: 'info',
      explanation: e.returnOn
        ? `An automatic absence reply. Back on ${date(e.returnOn)}, as the reply stated. Not counted as a human reply.`
        : 'An automatic absence reply with no clear return date. Not counted as a human reply.',
      action: 'Reminders wait. Nothing to do now.',
    };
  }
  if (e.kind === 'auto_reply') {
    return {
      label: AUTO_KIND_LABELS.auto_reply,
      tone: 'muted',
      explanation: 'An automatic reply, such as a ticket acknowledgement. Not counted as a human reply.',
      action: null,
    };
  }
  return {
    label: 'Possible stop request',
    tone: 'warn',
    explanation: 'A reply from this person may ask to stop contact. It is held for a person to confirm.',
    action: 'Read the reply, then confirm the opt-out or release the hold.',
  };
}

export function EventList({
  workspaceId,
  events,
  empty,
  showLead = true,
  label,
}: {
  workspaceId: string;
  events: RecipientEventView[];
  empty: string;
  showLead?: boolean;
  label: string;
}) {
  if (events.length === 0) return <p className="faint">{empty}</p>;
  return (
    <ul className="event-list" aria-label={label}>
      {events.map((e) => {
        const t = eventText(e);
        return (
          <li key={e.id} className="event">
            <p>
              <Badge tone={t.tone}>{t.label}</Badge>
              {e.statusCode ? <span className="cell-mono"> {e.statusCode}</span> : null}
            </p>
            <p className="faint">{t.explanation}</p>
            {t.action ? <p className="faint">Next step: {t.action}</p> : null}
            <p className="faint">
              {showLead ? (
                e.lead ? (
                  <>
                    <Link to={`/w/${workspaceId}/leads?lead=${e.lead.id}`}>{e.lead.name ?? e.lead.email}</Link> ·{' '}
                  </>
                ) : (
                  <>
                    {e.recipientDomain
                      ? `A recipient at ${e.recipientDomain} who is not a lead`
                      : 'Recipient not named in the report'}{' '}
                    ·{' '}
                  </>
                )
              ) : null}
              In {e.mailboxEmail} · <time dateTime={e.occurredAt}>{formatDateTime(e.occurredAt)}</time>
            </p>
          </li>
        );
      })}
    </ul>
  );
}
