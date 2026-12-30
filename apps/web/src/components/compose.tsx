import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import type {
  ComposeContentInput,
  ComposeMailbox,
  ComposeOverview,
  ComposePreview,
  ComposeResult,
  ComposeScheduleInput,
  RecipientCheck,
} from '@coldoutbox/contracts';
import {
  PERMISSION_BASES,
  PERMISSION_BASIS_TEXT,
  composeBody,
  composeRecipient,
  localToUtc,
  scheduleInstant,
  wallTime,
  type ContactBasisState,
  type PermissionBasis,
} from '@coldoutbox/core';
import { checkComposeRecipient, previewCompose } from '../api.ts';
import { errorText } from './common.tsx';
import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  InfoIcon,
  SearchIcon,
  ShieldIcon,
  WarnIcon,
} from './icons.ts';
import { n, plural } from './leads.tsx';
import { untilText } from './send-limits.tsx';
import { PopoverPanel, useIds, usePopover } from './ui/Popover.tsx';
import { workspaceKey } from './workspace.ts';

/** Shared pieces of the Compose page: the sender picker, capacity, recipient history, schedule and preview. */

export const composeKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'compose'] as const;

export type Content = ComposeContentInput;
export const EMPTY_CONTENT: Content = { mailboxId: null, recipient: '', subject: '', body: '', signature: '' };

export const sameContent = (a: Content, b: Content) =>
  a.mailboxId === b.mailboxId &&
  a.recipient === b.recipient &&
  a.subject === b.subject &&
  a.body === b.body &&
  a.signature === b.signature;

/** Worth saving as a draft: something beyond a chosen mailbox and a remembered signature. */
export const hasWriting = (c: Content) => c.recipient.trim() !== '' || c.subject.trim() !== '' || c.body.trim() !== '';

export const ZONES = (() => {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['UTC'];
  }
})();

