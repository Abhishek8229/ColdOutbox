import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { CampaignDetail } from '@coldoutbox/contracts';
import {
  GRADUAL_LIMITS,
  LIMIT_CEILINGS,
  LIMIT_TEXT,
  WEEKDAYS,
  WEEKDAY_LABELS,
  addDays,
  formatOffset,
  localToUtc,
  minutesOf,
  nextEligibleTime,
  offsetMinutes,
  todayIn,
  type CampaignSettings,
} from '@coldoutbox/core';
import {
  CalendarIcon,
  ClockIcon,
  GaugeIcon,
  GlobeIcon,
  InfoIcon,
  LayersIcon,
  ShieldIcon,
  TimerIcon,
  TrendUpIcon,
} from './icons.ts';
import { getGlobalLimits } from '../api.ts';
import { SendingPattern } from './schedule-pattern.tsx';
import { SenderDistribution } from './sender-distribution.tsx';
import { limitsKey } from './send-limits.tsx';
import { formatDay, n, plural } from './leads.tsx';

/**
 * Schedule and limits (final revamp): one form for a campaign that sends from a single mailbox and
 * another for several mailboxes and domains. Both edit the same campaign settings, so switching
 * between them keeps every value and every unsaved change; the server applies the same limits and
 * checks either way. The pieces below are shared; each form arranges and words them for its case.
 */

type Change = (fn: (s: CampaignSettings) => CampaignSettings) => void;
type Sender = CampaignDetail['mailboxes'][number];
type LimitKey = 'mailboxDaily' | 'domainDaily' | 'campaignDaily' | 'companyDaily';

export interface ScheduleFormProps {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: Change;
  canEdit: boolean;
  senders: Sender[];
}

function timeZones(current: string): string[] {
  let zones: string[];
  try {
    zones = Intl.supportedValuesOf('timeZone');
  } catch {
    zones = [];
  }
  return [...new Set(['UTC', current, ...zones])];
}

const clampLimit = (k: LimitKey, v: string) => Math.max(1, Math.min(LIMIT_CEILINGS[k], Math.trunc(Number(v) || 1)));

function useSchedule(settings: CampaignSettings, change: Change) {
  const sch = settings.schedule;
  const [now] = useState(() => Date.now());
  const set = (patch: Partial<CampaignSettings['schedule']>) => {
    change((s) => ({ ...s, schedule: { ...s.schedule, ...patch } }));
  };
  const setLimit = (k: LimitKey, v: number) => {
    change((s) => ({ ...s, limits: { ...s.limits, [k]: v } }));
  };
  return { sch, now, set, setLimit, today: todayIn(sch.timeZone, now) };
}

function Section({
  icon,
  title,
  aside,
  children,
}: {
  icon: ReactNode;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="sched-section" aria-labelledby={id}>
      <header className="sched-section__head">
        <span className="sched-section__icon" aria-hidden="true">
          {icon}
        </span>
        <h3 id={id} className="sched-section__title">
          {title}
        </h3>
        {aside ? <span className="sched-section__aside">{aside}</span> : null}
      </header>
      {children}
    </section>
  );
}