export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** "Tue 14 Jan 2026, 09:00" in a zone. */
export function zonedText(iso: string, zone: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: zone,
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

export function relativeText(iso: string, now = Date.now()): string {
  const diff = Date.parse(iso) - now;
  const abs = Math.abs(diff);
  const minutes = Math.round(abs / 60_000);
  const unit =
    minutes < 60
      ? `${String(minutes)} min`
      : minutes < 2880
        ? `${String(Math.round(minutes / 60))} h`
        : `${String(Math.round(minutes / 1440))} days`;
  return diff >= 0 ? `in ${unit}` : `${unit} ago`;
}

/** A chosen local time checked against the current clock (past, too soon or too far are refused). */
export const checkSchedule = (s: ComposeScheduleInput) => scheduleInstant(s, Date.now());

/** A chosen local date and time as words in its own zone (display only; the server computes it again). */
export function scheduleText(s: ComposeScheduleInput): string {
  const m = /^(\d{2}):(\d{2})$/.exec(s.time);
  if (!m) return `${s.date} ${s.time}`;
  try {
    const at = localToUtc(s.date, Number(m[1]) * 60 + Number(m[2]), s.timeZone).at;
    return zonedText(new Date(at).toISOString(), s.timeZone);
  } catch {
    return `${s.date} ${s.time}`;
  }
}

/** A schedule's fields for an instant in a zone (to start editing an existing time). */
export function scheduleFields(iso: string, zone: string): ComposeScheduleInput {
  const w = wallTime(zone, Date.parse(iso));
  const h = Math.floor(w.minutes / 60);
  const m = w.minutes % 60;
  return { date: w.date, time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`, timeZone: zone };
}

// ---------------------------------------------------------------------------
// From: a searchable list of sending mailboxes, grouped by domain
// ---------------------------------------------------------------------------

function MailboxBadges({ m }: { m: ComposeMailbox }) {
  return (
    <span className="badges">
      {m.simulated ? (
        <span className="badge" data-tone="info">
          Simulated
        </span>
      ) : null}
      {m.status !== 'connected' ? (
        <span className="badge" data-tone="warn">
          {m.status.replace(/_/g, ' ')}
        </span>
      ) : !m.available ? (
        <span className="badge" data-tone="muted">
          Unavailable
        </span>
      ) : null}
    </span>
  );
}

export function MailboxPicker({
  mailboxes,
  value,
  disabled,
  invalid,
  describedBy,
  onChange,
}: {
  mailboxes: ComposeMailbox[];
  value: string | null;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  onChange: (id: string) => void;
}) {
  const [state, trigger, panel] = usePopover();
  const panelId = useIds('from-list');
  const labelId = useId();
  const [q, setQ] = useState('');
  const [why, setWhy] = useState<string | null>(null);
  const selected = mailboxes.find((m) => m.id === value) ?? null;
  const query = q.trim().toLowerCase();
  const shown = mailboxes.filter(
    (m) =>
      !query ||
      m.email.toLowerCase().includes(query) ||
      (m.displayName ?? '').toLowerCase().includes(query) ||
      m.domain.includes(query),
  );
  const domains = [...new Set(shown.map((m) => m.domain))];
  return (
    <div className="from-picker">
      <button
        ref={trigger}
        type="button"
        id="compose-from"
        className="from-picker__button"
        aria-haspopup="true"
        aria-expanded={state.open}
        aria-controls={state.mounted ? panelId : undefined}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={() => {
          setWhy(null);
          state.toggle();
        }}
      >
        {selected ? (
          <span className="from-picker__value">
            <span className="from-picker__name">
              {selected.displayName ? <strong>{selected.displayName}</strong> : null}
              <span className={selected.displayName ? 'faint' : undefined}>{selected.email}</span>
            </span>
            <MailboxBadges m={selected} />
          </span>
        ) : (
          <span className="from-picker__placeholder">Choose a sending mailbox</span>
        )}
        <ChevronDownIcon aria-hidden />
      </button>
      <PopoverPanel
        state={state}
        panel={panel}
        label="Sending mailboxes"
        id={panelId}
        align="start"
        className="from-picker__panel"
      >
        <div className="from-picker__search">
          <SearchIcon aria-hidden />
          <label htmlFor={`${panelId}-q`} className="visually-hidden">
            Search mailboxes
          </label>
          <input
            id={`${panelId}-q`}
            data-autofocus
            className="input input--compact"
            type="search"
            placeholder="Search mailboxes"
            autoComplete="off"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
            }}
          />
        </div>
        {mailboxes.length === 0 ? (
          <p className="from-picker__empty">
            No sending mailboxes yet. Connect one in <Link to="../mailboxes">Mailboxes</Link>.
          </p>
        ) : shown.length === 0 ? (
          <p className="from-picker__empty">No mailbox matches “{q}”.</p>
        ) : (
          <div className="from-picker__groups" id={labelId}>
            {domains.map((d) => (
              <div key={d} role="group" aria-label={d} className="from-picker__group">
                <p className="popover__label">{d}</p>
                {shown
                  .filter((m) => m.domain === d)
                  .map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className="popover__item from-picker__item"
                      aria-current={m.id === value ? 'true' : undefined}
                      aria-disabled={!m.available || undefined}
                      onClick={() => {
                        if (!m.available) {
                          setWhy(`${m.email}: ${m.problem ?? 'Not available.'}`);
                          return;
                        }
                        onChange(m.id);
                        setQ('');
                        state.close();
                      }}
                    >
                      <span className="from-picker__item-main">
                        <span className="from-picker__item-head">
                          <span className="from-picker__item-name">{m.displayName ?? m.email}</span>
                          <MailboxBadges m={m} />
                          {m.id === value ? <CheckIcon aria-hidden className="from-picker__tick" /> : null}
                        </span>
                        {m.displayName ? <span className="from-picker__item-email">{m.email}</span> : null}
                        <span
                          className={
                            m.available ? 'from-picker__item-sub' : 'from-picker__item-sub from-picker__item-sub--why'
                          }
                        >
                          {m.available
                            ? `${n(Math.min(m.allowance.remaining, m.domainAllowance.remaining))} of ${n(m.allowance.limit)} left in the last 24 hours`
                            : (m.problem ?? 'Unavailable')}
                        </span>
                      </span>
                    </button>
                  ))}
              </div>
            ))}
          </div>
        )}
        {why ? (
          <p className="from-picker__why" role="status">
            <AlertIcon aria-hidden /> {why}
          </p>
        ) : null}
      </PopoverPanel>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Capacity: the strictest of mailbox, domain and workspace, as the worker counts it
// ---------------------------------------------------------------------------

export function capacityFor(overview: ComposeOverview, mailbox: ComposeMailbox) {
  const all = [mailbox.allowance, mailbox.domainAllowance, overview.workspace];
  const effective = Math.min(...all.map((a) => a.remaining));
  const full = all.filter((a) => a.remaining === 0);
  const next =
    effective === 0 && full.every((a) => a.nextFreeAt)
      ? (full.map((a) => a.nextFreeAt ?? '').sort((a, b) => b.localeCompare(a))[0] ?? null)
      : null;
  return { effective, next };
}

export function CapacityPanel({
  overview,
  mailbox,
  workspaceId,
}: {
  overview: ComposeOverview;
  mailbox: ComposeMailbox | null;
  workspaceId: string;
}) {
  if (!mailbox)
    return (
      <section className="compose-side__card" aria-labelledby="cap-title">
        <h2 id="cap-title" className="compose-side__title">
          Sending capacity
        </h2>
        <p className="faint">Choose a mailbox to see what it can still send in the next 24 hours.</p>
      </section>
    );
  const { effective, next } = capacityFor(overview, mailbox);
  const rows = [
    { label: 'Mailbox', a: mailbox.allowance },
    { label: 'Domain', a: mailbox.domainAllowance },
    { label: 'Workspace', a: overview.workspace },
  ];
  return (
    <section className="compose-side__card" aria-labelledby="cap-title" data-empty={effective === 0 || undefined}>
      <h2 id="cap-title" className="compose-side__title">
        Sending capacity <span className="faint">· rolling 24 h</span>
      </h2>
      <dl className="cap-list">
        {rows.map((r) => (
          <div key={r.label} data-state={r.a.state}>
            <dt>{r.label}</dt>
            <dd className="num">
              <strong>{n(r.a.remaining)}</strong> of {n(r.a.limit)} remaining
            </dd>
          </div>
        ))}
      </dl>
      <p className="cap-effective">
        Available now: <strong className="num">{n(effective)}</strong> {effective === 1 ? 'email' : 'emails'}
      </p>
      {effective === 0 ? (
        <p className="notice notice--warn cap-warn" role="status">
          <WarnIcon aria-hidden />
          <span>
            {next
              ? `Capacity is used up. The next email fits ${untilText(next) ?? 'soon'}. A confirmed email waits until then.`
              : 'Capacity is used up and a limit of 0 pauses sending. A confirmed email waits until the limit is raised.'}
          </span>
        </p>
      ) : null}
      <p className="faint cap-note">
        Shared with campaigns, replies and tests. <Link to={`/w/${workspaceId}/sending/limits`}>Global limits</Link>
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Recipient history: a compact warning, details on demand
// ---------------------------------------------------------------------------

export function useRecipientCheck(workspaceId: string, recipient: string) {
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const parsed = composeRecipient(recipient);
    const next = parsed.ok ? parsed.email : '';
    const timer = setTimeout(() => {
      setDebounced(next);
    }, 450);
    return () => {
      clearTimeout(timer);
    };
  }, [recipient]);
  const key = debounced.toLowerCase();
  const query = useQuery({
    queryKey: [...composeKey(workspaceId), 'recipient', key],
    queryFn: () => checkComposeRecipient(workspaceId, debounced),
    enabled: debounced !== '',
    staleTime: 30_000,
    retry: 1,
  });
  // Only an answer for the address in the field right now is ever shown: a slower answer for an earlier
  // address, or one still waiting for the pause in typing, shows nothing.
  const current = composeRecipient(recipient);
  const matches = current.ok && current.email.toLowerCase() === key;
  return {
    data: matches ? query.data : undefined,
    pending: current.ok && (!matches || query.isPending),
    failed: matches && query.isError,
    retry: () => void query.refetch(),
  };
}

type Tone = 'info' | 'warn' | 'block';

function Item({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <li className="rp__item" data-tone={tone}>
      {tone === 'block' ? (
        <AlertIcon aria-hidden />
      ) : tone === 'warn' ? (
        <WarnIcon aria-hidden />
      ) : (
        <InfoIcon aria-hidden />
      )}
      <span>{children}</span>
    </li>
  );
}

function contactLine(c: RecipientCheck['recent'][number]) {
  return `${c.label}${c.campaignName ? ` · ${c.campaignName}` : ''} · ${c.sender} · ${c.statusText}`;
}

const CAMPAIGN_TEXT = {
  active: 'Included in active campaign',
  paused: 'Included in paused campaign',
  draft: 'In draft campaign (not launched, nothing sent from it)',
  finished: 'Was in campaign',
} as const;

/**
 * What the workspace already knows about the address in the To field, under it: the lead, campaign
 * membership, earlier emails and replies, planned outreach, imported history and any mandatory
 * restriction. Blue informs, amber is earlier or planned outreach, red blocks sending. Links open in a
 * new tab so the email being written stays as it is, and appear only for what the person may open.
 */
export function RecipientPanel({ check, workspaceId }: { check: RecipientCheck; workspaceId: string }) {
  const [open, setOpen] = useState<null | 'history' | 'campaigns'>(null);
  const ids = { history: useId(), campaigns: useId() };
  if (!check.valid) return null;
  const { lead, lastContact: last, replied, campaigns } = check;
  const planned = check.planned[0];
  const live = campaigns.filter((x) => x.state === 'active' || x.state === 'paused');
  const items: { tone: Tone; node: ReactNode; key: string }[] = [];
  if (check.restriction)
    items.push({
      key: 'r',
      tone: 'block',
      node: (
        <>
          <strong>Can’t send to this address.</strong> {check.restriction.text}
        </>
      ),
    });
  if (lead)
    items.push({
      key: 'l',
      tone: lead.archived ? 'warn' : 'info',
      node: lead.archived ? 'Exists in Leads, archived.' : 'Already exists in Leads.',
    });
  const first = live[0] ?? campaigns[0];
  if (first)
    items.push({
      key: 'c',
      tone: first.state === 'active' || first.state === 'paused' ? 'warn' : 'info',
      node: (
        <>
          {CAMPAIGN_TEXT[first.state]}: <strong>{first.name}</strong>
          {first.sent > 0 ? ` · ${plural(first.sent, 'email')} sent` : ''}.
          {campaigns.length > 1 ? (
            <>
              {' '}
              <button
                type="button"
                className="rp__more"
                aria-expanded={open === 'campaigns'}
                aria-controls={open === 'campaigns' ? ids.campaigns : undefined}
                onClick={() => {
                  setOpen((v) => (v === 'campaigns' ? null : 'campaigns'));
                }}
              >
                {open === 'campaigns' ? 'Hide' : `+${String(campaigns.length - 1)} more`}
              </button>
            </>
          ) : null}
        </>
      ),
    });
  if (last?.at)
    items.push({
      key: 'last',
      tone: 'warn',
      node: (
        <>
          Last contacted <strong>{relativeText(last.at)}</strong> ({zonedText(last.at, browserZone())}) through{' '}
          {last.sender}
          {last.campaignName ? ` · campaign “${last.campaignName}”` : ` · ${last.label.toLowerCase()}`}
          {check.contactCount > 1 ? ` · ${plural(check.contactCount, 'email')} handed to a provider in total` : ''}.
          {replied ? null : ' No reply recorded.'}
        </>
      ),
    });
  if (replied)
    items.push({
      key: 'rep',
      tone: 'warn',
      node: (
        <>
          <strong>Replied {relativeText(replied.at)}</strong> ({zonedText(replied.at, browserZone())}).
        </>
      ),
    });
  if (planned)
    items.push({
      key: 'p',
      tone: 'warn',
      node: (
        <>
          Another email is{' '}
          {planned.status === 'waiting'
            ? 'planned as a follow-up'
            : planned.status === 'held'
              ? 'on hold'
              : 'scheduled'}
          {planned.at ? (
            <>
              {' '}
              {planned.atEstimated ? 'no earlier than' : 'for'} <strong>{zonedText(planned.at, browserZone())}</strong>
            </>
          ) : null}{' '}
          ({planned.campaignName ? `campaign “${planned.campaignName}”` : planned.label.toLowerCase()})
          {check.planned.length > 1 ? `, and ${plural(check.planned.length - 1, 'more')}` : ''}.
        </>
      ),
    });
  if (check.otherContact)
    items.push({
      key: 'other',
      tone: 'warn',
      node: 'Contacted, replied or has email planned in a mailbox you cannot read. Check with your team before writing.',
    });
  if (lead?.priorStateText && !check.restriction)
    items.push({
      key: 'i',
      tone: ['contacted', 'replied', 'interested', 'not_interested'].includes(lead.priorState) ? 'warn' : 'info',
      node: `${lead.priorStateText}${lead.priorLastContactOn ? `, last contact ${lead.priorLastContactOn}` : ''}.`,
    });
  if (items.length === 0) return null;

  const tone: Tone = check.restriction ? 'block' : items.some((x) => x.tone === 'warn') ? 'warn' : 'info';
  const conversation = replied?.conversationId ?? last?.conversationId ?? null;
  const newTab = { target: '_blank', rel: 'noreferrer' } as const;
  const base = `/w/${workspaceId}`;
  const scheduledHref = planned
    ? planned.kind === 'manual'
      ? `${base}/compose?tab=scheduled`
      : planned.campaignId && check.can.campaigns
        ? `${base}/campaigns/${planned.campaignId}/sending`
        : null
    : null;
  const history = [...check.planned, ...check.recent];
  return (
    <section className="rp" data-tone={tone} aria-label="About this recipient">
      {lead ? (
        <p className="rp__head">
          <span>
            Recipient found — <strong>{lead.name ?? check.email}</strong>
          </span>
          {lead.title || lead.company ? (
            <span className="rp__sub">{[lead.title, lead.company].filter(Boolean).join(' · ')}</span>
          ) : null}
        </p>
      ) : null}
      <ul className="rp__list">
        {items.map((x) => (
          <Item key={x.key} tone={x.tone}>
            {x.node}
          </Item>
        ))}
      </ul>
      {open === 'campaigns' ? (
        <ul id={ids.campaigns} className="rp__detail" aria-label="Campaigns">
          {campaigns.map((x) => (
            <li key={x.id}>
              <span className="badge" data-tone={x.state === 'active' || x.state === 'paused' ? 'warn' : 'muted'}>
                {x.stateText}
              </span>
              {check.can.campaigns ? (
                <Link to={`${base}/campaigns/${x.id}`} {...newTab}>
                  {x.name}
                </Link>
              ) : (
                <span>{x.name}</span>
              )}
              {x.sent > 0 ? <span className="faint">{plural(x.sent, 'email')} sent</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {open === 'history' ? (
        <ul id={ids.history} className="rp__detail" aria-label="Contact history">
          {history.map((x, i) => (
            <li key={`${x.at ?? ''}-${String(i)}`}>
              <span className="num faint">
                {x.atEstimated ? 'Not before ' : ''}
                {x.at ? zonedText(x.at, browserZone()) : 'Not timed yet'}
              </span>
              <span>{contactLine(x)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="rp__actions">
        {lead && check.can.leads ? (
          <Link className="rp__action" to={`${base}/leads?lead=${lead.id}`} {...newTab}>
            View lead
          </Link>
        ) : null}
        {first && check.can.campaigns ? (
          <Link className="rp__action" to={`${base}/campaigns/${first.id}`} {...newTab}>
            View campaign
          </Link>
        ) : null}
        {conversation ? (
          <Link className="rp__action" to={`${base}/inbox?c=${conversation}`} {...newTab}>
            View conversation
          </Link>
        ) : null}
        {history.length > 0 ? (
          <button
            type="button"
            className="rp__action"
            aria-expanded={open === 'history'}
            aria-controls={open === 'history' ? ids.history : undefined}
            onClick={() => {
              setOpen((v) => (v === 'history' ? null : 'history'));
            }}
          >
            {open === 'history' ? 'Hide contact history' : 'View contact history'}
          </button>
        ) : null}
        {scheduledHref ? (
          <Link className="rp__action" to={scheduledHref} {...newTab}>
            View scheduled email
          </Link>
        ) : null}
      </div>
    </section>
  );
}
// ---------------------------------------------------------------------------
// Dialog shell on the native <dialog>: focus starts on the safe button, Escape closes
// ---------------------------------------------------------------------------

function Modal({
  open,
  title,
  wide,
  busy,
  onClose,
  children,
  actions,
  initialFocus,
}: {
  open: boolean;
  title: string;
  wide?: boolean;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
  actions: ReactNode;
  initialFocus: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      initialFocus.current?.focus();
    }
    if (!open && d.open) d.close();
  }, [open, initialFocus]);
  return (
    <dialog
      ref={ref}
      className={wide ? 'dialog dialog--wide compose-dialog' : 'dialog compose-dialog'}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
    >
      <h2 id={titleId} className="dialog__title">
        {title}
      </h2>
      <div className="dialog__body">{children}</div>
      <div className="dialog__actions">{actions}</div>
    </dialog>
  );
}

// ---------------------------------------------------------------------------
// Schedule: date, time and zone, with a plain confirmation of the chosen moment
// ---------------------------------------------------------------------------

function tomorrowAt(zone: string, hour: number): ComposeScheduleInput {
  const w = wallTime(zone, Date.now() + 86_400_000);
  return { date: w.date, time: `${String(hour).padStart(2, '0')}:00`, timeZone: zone };
}

export function ScheduleDialog({
  open,
  title,
  initial,
  defaultZone,
  confirmLabel,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  initial: ComposeScheduleInput | null;
  defaultZone: string;
  confirmLabel: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: (s: ComposeScheduleInput) => void;
  onClose: () => void;
}) {
  const back = useRef<HTMLButtonElement>(null);
  const ids = { date: useId(), time: useId(), zone: useId(), sum: useId() };
  const [s, setS] = useState<ComposeScheduleInput>(() => initial ?? tomorrowAt(defaultZone, 9));
  const result = checkSchedule(s);
  const zones = ZONES.includes(s.timeZone) ? ZONES : [s.timeZone, ...ZONES];
  const local = browserZone();
  return (
    <Modal
      open={open}
      title={title}
      busy={busy}
      onClose={onClose}
      initialFocus={back}
      actions={
        <>
          <button ref={back} type="button" className="btn btn--secondary" disabled={busy} onClick={onClose}>
            Back to edit
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || !result.ok}
            onClick={() => {
              if (result.ok) onConfirm(s);
            }}
          >
            {busy ? 'Working.' : confirmLabel}
          </button>
        </>
      }
    >
      <div className="schedule-grid">
        <div className="field">
          <label htmlFor={ids.date}>Date</label>
          <input
            id={ids.date}
            type="date"
            className="input"
            value={s.date}
            aria-describedby={ids.sum}
            onChange={(e) => {
              setS({ ...s, date: e.target.value });
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.time}>Time</label>
          <input
            id={ids.time}
            type="time"
            className="input"
            value={s.time}
            aria-describedby={ids.sum}
            onChange={(e) => {
              setS({ ...s, time: e.target.value });
            }}
          />
        </div>
        <div className="field schedule-grid__zone">
          <label htmlFor={ids.zone}>Time zone</label>
          <select
            id={ids.zone}
            className="select"
            value={s.timeZone}
            onChange={(e) => {
              setS({ ...s, timeZone: e.target.value });
            }}
          >
            {zones.map((z) => (
              <option key={z} value={z}>
                {z}
                {z === defaultZone ? ' (workspace)' : z === local ? ' (this device)' : ''}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="chips" role="group" aria-label="Quick choices">
        <button
          type="button"
          className="chip"
          onClick={() => {
            setS(tomorrowAt(s.timeZone, 9));
          }}
        >
          Tomorrow 09:00
        </button>
        <button
          type="button"
          className="chip"
          onClick={() => {
            setS(tomorrowAt(s.timeZone, 14));
          }}
        >
          Tomorrow 14:00
        </button>
      </div>
      <p id={ids.sum} className={result.ok ? 'schedule-sum' : 'field-error-box'} role="status">
        {result.ok ? (
          <>
            <ClockIcon aria-hidden /> Sends <strong>{zonedText(new Date(result.at).toISOString(), s.timeZone)}</strong>{' '}
            ({s.timeZone}), {relativeText(new Date(result.at).toISOString())}.
            {s.timeZone !== local
              ? ` That is ${zonedText(new Date(result.at).toISOString(), local)} on this device.`
              : ''}
            {result.adjusted ? ' The clocks skip that time, so it moves to the next valid minute.' : ''}
          </>
        ) : (
          result.text
        )}
      </p>
      <p className="faint">
        The worker sends it at that time or later, never earlier: limits and spacing can move it later. It works with
        this browser closed.
      </p>
      {error ? (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// The final preview: exactly what the worker will submit, then an explicit confirmation
// ---------------------------------------------------------------------------

const URL_RE = /\bhttps?:\/\/[^\s<>"')]+/gi;

function linksOf(p: ComposePreview): string[] {
  if (p.links.length > 0) return p.links;
  return [...new Set(p.text.match(URL_RE) ?? [])];
}

/** Why the sender may write to this person, recorded with the confirmation. */
export interface ContactBasisInput {
  basis: PermissionBasis;
  reference: string;
  reinstateWithdrawn?: boolean;
}

const CONTACT_BASIS_NEEDED: Partial<Record<ContactBasisState, string>> = {
  missing: 'They have not written to you and no permission is recorded. Say why you may write to them.',
  expired: 'The recorded permission is past its review date. Review it and record why you may write to them.',
  withdrawn: 'Permission to contact this person was withdrawn earlier. Only write if something has changed.',
};

export function PreviewDialog({
  open,
  workspaceId,
  composeId,
  content,
  schedule,
  confirmLabel,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  workspaceId: string;
  composeId: string | null;
  content: Content;
  schedule: ComposeScheduleInput | null;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  onConfirm: (preview: ComposePreview, permission?: ContactBasisInput) => void;
  onClose: () => void;
}) {
  const [basis, setBasis] = useState<PermissionBasis | ''>('');
  const [reference, setReference] = useState('');
  const [agreedAgain, setAgreedAgain] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const preview = useMutation({
    mutationFn: () => previewCompose(workspaceId, { composeId, content, schedule }),
  });
  const { mutate, reset } = preview;
  // A fresh preview every time it opens, for the exact content and time passed in.
  useEffect(() => {
    if (open) mutate();
    else reset();
  }, [open, mutate, reset]);
  const p = preview.data;
  const needed = p?.contactBasis?.required ? p.contactBasis.state : null;
  const basisReady =
    needed === null || (basis !== '' && reference.trim().length >= 3 && (needed !== 'withdrawn' || agreedAgain));
  const ready = p?.ok === true && p.fingerprint !== null && !preview.isPending && basisReady;
  const links = useMemo(() => (p ? linksOf(p) : []), [p]);
  const main = p ? p.text.slice(0, Math.max(0, p.text.length - p.footer.length)).replace(/\s+$/, '') : '';
  return (
    <Modal
      open={open}
      title={schedule ? 'Review and schedule' : 'Review and send'}
      wide
      busy={busy}
      onClose={onClose}
      initialFocus={back}
      actions={
        <>
          <button ref={back} type="button" className="btn btn--secondary" disabled={busy} onClick={onClose}>
            Back to edit
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!ready || busy}
            onClick={() => {
              if (!p || !ready) return;
              if (needed === null || basis === '') onConfirm(p);
              else
                onConfirm(p, {
                  basis,
                  reference: reference.trim(),
                  ...(needed === 'withdrawn' ? { reinstateWithdrawn: true } : {}),
                });
            }}
          >
            {busy ? 'Working.' : confirmLabel}
          </button>
        </>
      }
    >
      {preview.isPending || !p ? (
        preview.isError ? (
          <p className="notice notice--error" role="alert">
            {errorText(preview.error)}
          </p>
        ) : (
          <p className="faint" role="status">
            Preparing the exact message…
          </p>
        )
      ) : (
        <>
          {p.blockers.length > 0 ? (
            <div className="notice notice--error" role="alert">
              <p>
                <strong>This email can’t be {schedule ? 'scheduled' : 'sent'} yet:</strong>
              </p>
              <ul className="preview-list">
                {p.blockers.map((b, i) => (
                  <li key={`${b.text}-${String(i)}`}>{b.text}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <dl className="preview-head">
            <div>
              <dt>From</dt>
              <dd>
                {p.from ? (
                  <>
                    {p.from.name ? <strong>{p.from.name}</strong> : null} <span>&lt;{p.from.address}&gt;</span>
                    {p.from.simulated ? (
                      <span className="badge" data-tone="info">
                        Simulated
                      </span>
                    ) : null}
                  </>
                ) : (
                  <span className="faint">No mailbox chosen</span>
                )}
              </dd>
            </div>
            <div>
              <dt>To</dt>
              <dd>{p.to ?? <span className="faint">No valid recipient</span>}</dd>
            </div>
            <div>
              <dt>Subject</dt>
              <dd>{p.subject || <span className="faint">No subject</span>}</dd>
            </div>
            <div>
              <dt>When</dt>
              <dd>
                {p.scheduledFor && p.timeZone ? (
                  <>
                    <strong>{zonedText(p.scheduledFor, p.timeZone)}</strong> ({p.timeZone}),{' '}
                    {relativeText(p.scheduledFor)}
                  </>
                ) : (
                  'As soon as the worker’s checks allow'
                )}
              </dd>
            </div>
          </dl>
          <div className="preview-body" aria-label="Message as it will be sent" role="document" tabIndex={0}>
            <p className="preview-body__text">{main}</p>
            <p className="preview-body__footer">{p.footer}</p>
          </div>
          {links.length > 0 ? (
            <div className="preview-links">
              <p className="faint">
                Links, exactly as sent{p.html ? ' (website links carry the mailbox’s code)' : ''}:
              </p>
              <ul className="preview-list">
                {links.map((l) => (
                  <li key={l}>
                    <code>{l}</code>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {p.warnings.length > 0 ? (
            <ul className="preview-warnings" aria-label="Things to know">
              {p.warnings.map((w) => (
                <li key={w.code} data-tone={w.tone}>
                  {w.tone === 'warn' ? <WarnIcon aria-hidden /> : <InfoIcon aria-hidden />} <span>{w.text}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {needed !== null && p.ok ? (
            <ContactBasisFields
              state={needed}
              basis={basis}
              onBasis={setBasis}
              reference={reference}
              onReference={setReference}
              agreedAgain={agreedAgain}
              onAgreedAgain={setAgreedAgain}
            />
          ) : null}
          {p.capacity ? (
            <p className="preview-cap">
              <ShieldIcon aria-hidden />
              <span>
                Capacity now: <strong className="num">{n(p.capacity.effective)}</strong> (mailbox{' '}
                {n(p.capacity.mailbox.remaining)}/{n(p.capacity.mailbox.limit)}, domain {n(p.capacity.domain.remaining)}
                /{n(p.capacity.domain.limit)}, workspace {n(p.capacity.workspace.remaining)}/
                {n(p.capacity.workspace.limit)}). The worker checks every limit again just before it sends.
              </span>
            </p>
          ) : null}
        </>
      )}
      {error ? (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

function ContactBasisFields({
  state,
  basis,
  onBasis,
  reference,
  onReference,
  agreedAgain,
  onAgreedAgain,
}: {
  state: ContactBasisState;
  basis: PermissionBasis | '';
  onBasis: (b: PermissionBasis | '') => void;
  reference: string;
  onReference: (v: string) => void;
  agreedAgain: boolean;
  onAgreedAgain: (v: boolean) => void;
}) {
  const basisId = useId();
  const refId = useId();
  return (
    <fieldset className="preview-basis">
      <legend>Why you may write to them</legend>
      <p className="preview-basis__why">{CONTACT_BASIS_NEEDED[state]}</p>
      <div className="field">
        <label htmlFor={basisId}>Basis</label>
        <select
          id={basisId}
          className="select"
          value={basis}
          required
          onChange={(e) => {
            onBasis(e.target.value as PermissionBasis | '');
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
          required
          onChange={(e) => {
            onReference(e.target.value);
          }}
        />
      </div>
      {state === 'withdrawn' ? (
        <label className="check">
          <input
            type="checkbox"
            checked={agreedAgain}
            onChange={(e) => {
              onAgreedAgain(e.target.checked);
            }}
          />{' '}
          They have agreed again since then, and the evidence shows it
        </label>
      ) : null}
    </fieldset>
  );
}

// ---------------------------------------------------------------------------
// After confirming: an honest status, never "sent" before the provider accepted it
// ---------------------------------------------------------------------------

export function ResultPanel({
  result,
  status,
  statusText,
  reason,
  onAnother,
  scheduledHref,
}: {
  result: ComposeResult;
  status: string;
  statusText: string;
  reason: string | null;
  onAnother: () => void;
  scheduledHref: string;
}) {
  const tone =
    status === 'sent' || status === 'accepted'
      ? 'ok'
      : status === 'failed' || status === 'unknown'
        ? 'error'
        : status === 'held'
          ? 'warn'
          : 'info';
  const explain: Record<string, string> = {
    scheduled: result.scheduledFor
      ? 'Saved on the server. The worker sends it at the chosen time, even with this browser closed.'
      : 'Handed to the worker. It is not sent yet: the worker checks every rule and limit first.',
    submitting: 'The worker is handing it to the provider now.',
    accepted: 'The provider accepted it. It is confirmed once it appears in the mailbox’s Sent folder.',
    sent: 'Confirmed in the mailbox’s Sent folder.',
    held: 'On hold. Nothing was sent. See the reason, then edit or cancel it in Scheduled.',
    unknown: 'The provider did not answer clearly. It is never sent again automatically; check the Sent folder.',
    failed: 'The provider refused it. Nothing was sent.',
    cancelled: 'Cancelled. Nothing was sent.',
  };
  return (
    <section className={`compose-result compose-result--${tone}`} aria-live="polite">
      <h2 className="compose-result__title">
        {tone === 'ok' ? (
          <CheckIcon aria-hidden />
        ) : tone === 'error' ? (
          <AlertIcon aria-hidden />
        ) : (
          <ClockIcon aria-hidden />
        )}
        {statusText}
      </h2>
      <p>
        To <strong>{result.email.recipient}</strong> from {result.email.sender}
        {result.scheduledFor && result.email.timeZone
          ? `, ${zonedText(result.scheduledFor, result.email.timeZone)} (${result.email.timeZone})`
          : ''}
        .
      </p>
      <p className="faint">{explain[status] ?? ''}</p>
      {reason ? <p className="notice notice--warn">{reason}</p> : null}
      {result.repeated ? <p className="faint">This was already confirmed; nothing new was created.</p> : null}
      <div className="actions">
        <button type="button" className="btn btn--primary btn--small" onClick={onAnother}>
          Write another email
        </button>
        <Link className="btn btn--secondary btn--small" to={scheduledHref}>
          View in Scheduled
        </Link>
      </div>
    </section>
  );
}

/** The message as the person will confirm it (signature included once), for the editor's own hint. */
export function signatureState(c: Content): 'none' | 'added' | 'already' {
  const sig = c.signature.trim();
  if (!sig) return 'none';
  return composeBody(c.body, '') === composeBody(c.body, c.signature) ? 'already' : 'added';
}