function DateFields({ settings, change, canEdit, timeZone }: ScheduleFormProps & { timeZone: boolean }) {
  const { sch, today, set } = useSchedule(settings, change);
  const id = useId();
  const zones = useMemo(() => timeZones(sch.timeZone), [sch.timeZone]);
  return (
    <div className="sched-grid">
      <div className="field">
        <label htmlFor={`${id}-start`}>
          Start date <span className="field__required">(Required)</span>
        </label>
        <input
          id={`${id}-start`}
          className="input"
          type="date"
          value={sch.startDate ?? ''}
          min={today}
          disabled={!canEdit}
          onChange={(e) => {
            set({ startDate: e.target.value || null });
          }}
        />
      </div>
      <div className="field">
        <label htmlFor={`${id}-end`}>End date (optional)</label>
        <input
          id={`${id}-end`}
          className="input"
          type="date"
          value={sch.endDate ?? ''}
          min={sch.startDate ?? today}
          disabled={!canEdit}
          onChange={(e) => {
            set({ endDate: e.target.value || null });
          }}
        />
      </div>
      {timeZone ? (
        <div className="field">
          <label htmlFor={`${id}-tz`}>Time zone</label>
          <select
            id={`${id}-tz`}
            className="select"
            value={sch.timeZone}
            disabled={!canEdit}
            onChange={(e) => {
              set({ timeZone: e.target.value });
            }}
          >
            {zones.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
          <p className="field__hint">Today there is {formatDay(today)}.</p>
        </div>
      ) : null}
    </div>
  );
}

function HoursAndDays({ settings, change, canEdit, label }: ScheduleFormProps & { label: string }) {
  const { sch, set } = useSchedule(settings, change);
  const id = useId();
  return (
    <div className="sched-hours">
      <div className="field">
        <span className="field__label" id={`${id}-hours`}>
          {label}
        </span>
        <div className="sched-window" role="group" aria-labelledby={`${id}-hours`}>
          <input
            className="input"
            type="time"
            aria-label="Window opens"
            value={sch.windowStart}
            disabled={!canEdit}
            onChange={(e) => {
              if (e.target.value) set({ windowStart: e.target.value.slice(0, 5) });
            }}
          />
          <span aria-hidden="true">to</span>
          <input
            className="input"
            type="time"
            aria-label="Window closes"
            value={sch.windowEnd}
            disabled={!canEdit}
            onChange={(e) => {
              if (e.target.value) set({ windowEnd: e.target.value.slice(0, 5) });
            }}
          />
          <span className="faint">{sch.timeZone}</span>
        </div>
      </div>
      <fieldset className="field sched-days">
        <legend className="field__label">Sending days</legend>
        <div className="segmented">
          {WEEKDAYS.map((day) => (
            <label key={day}>
              <input
                type="checkbox"
                checked={sch.days.includes(day)}
                disabled={!canEdit}
                onChange={(e) => {
                  const on = e.target.checked;
                  set({ days: on ? [...sch.days, day].sort((a, b) => a - b) : sch.days.filter((d) => d !== day) });
                }}
              />{' '}
              {WEEKDAY_LABELS[day]}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}

function QuietPeriods({ settings, change, canEdit }: ScheduleFormProps) {
  const { sch, set } = useSchedule(settings, change);
  const id = useId();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [label, setLabel] = useState('');
  return (
    <div className="stack stack--tight">
      {sch.excluded.length === 0 ? <p className="faint">None. Add holidays or other days without sending.</p> : null}
      {sch.excluded.length > 0 ? (
        <ul className="plain-list">
          {sch.excluded.map((e, i) => (
            <li key={`${e.from}-${String(i)}`} className="pick-row">
              <span>
                {formatDay(e.from)}
                {e.to !== e.from ? ` to ${formatDay(e.to)}` : ''}{' '}
                {e.label ? <span className="faint">· {e.label}</span> : null}
              </span>
              {canEdit ? (
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  onClick={() => {
                    set({ excluded: sch.excluded.filter((_, k) => k !== i) });
                  }}
                >
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {canEdit ? (
        <div className="filters-row">
          <div className="field">
            <label htmlFor={`${id}-xf`}>From</label>
            <input
              id={`${id}-xf`}
              className="input"
              type="date"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-xt`}>To (optional)</label>
            <input
              id={`${id}-xt`}
              className="input"
              type="date"
              value={to}
              min={from}
              onChange={(e) => {
                setTo(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-xl`}>Label (optional)</label>
            <input
              id={`${id}-xl`}
              className="input"
              value={label}
              maxLength={60}
              onChange={(e) => {
                setLabel(e.target.value);
              }}
            />
          </div>
          <button
            type="button"
            className="btn btn--secondary"
            disabled={!from || sch.excluded.length >= 50}
            onClick={() => {
              set({ excluded: [...sch.excluded, { from, to: to && to >= from ? to : from, label: label.trim() }] });
              setFrom('');
              setTo('');
              setLabel('');
            }}
          >
            Add period
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** When the next message may go out and clock changes in the year ahead. The pace is under Sending pattern. */
function ScheduleFacts({ settings }: { settings: CampaignSettings }) {
  const sch = settings.schedule;
  const [now] = useState(() => Date.now());
  const next = nextEligibleTime(settings, now);
  const changes = useMemo(() => {
    const out: { date: string; from: string; to: string }[] = [];
    const day = todayIn(sch.timeZone, now);
    const start = sch.startDate && sch.startDate > day ? sch.startDate : day;
    let prev: number | null = null;
    const minutes = minutesOf(sch.windowStart);
    for (let i = 0; i < 366; i += 1) {
      const date = addDays(start, i);
      const at = localToUtc(date, minutes, sch.timeZone).at;
      const off = offsetMinutes(sch.timeZone, at);
      if (prev !== null && off !== prev) out.push({ date, from: formatOffset(prev), to: formatOffset(off) });
      prev = off;
    }
    return out;
  }, [sch.startDate, sch.timeZone, sch.windowStart, now]);
  return (
    <dl className="sched-facts">
      <div>
        <dt>Next possible send</dt>
        <dd>
          {next
            ? new Intl.DateTimeFormat(undefined, {
                dateStyle: 'medium',
                timeStyle: 'short',
                timeZone: sch.timeZone,
              }).format(new Date(next))
            : sch.startDate
              ? 'None: no sending day falls inside the dates chosen.'
              : 'Choose a start date first.'}
        </dd>
      </div>
      <div>
        <dt>Clock changes</dt>
        <dd>
          {changes.length === 0
            ? 'None in the next year.'
            : changes.map((c) => `${formatDay(c.date)}: ${c.from} → ${c.to}`).join('; ')}
        </dd>
      </div>
    </dl>
  );
}

function LimitInput({
  k,
  label,
  hint,
  settings,
  change,
  canEdit,
  large = false,
}: ScheduleFormProps & { k: LimitKey; label: string; hint: string; large?: boolean }) {
  const { setLimit } = useSchedule(settings, change);
  const id = useId();
  return (
    <div className={large ? 'field sched-limit sched-limit--large' : 'field sched-limit'}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        type="number"
        min={1}
        max={LIMIT_CEILINGS[k]}
        value={settings.limits[k]}
        disabled={!canEdit}
        onChange={(e) => {
          setLimit(k, clampLimit(k, e.target.value));
        }}
      />
      <p className="field__hint">
        {hint} At most {n(LIMIT_CEILINGS[k])}.
      </p>
    </div>
  );
}

function Gradual({ settings, change, canEdit }: ScheduleFormProps) {
  const id = useId();
  return (
    <div className="stack stack--tight">
      <label className="check">
        <input
          type="checkbox"
          checked={Boolean(settings.gradual)}
          disabled={!canEdit}
          onChange={(e) => {
            const on = e.target.checked;
            change((s) => {
              const next = { ...s };
              if (on) next.gradual = { startDaily: 5, stepDaily: 2 };
              else delete next.gradual;
              return next;
            });
          }}
        />{' '}
        Increase the daily allowance gradually
      </label>
      <p className="faint">
        Starts small and adds a few messages each day, never above the limits. It stops growing at the first warning
        until a person resumes. No rate guarantees safe delivery.
      </p>
      {settings.gradual ? (
        <div className="sched-grid">
          {(
            [
              ['startDaily', 'Messages on the first day', GRADUAL_LIMITS.startMax],
              ['stepDaily', 'Added each day after that', GRADUAL_LIMITS.stepMax],
            ] as const
          ).map(([k, label, max]) => (
            <div key={k} className="field">
              <label htmlFor={`${id}-${k}`}>{label}</label>
              <input
                id={`${id}-${k}`}
                className="input"
                type="number"
                min={1}
                max={max}
                value={settings.gradual?.[k] ?? 1}
                disabled={!canEdit}
                onChange={(e) => {
                  const v = Math.max(1, Math.min(max, Math.trunc(Number(e.target.value) || 1)));
                  change((s) => (s.gradual ? { ...s, gradual: { ...s.gradual, [k]: v } } : s));
                }}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Which form is showing and why, with the one-mailbox recommendation. It follows the sender choice. */
export function ScheduleModeBanner({ mode, onSenders }: { mode: 'simple' | 'advanced'; onSenders: () => void }) {
  const senders = (
    <button type="button" className="link-button" onClick={onSenders}>
      Senders
    </button>
  );
  return (
    <div className="sched-mode" data-mode={mode} role="status">
      <span className="sched-mode__pill">
        <span className="sched-mode__dot" aria-hidden="true" />
        {mode === 'simple' ? 'Simple mode' : 'Advanced mode'}
      </span>
      <div className="sched-mode__text">
        <p>
          {mode === 'simple' ? (
            <>
              You’re using Simple mode because one mailbox is selected. Select multiple mailboxes in {senders} to unlock
              Advanced mode.
            </>
          ) : (
            <>
              You’re using Advanced mode because multiple mailboxes are selected. Select a single mailbox in {senders}{' '}
              to switch to Simple mode.
            </>
          )}
        </p>
        <p className="sched-mode__tip">
          <InfoIcon size={13} aria-hidden="true" /> We recommend using one mailbox per campaign for simpler scheduling,
          easier management and less confusion.
        </p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One mailbox
// ---------------------------------------------------------------------------

/** A short, focused form for one mailbox: its days and hours, and how many emails it sends a day. */
export function SingleMailboxSchedule(props: ScheduleFormProps) {
  const { settings, change, canEdit, senders } = props;
  const mailbox = senders[0];
  const l = settings.limits;
  // With one mailbox the domain and campaign limits only matter when they are lower than the mailbox's.
  const cap = Math.min(l.domainDaily, l.campaignDaily);
  const capped = cap < l.mailboxDaily;
  return (
    <div className="sched-form" data-form="single">
      <Section
        icon={<CalendarIcon size={16} />}
        title={`When ${mailbox?.email ?? 'this mailbox'} sends`}
        aside={settings.schedule.timeZone}
      >
        <DateFields {...props} timeZone />
        <HoursAndDays {...props} label="Sending hours" />
        <details className="sched-more">
          <summary>
            Quiet days
            {settings.schedule.excluded.length > 0 ? ` (${String(settings.schedule.excluded.length)})` : ''}
          </summary>
          <QuietPeriods {...props} />
        </details>
        <ScheduleFacts settings={settings} />
      </Section>

      <Section icon={<TimerIcon size={16} />} title="Sending pattern">
        <SendingPattern {...props} />
      </Section>

      <Section icon={<GaugeIcon size={16} />} title="How much it sends">
        <div className="sched-single-limits">
          <LimitInput
            {...props}
            k="mailboxDaily"
            label="Emails per day from this mailbox"
            hint="The most this mailbox sends for this campaign in a rolling day."
            large
          />
          <LimitInput
            {...props}
            k="companyDaily"
            label="Per company per day"
            hint="People at the same company, across all campaigns."
          />
        </div>
        {capped ? (
          <div className="notice notice--warn sched-cap" role="status">
            <p>
              This mailbox can send only <strong>{n(cap)}</strong> a day, because the campaign’s{' '}
              {l.domainDaily <= l.campaignDaily ? 'per-domain' : 'campaign'} limit is lower.
            </p>
            {canEdit ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                onClick={() => {
                  change((s) => ({
                    ...s,
                    limits: {
                      ...s.limits,
                      domainDaily: Math.max(s.limits.domainDaily, s.limits.mailboxDaily),
                      campaignDaily: Math.max(s.limits.campaignDaily, s.limits.mailboxDaily),
                    },
                  }));
                }}
              >
                Use {n(l.mailboxDaily)} a day
              </button>
            ) : null}
          </div>
        ) : null}
        <details className="sched-more">
          <summary>Domain and campaign limits</summary>
          <div className="sched-grid">
            <LimitInput
              {...props}
              k="domainDaily"
              label={LIMIT_TEXT.domainDaily.label}
              hint="All mailboxes on its domain."
            />
            <LimitInput
              {...props}
              k="campaignDaily"
              label={LIMIT_TEXT.campaignDaily.label}
              hint="The whole campaign."
            />
          </div>
          <p className="faint">They apply again if you add more mailboxes.</p>
        </details>
        <GlobalLimitNotice {...props} />
      </Section>

      <Section icon={<TrendUpIcon size={16} />} title="Warm up gradually" aside="Optional">
        <Gradual {...props} />
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Global limits (shared by every campaign)
// ---------------------------------------------------------------------------

/** The workspace's global limits, from the same cache as the Global Limits page; null until read or when not visible. */
function useGlobalLimits(workspaceId: string) {
  const q = useQuery({
    queryKey: limitsKey(workspaceId),
    queryFn: () => getGlobalLimits(workspaceId),
    staleTime: 60_000,
    retry: false,
  });
  return q.data ?? null;
}

interface GlobalCaps {
  mailbox: (email: string) => number | null;
  domain: (domain: string) => number | null;
  workspace: number | null;
}

function capsOf(view: ReturnType<typeof useGlobalLimits>): GlobalCaps {
  const boxes = new Map((view?.mailboxes ?? []).map((m) => [m.email.toLowerCase(), m.allowance.limit]));
  const domains = new Map((view?.domains ?? []).map((d) => [d.domain.toLowerCase(), d.allowance.limit]));
  return {
    mailbox: (e) => boxes.get(e.toLowerCase()) ?? null,
    domain: (d) => domains.get(d.toLowerCase()) ?? null,
    workspace: view?.workspace.limit ?? null,
  };
}

/**
 * Recipients per mailbox beside each mailbox's daily limit, in both Simple and Advanced modes. A mailbox's
 * limit is the lower of this campaign's per-mailbox limit and its global limit; the total also applies the
 * domain, campaign and workspace limits, like the capacity figures. Display only: nothing here changes a
 * limit, the schedule or who sends to whom.
 */
export function ScheduleDistribution({ detail, settings, senders }: ScheduleFormProps) {
  const caps = capsOf(useGlobalLimits(detail.workspaceId));
  const l = settings.limits;
  const mailboxDay = Math.min(l.mailboxDaily, LIMIT_CEILINGS.mailboxDaily);
  const dayOf = (email: string | null) =>
    email === null ? 0 : Math.min(mailboxDay, caps.mailbox(email) ?? Number.POSITIVE_INFINITY);
  const domains = senders.reduce(
    (g, m) => g.set(m.domain, (g.get(m.domain) ?? 0) + dayOf(m.email)),
    new Map<string, number>(),
  );
  const fromDomains = [...domains].reduce(
    (sum, [domain, boxes]) =>
      sum + Math.min(boxes, l.domainDaily, LIMIT_CEILINGS.domainDaily, caps.domain(domain) ?? Number.POSITIVE_INFINITY),
    0,
  );
  const total = Math.min(
    fromDomains,
    l.campaignDaily,
    LIMIT_CEILINGS.campaignDaily,
    caps.workspace ?? Number.POSITIVE_INFINITY,
  );
  return (
    <SenderDistribution
      workspaceId={detail.workspaceId}
      campaignId={detail.id}
      mailboxIds={settings.senders.mailboxIds}
      dailyLimit={(m) => dayOf(m.email)}
      dailyTotal={total}
      attribution={settings.attribution?.enabled === true}
    />
  );
}

/**
 * Where a global limit is stricter than this campaign's own: said once, compactly, with a link. The
 * campaign's saved settings never change; the lower value simply applies when it sends.
 */
function GlobalLimitNotice({ detail, settings, senders }: ScheduleFormProps) {
  const view = useGlobalLimits(detail.workspaceId);
  if (!view) return null;
  const caps = capsOf(view);
  const l = settings.limits;
  const lines: string[] = [];
  const boxes = senders.filter((m) => (caps.mailbox(m.email) ?? Infinity) < l.mailboxDaily);
  if (boxes.length === 1 && boxes[0])
    lines.push(
      `Your campaign allows ${n(l.mailboxDaily)} emails per mailbox, but ${boxes[0].email} has a global limit of ${n(caps.mailbox(boxes[0].email) ?? 0)}.`,
    );
  else if (boxes.length > 1)
    lines.push(
      `Your campaign allows ${n(l.mailboxDaily)} emails per mailbox, but ${plural(boxes.length, 'mailbox', 'mailboxes')} have a lower global limit (lowest ${n(Math.min(...boxes.map((m) => caps.mailbox(m.email) ?? 0)))}).`,
    );
  const domains = [...new Set(senders.map((m) => m.domain))].filter(
    (d) => (caps.domain(d) ?? Infinity) < l.domainDaily,
  );
  if (domains.length > 0)
    lines.push(
      `Your campaign allows ${n(l.domainDaily)} per domain, but ${domains.length === 1 ? (domains[0] ?? '') : plural(domains.length, 'domain')} ${domains.length === 1 ? 'has' : 'have'} a global limit of ${n(Math.min(...domains.map((d) => caps.domain(d) ?? 0)))}.`,
    );
  if (caps.workspace !== null && caps.workspace < l.campaignDaily)
    lines.push(`The whole workspace may send ${n(caps.workspace)} in any 24 hours, across all campaigns.`);
  if (lines.length === 0) return null;
  return (
    <div className="notice sched-global" role="status">
      <ShieldIcon aria-hidden />
      <div>
        {lines.map((t) => (
          <p key={t}>{t}</p>
        ))}
        <p className="faint">
          The lower limit applies, shared with other campaigns. Your campaign settings stay as saved.{' '}
          <Link className="link" to={`/w/${detail.workspaceId}/sending/limits`}>
            View global limits
          </Link>
        </p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Several mailboxes
// ---------------------------------------------------------------------------

const BOUND_TEXT: Record<'mailbox' | 'domain' | 'campaign' | 'global', string> = {
  mailbox: 'Mailbox limit',
  domain: 'Domain limit',
  campaign: 'Campaign limit',
  global: 'Global limit',
};

/** A form for several mailboxes and domains: one shared schedule, limits by level and the daily capacity. */
export function MultiMailboxSchedule(props: ScheduleFormProps) {
  const { settings, senders } = props;
  const l = settings.limits;
  const caps = capsOf(useGlobalLimits(props.detail.workspaceId));
  const domains = [
    ...senders.reduce((g, m) => g.set(m.domain, (g.get(m.domain) ?? 0) + 1), new Map<string, number>()),
  ].sort(([a], [b]) => a.localeCompare(b));
  const rows = domains.map(([domain, count]) => {
    // Each mailbox gives the lower of the campaign's limit and its own global limit.
    const plain = count * l.mailboxDaily;
    const fromBoxes = senders
      .filter((m) => m.domain === domain)
      .reduce((a, m) => a + Math.min(l.mailboxDaily, caps.mailbox(m.email) ?? Infinity), 0);
    const domainCap = Math.min(l.domainDaily, caps.domain(domain) ?? Infinity);
    const day = Math.min(fromBoxes, domainCap);
    const bound: 'mailbox' | 'domain' | 'global' =
      day < Math.min(plain, l.domainDaily) ? 'global' : fromBoxes <= l.domainDaily ? 'mailbox' : 'domain';
    return { domain, count, fromBoxes, day, bound };
  });
  const sum = rows.reduce((a, r) => a + r.day, 0);
  const total = Math.min(sum, l.campaignDaily, caps.workspace ?? Infinity);
  const totalBound: 'mailbox' | 'domain' | 'campaign' | 'global' =
    total < Math.min(sum, l.campaignDaily)
      ? 'global'
      : l.campaignDaily < sum
        ? 'campaign'
        : rows.some((r) => r.bound === 'global')
          ? 'global'
          : rows.every((r) => r.bound === 'mailbox')
            ? 'mailbox'
            : 'domain';
  const scope =
    senders.length > 0
      ? `Applies to all ${plural(senders.length, 'mailbox', 'mailboxes')} on ${plural(domains.length, 'domain')}`
      : 'Applies to every sender you choose';
  return (
    <div className="sched-form" data-form="multi">
      <Section icon={<CalendarIcon size={16} />} title="Shared schedule" aside={scope}>
        <DateFields {...props} timeZone />
        <HoursAndDays {...props} label="Sending hours, for every mailbox" />
        <div className="stack stack--tight">
          <p className="field__label">Quiet days and excluded periods</p>
          <QuietPeriods {...props} />
        </div>
        <ScheduleFacts settings={settings} />
      </Section>

      <Section icon={<TimerIcon size={16} />} title="Sending pattern" aside="Each mailbox keeps its own times">
        <SendingPattern {...props} />
      </Section>

      <Section icon={<LayersIcon size={16} />} title="Limits by level" aside="Every message must fit all of them">
        <div className="sched-levels">
          <LimitInput {...props} k="mailboxDaily" label="Each mailbox, per day" hint="Applies to every mailbox." />
          <LimitInput {...props} k="domainDaily" label="Each domain, per day" hint="All its mailboxes together." />
          <LimitInput {...props} k="campaignDaily" label="Whole campaign, per day" hint="Every mailbox together." />
          <LimitInput {...props} k="companyDaily" label="Each company, per day" hint="Across all mailboxes." />
        </div>
        <GlobalLimitNotice {...props} />
      </Section>

      {rows.length > 0 ? (
        <Section icon={<GlobeIcon size={16} />} title="Daily capacity by domain" aside="From the limits above">
          <div className="table-scroll">
            <table className="grid sched-capacity">
              <caption className="visually-hidden">Most emails per day by sending domain</caption>
              <thead>
                <tr>
                  <th scope="col">Domain</th>
                  <th scope="col" className="num">
                    Mailboxes
                  </th>
                  <th scope="col" className="num">
                    Mailboxes × limit
                  </th>
                  <th scope="col" className="num">
                    Domain limit
                  </th>
                  <th scope="col" className="num">
                    Up to per day
                  </th>
                  <th scope="col">Set by</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.domain}>
                    <th scope="row">{r.domain}</th>
                    <td className="num">{n(r.count)}</td>
                    <td className="num">{n(r.fromBoxes)}</td>
                    <td className="num">{n(l.domainDaily)}</td>
                    <td className="num">
                      <strong>{n(r.day)}</strong>
                    </td>
                    <td>{BOUND_TEXT[r.bound]}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Campaign total</th>
                  <td className="num">{n(senders.length)}</td>
                  <td className="num">{n(sum)}</td>
                  <td className="num">Campaign {n(l.campaignDaily)}</td>
                  <td className="num">
                    <strong>{n(total)}</strong>
                  </td>
                  <td>{BOUND_TEXT[totalBound]}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="faint">
            Mailboxes are never swapped to get around a limit; a message waits for its own mailbox. Other campaigns
            using the same mailboxes add to their daily total.
          </p>
        </Section>
      ) : null}

      <Section icon={<ClockIcon size={16} />} title="Gradual sending" aside="Optional, for the whole campaign">
        <Gradual {...props} />
      </Section>
    </div>
  );
}
