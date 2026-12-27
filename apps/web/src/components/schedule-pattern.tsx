import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import type { CampaignDetail, ScheduleLoad } from '@coldoutbox/contracts';
import {
  PACING_LIMITS,
  SENDING_PATTERNS,
  SENDING_PATTERN_TEXT,
  customInterval,
  formatGap,
  gradualDailyLimit,
  legacySpacingMinutes,
  localToUtc,
  minutesOf,
  pacingFigures,
  planLaunchTimes,
  sharedByDate,
  todayIn,
  windowCapacity,
  type CampaignSettings,
  type LaunchPlan,
  type PlannedSlot,
  type SendingPattern,
} from '@coldoutbox/core';
import { getScheduleLoad } from '../api.ts';
import { RowsIcon, SlidersIcon, SparklesIcon } from './icons.ts';
import { formatDay, n, plural } from './leads.tsx';
import { OptionCards } from './writing-method.tsx';

/**
 * Sending pattern, live figures, capacity notes and the schedule preview (Schedule and limits). Every
 * number comes from the scheduling functions the launch and the worker use (`planLaunchTimes`,
 * `pacingFigures`, the forecast), run here in the browser on the saved audience and other campaigns'
 * planned work, so typing never waits for the server. Nothing here schedules or sends anything.
 */

type Change = (fn: (s: CampaignSettings) => CampaignSettings) => void;
type Sender = CampaignDetail['mailboxes'][number];

const PATTERN_ICONS: Record<SendingPattern, ReactNode> = {
  randomized: <SparklesIcon size={16} />,
  fixed: <RowsIcon size={16} />,
  custom: <SlidersIcon size={16} />,
};

const STEP_LABEL: Record<PlannedSlot['kind'], string> = {
  initial: 'Initial email',
  follow_up_1: 'Follow-up 1',
  follow_up_2: 'Follow-up 2',
};

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => {
      setV(value);
    }, ms);
    return () => {
      clearTimeout(t);
    };
  }, [value, ms]);
  return v;
}

/** The current minute, so "today" figures never go stale while the page stays open. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => {
      setNow(Date.now());
    }, 60_000);
    return () => {
      clearInterval(t);
    };
  }, []);
  return now;
}

export interface SchedulePlanState {
  load: ScheduleLoad | null;
  loading: boolean;
  /** The saved senders differ from the ones on screen: save to refresh the preview. */
  stale: boolean;
  plan: LaunchPlan | null;
  now: number;
  /** People waiting for their initial email. */
  people: number;
}

/** The preview plan for the settings on screen: the same planner the launch uses, debounced while typing. */
export function useSchedulePlan(detail: CampaignDetail, settings: CampaignSettings): SchedulePlanState {
  const ids = settings.senders.mailboxIds;
  const query = useQuery({
    queryKey: [
      'schedule-load',
      detail.workspaceId,
      detail.id,
      detail.revision,
      ids.join(','),
      settings.schedule.timeZone,
    ],
    queryFn: () => getScheduleLoad(detail.workspaceId, detail.id, settings.schedule.timeZone),
    staleTime: 60_000,
  });
  const debounced = useDebounced(settings, 250);
  const now = useMinute();
  const load = query.data ?? null;
  const stale =
    load !== null &&
    (load.mailboxes.map((m) => m.id).join(',') !== ids.join(',') || load.timeZone !== settings.schedule.timeZone);
  const plan = useMemo(() => {
    if (!load || stale || load.mailboxes.length === 0) return null;
    return planLaunchTimes({
      settings: debounced,
      mailboxes: load.mailboxes,
      recipients: load.recipients.mailbox.map((m, i) => {
        const c = load.recipients.company[i];
        return { mailbox: m, company: c === null || c === undefined ? null : `c${String(c)}` };
      }),
      now,
      seed: detail.id,
      shared: sharedByDate(load.shared),
      own: load.own.mailboxes.length > 0 || load.own.workspace.length > 0 ? sharedByDate(load.own) : undefined,
      workspaceDaily: load.workspaceDaily,
      globalLimits: load.globalLimits,
      launchedAt: load.launchedAt ? Date.parse(load.launchedAt) : null,
      slotDays: 14,
    });
  }, [load, stale, debounced, now, detail.id]);
  return { load, loading: query.isLoading, stale, plan, now, people: load?.recipients.mailbox.length ?? 0 };
}

const windowSpan = (s: CampaignSettings) =>
  Math.max(0, minutesOf(s.schedule.windowEnd) - minutesOf(s.schedule.windowStart)) * 60_000;

function timeIn(tz: string, at: number, seconds = false): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
    timeZone: tz,
  }).format(new Date(at));
}

// ---------------------------------------------------------------------------
// Pattern picker
// ---------------------------------------------------------------------------

/** Minutes typed by a person: a whole number inside the allowed range, or an explanation. */
function checkMinutes(raw: string, label: string): { value: number | null; error: string | null } {
  const text = raw.trim();
  if (!text) return { value: null, error: `Enter the ${label} in minutes.` };
  if (!/^\d+$/.test(text)) return { value: null, error: `Use a whole number of minutes for the ${label}.` };
  const v = Number(text);
  if (v < PACING_LIMITS.floorMinutes)
    return { value: null, error: `The ${label} cannot be below ${String(PACING_LIMITS.floorMinutes)} minutes.` };
  if (v > PACING_LIMITS.maxMinutes)
    return {
      value: null,
      error: `The ${label} can be at most ${String(PACING_LIMITS.maxMinutes)} minutes (12 hours).`,
    };
  return { value: v, error: null };
}

function CustomInterval({
  settings,
  change,
  canEdit,
}: {
  settings: CampaignSettings;
  change: Change;
  canEdit: boolean;
}) {
  const id = useId();
  const stored = customInterval(settings.pacing ?? { pattern: 'custom' });
  const [minText, setMinText] = useState(String(stored.min));
  const [maxText, setMaxText] = useState(String(stored.max));
  const min = checkMinutes(minText, 'minimum interval');
  const max = checkMinutes(maxText, 'maximum interval');
  const inverted = min.value !== null && max.value !== null && max.value < min.value;
  const commit = (next: { min?: string; max?: string }) => {
    const a = checkMinutes(next.min ?? minText, 'minimum interval').value;
    const b = checkMinutes(next.max ?? maxText, 'maximum interval').value;
    change((s) => ({
      ...s,
      pacing: {
        pattern: 'custom',
        minMinutes: a ?? s.pacing?.minMinutes ?? stored.min,
        maxMinutes: b ?? s.pacing?.maxMinutes ?? stored.max,
      },
    }));
  };
  const field = (which: 'min' | 'max', label: string, text: string, set: (v: string) => void, error: string | null) => (
    <div className="field sched-interval__field">
      <label htmlFor={`${id}-${which}`}>{label}</label>
      <div className="sched-interval__input">
        <input
          id={`${id}-${which}`}
          className="input"
          inputMode="numeric"
          value={text}
          disabled={!canEdit}
          aria-invalid={error || (which === 'max' && inverted) ? true : undefined}
          aria-describedby={error || (which === 'max' && inverted) ? `${id}-${which}-e` : undefined}
          onChange={(e) => {
            set(e.target.value);
            commit({ [which]: e.target.value });
          }}
        />
        <span className="faint">minutes</span>
      </div>
      {error ? (
        <p id={`${id}-${which}-e`} className="field__error" role="alert">
          {error}
        </p>
      ) : which === 'max' && inverted ? (
        <p id={`${id}-${which}-e`} className="field__error" role="alert">
          The maximum interval cannot be shorter than the minimum. Make it {String(min.value)} minutes or more.
        </p>
      ) : null}
    </div>
  );
  return (
    <div className="sched-interval" data-testid="custom-interval">
      {field('min', 'Minimum interval', minText, setMinText, min.error)}
      {field('max', 'Maximum interval', maxText, setMaxText, max.error)}
      <p className="faint sched-interval__note">
        A planning preference: replies, holds and safety checks can make some gaps longer. It never goes below{' '}
        {String(PACING_LIMITS.floorMinutes)} minutes. Equal values give an exact interval.
      </p>
    </div>
  );
}

/** The live figures for the chosen pattern, from the same plan the scheduler uses. */
function PatternFacts({
  settings,
  state,
  senders,
}: {
  settings: CampaignSettings;
  state: SchedulePlanState;
  senders: Sender[];
}) {
  const tz = settings.schedule.timeZone;
  const plan = state.plan;
  // The busiest mailbox on the first planned day, initial emails and expected follow-ups together.
  const firstDate = plan?.slots[0]?.date ?? null;
  // The sending period of that day (only what is left of it when it is today), as the preview uses.
  const span = firstDate
    ? localToUtc(firstDate, minutesOf(settings.schedule.windowEnd), tz).at -
      (firstDate === todayIn(tz, state.now)
        ? Math.max(state.now, localToUtc(firstDate, minutesOf(settings.schedule.windowStart), tz).at)
        : localToUtc(firstDate, minutesOf(settings.schedule.windowStart), tz).at)
    : windowSpan(settings);
  const daySlots = firstDate ? (plan?.slots.filter((s) => s.date === firstDate) ?? []) : [];
  const perBox = new Map<number, PlannedSlot[]>();
  for (const s of daySlots) perBox.set(s.mailbox, [...(perBox.get(s.mailbox) ?? []), s]);
  const busiest = [...perBox.values()].sort((a, b) => b.length - a.length)[0] ?? [];
  const configured = Math.min(settings.limits.mailboxDaily, settings.limits.domainDaily, settings.limits.campaignDaily);
  const planned = busiest.length > 0 ? busiest.length : Math.min(configured, windowCapacity(settings, span));
  const figures = pacingFigures(settings, span, planned, firstDate ?? 'day');
  const last = busiest[busiest.length - 1];
  const p = settings.pacing;
  const plannedLabel =
    busiest.length > 0 ? `Planned emails${senders.length > 1 ? ', busiest mailbox' : ''}` : 'Daily maximum';
  const plannedHint = busiest.length > 0 && firstDate ? ` on ${formatDay(firstDate)}` : ' (no one is waiting yet)';
  const rows: [string, string][] = [];
  if (!p) {
    rows.push(['Sending pattern', 'Original fixed pace']);
    rows.push(['Pace per mailbox', `About one email every ${plural(legacySpacingMinutes(settings), 'minute')}`]);
  } else if (p.pattern === 'randomized') {
    rows.push(['Sending pattern', 'Randomized']);
    rows.push(['Estimated average gap', figures.averageGapMs ? formatGap(figures.averageGapMs) : 'One email, no gap']);
  } else if (p.pattern === 'fixed') {
    rows.push(['Sending pattern', 'Fixed']);
    rows.push(['Interval', figures.averageGapMs ? formatGap(figures.averageGapMs) : 'One email, no gap']);
  } else {
    const r = customInterval(p);
    rows.push(['Sending pattern', 'Custom']);
    rows.push([
      'Interval range',
      r.min === r.max ? `Exactly ${plural(r.min, 'minute')}` : `${String(r.min)}–${String(r.max)} minutes`,
    ]);
    rows.push(['Fits in the sending hours', `${plural(figures.capacity, 'email')} a day per mailbox`]);
  }
  rows.push([plannedLabel, `${n(planned)}${plannedHint}`]);
  if (last && p?.pattern !== 'fixed') rows.push(['Estimated last send', `${timeIn(tz, last.at)} (${tz})`]);
  const sentence =
    p?.pattern === 'fixed' && figures.averageGapMs
      ? `Approximately one email every ${formatGap(figures.averageGapMs)}.`
      : null;
  return (
    <div className="stack stack--tight">
      <dl className="sched-facts" data-testid="pattern-facts">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {sentence ? <p className="sched-pattern__sentence">{sentence}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Capacity notes
// ---------------------------------------------------------------------------

/** Warnings that follow the current values: each disappears as soon as its cause is gone. */
function CapacityNotes({
  settings,
  state,
  senders,
}: {
  settings: CampaignSettings;
  state: SchedulePlanState;
  senders: Sender[];
}) {
  const notes: { key: string; tone: 'warn' | 'info'; text: ReactNode }[] = [];
  const span = windowSpan(settings);
  const p = settings.pacing;
  const tz = settings.schedule.timeZone;
  const daily = Math.min(settings.limits.mailboxDaily, settings.limits.domainDaily, settings.limits.campaignDaily);
  if (p?.pattern === 'custom' && span > 0) {
    const { min, max } = customInterval(p);
    const cap = windowCapacity(settings, span);
    if (max >= min && cap < daily)
      notes.push({
        key: 'custom-cap',
        tone: 'warn',
        text: (
          <>
            You selected {plural(daily, 'email')} a day with a minimum interval of {plural(min, 'minute')}. Only{' '}
            <strong>{n(cap)}</strong> can fit within your current sending window. Extend your sending hours, reduce your
            daily limit or adjust the interval.
          </>
        ),
      });
    const f = pacingFigures(settings, span, Math.min(daily, cap));
    if (max >= min && f.shortOfWindow && f.planned > 0)
      notes.push({
        key: 'custom-short',
        tone: 'info',
        text: (
          <>
            {plural(f.planned, 'email')} at most {plural(max, 'minute')} apart cover about{' '}
            {formatGap(f.planned * max * 60_000)} of your {formatGap(span)} window, so the rest of it stays quiet. Raise
            the maximum interval or the daily volume to cover the whole window.
          </>
        ),
      });
  }
  const plan = state.plan;
  if (plan && state.people > 0) {
    const f = plan.forecast;
    const first = f.days[0];
    const today = todayIn(tz, state.now);
    if (first && first.date === today) {
      const total = first.initial + first.followUp1 + first.followUp2;
      const perDomain = new Map<string, number>();
      for (const s of senders) perDomain.set(s.domain, (perDomain.get(s.domain) ?? 0) + 1);
      const fromLimits = [...perDomain.values()].reduce(
        (a, count) => a + Math.min(count * settings.limits.mailboxDaily, settings.limits.domainDaily),
        0,
      );
      const want = Math.min(
        state.people,
        fromLimits,
        settings.limits.campaignDaily,
        gradualDailyLimit(
          settings,
          state.load?.launchedAt ? Date.parse(state.load.launchedAt) : state.now,
          null,
          state.now,
        ),
      );
      if (total < want)
        notes.push({
          key: 'today',
          tone: 'info',
          text: (
            <>
              Your current settings allow approximately <strong>{n(total)}</strong> of {n(want)} emails to be sent
              today. The remaining {n(want - total)} will move to the next eligible sending day.
            </>
          ),
        });
    }
    if (f.unfinished.messages > 0 && f.limiting.some((l) => l.factor === 'end_date') && settings.schedule.endDate)
      notes.push({
        key: 'end',
        tone: 'warn',
        text: (
          <>
            The campaign ends on {formatDay(settings.schedule.endDate)} before everything fits: about{' '}
            <strong>{n(f.unfinished.messages)}</strong> {f.unfinished.messages === 1 ? 'message' : 'messages'} (
            {plural(f.unfinished.contacts, 'person', 'people')}) may remain unsent. Move the end date, widen the hours
            or raise a limit. ColdOutbox never raises a limit to meet a date.
          </>
        ),
      });
  }
  const sharedWith = (state.load?.shared.mailboxes ?? []).filter((m) => m.campaigns.length > 0);
  if (!state.stale && sharedWith.length > 0) {
    const email = (id: string) => senders.find((s) => s.id === id)?.email ?? 'A mailbox';
    notes.push({
      key: 'shared',
      tone: 'info',
      text:
        sharedWith.length === 1 && senders.length === 1 ? (
          <>
            This mailbox is also being used by {plural(sharedWith[0]?.campaigns.length ?? 0, 'other campaign')}. Their
            activity may affect your available sending capacity. Each campaign keeps its own interval; between campaigns
            the mailbox always leaves at least 2 minutes.
          </>
        ) : (
          <>
            {sharedWith.length === 1
              ? 'One of your mailboxes is'
              : `${String(sharedWith.length)} of your mailboxes are`}{' '}
            also used by other active campaigns:{' '}
            {sharedWith.map((m) => `${email(m.id)} (${String(m.campaigns.length)})`).join(', ')}. Their activity may
            affect your available sending capacity. Each campaign keeps its own interval; between campaigns a mailbox
            always leaves at least 2 minutes.
          </>
        ),
    });
  }
  if (notes.length === 0) return null;
  return (
    <div className="stack stack--tight" data-testid="capacity-notes">
      {notes.map((x) => (
        <div
          key={x.key}
          className={x.tone === 'warn' ? 'notice notice--warn sched-note' : 'notice sched-note'}
          role="status"
          data-note={x.key}
        >
          <p>{x.text}</p>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

const PAGE = 50;

function Timeline({
  rows,
  open,
  close,
  tz,
}: {
  rows: { label: string; slots: PlannedSlot[] }[];
  open: number;
  close: number;
  tz: string;
}) {
  const span = Math.max(1, close - open);
  const marks = [0, 0.25, 0.5, 0.75, 1].map((f) => open + f * span);
  return (
    <div className="sched-timeline" aria-hidden="true">
      {rows.map((r) => (
        <div key={r.label} className="sched-timeline__row">
          {rows.length > 1 ? <span className="sched-timeline__label">{r.label}</span> : null}
          <div className="sched-timeline__track">
            {r.slots.map((s) => (
              <span
                key={`${String(s.mailbox)}-${String(s.at)}`}
                className="sched-timeline__tick"
                data-kind={s.kind === 'initial' ? 'initial' : 'follow'}
                style={{ left: `${String(Math.min(100, Math.max(0, ((s.at - open) / span) * 100)))}%` }}
              />
            ))}
          </div>
        </div>
      ))}
      <div className="sched-timeline__axis">
        {rows.length > 1 ? <span className="sched-timeline__label" /> : null}
        <div className="sched-timeline__marks">
          {marks.map((m) => (
            <span key={m}>{timeIn(tz, m)}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

function SchedulePreview({
  settings,
  state,
  advanced,
}: {
  settings: CampaignSettings;
  state: SchedulePlanState;
  advanced: boolean;
}) {
  const id = useId();
  const tz = settings.schedule.timeZone;
  const plan = state.plan;
  const dates = useMemo(() => [...new Set((plan?.slots ?? []).map((s) => s.date))], [plan]);
  const [chosenDate, setDate] = useState<string>('');
  const [view, setView] = useState<string>('combined');
  const [shown, setShown] = useState(PAGE);
  const date = dates.includes(chosenDate) ? chosenDate : (dates[0] ?? '');
  const mailboxes = state.load?.mailboxes ?? [];
  const daySlots = (plan?.slots ?? []).filter((s) => s.date === date);
  const visible =
    view === 'combined' || view === 'domains'
      ? daySlots
      : daySlots.filter((s) => mailboxes[s.mailbox]?.id === view.replace(/^m:/, ''));
  const sorted = [...visible].sort((a, b) => a.at - b.at);
  const initial = sorted.filter((s) => s.kind === 'initial').length;
  const follow = sorted.length - initial;
  const firstAt = sorted[0]?.at;
  const lastAt = sorted[sorted.length - 1]?.at;
  const dayIndex = plan ? plan.forecast.days.findIndex((d) => d.date === date) : -1;
  const laterDays = plan && dayIndex >= 0 ? plan.forecast.days.slice(dayIndex + 1) : [];
  const laterInitial = laterDays.reduce((a, d) => a + d.initial, 0);
  const laterFollow = laterDays.reduce((a, d) => a + d.followUp1 + d.followUp2, 0);
  const unsent = plan?.forecast.unfinished.messages ?? 0;
  // The window on that date in the schedule's time zone (clock changes included).
  const open = date ? localToUtc(date, minutesOf(settings.schedule.windowStart), tz).at : 0;
  const close = date ? localToUtc(date, minutesOf(settings.schedule.windowEnd), tz).at : 0;
  // One mailbox: the pattern's own figure for the period (as under Sending pattern). Several together:
  // the average gap between consecutive planned emails of all of them.
  const oneMailbox = !advanced || view.startsWith('m:');
  const from = date === todayIn(tz, state.now) ? Math.max(open, state.now) : open;
  const avg =
    sorted.length < 2 || firstAt === undefined || lastAt === undefined
      ? null
      : oneMailbox
        ? pacingFigures(settings, close - from, sorted.length).averageGapMs
        : (lastAt - firstAt) / (sorted.length - 1);
  const rows: { label: string; slots: PlannedSlot[] }[] =
    view === 'combined'
      ? [{ label: 'All mailboxes', slots: visible }]
      : view === 'domains'
        ? [...new Set(mailboxes.map((m) => m.domain))].map((d) => ({
            label: d,
            slots: daySlots.filter((s) => mailboxes[s.mailbox]?.domain === d),
          }))
        : [{ label: mailboxes.find((m) => `m:${m.id}` === view)?.email ?? '', slots: visible }];
  const domainCounts = [...new Set(mailboxes.map((m) => m.domain))].map((d) => ({
    domain: d,
    count: daySlots.filter((s) => mailboxes[s.mailbox]?.domain === d).length,
  }));
  return (
    <details className="sched-more sched-preview" data-testid="schedule-preview">
      <summary>Preview sending schedule</summary>
      {state.loading ? <p className="faint">Loading the audience…</p> : null}
      {state.stale ? <p className="faint">Save the sender choice to update the preview.</p> : null}
      {!state.loading && !state.stale && (!plan || dates.length === 0) ? (
        <p className="faint">
          {state.people === 0
            ? 'No one is waiting to be sent to yet. Add eligible people to the audience to see their schedule.'
            : 'Nothing fits in the dates and hours chosen. Check the start date, sending days and hours.'}
        </p>
      ) : null}
      {plan && dates.length > 0 ? (
        <div className="stack stack--tight">
          <p className="faint sched-preview__estimate">
            Estimates only: replies, approval changes, provider availability and safety checks can change what actually
            happens. Follow-ups are projected; each is only scheduled after the previous email is confirmed sent.
          </p>
          <div className="filters-row sched-preview__controls">
            <div className="field">
              <label htmlFor={`${id}-date`}>Date</label>
              <select
                id={`${id}-date`}
                className="select"
                value={date}
                onChange={(e) => {
                  setDate(e.target.value);
                  setShown(PAGE);
                }}
              >
                {dates.map((d) => (
                  <option key={d} value={d}>
                    {formatDay(d)}
                  </option>
                ))}
              </select>
            </div>
            {advanced ? (
              <div className="field">
                <label htmlFor={`${id}-view`}>View</label>
                <select
                  id={`${id}-view`}
                  className="select"
                  value={view}
                  onChange={(e) => {
                    setView(e.target.value);
                    setShown(PAGE);
                  }}
                >
                  <option value="combined">Combined schedule</option>
                  <option value="domains">By domain</option>
                  {mailboxes.map((m) => (
                    <option key={m.id} value={`m:${m.id}`}>
                      {m.email}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>
          <dl className="sched-facts" data-testid="preview-summary">
            <div>
              <dt>Date and time zone</dt>
              <dd>
                {formatDay(date)} · {tz}
              </dd>
            </div>
            <div>
              <dt>Sending window</dt>
              <dd>
                {settings.schedule.windowStart}–{settings.schedule.windowEnd}
              </dd>
            </div>
            <div>
              <dt>Initial emails</dt>
              <dd>{n(initial)}</dd>
            </div>
            <div>
              <dt>Follow-ups (projected)</dt>
              <dd>{n(follow)}</dd>
            </div>
            <div>
              <dt>Total planned</dt>
              <dd>{n(sorted.length)}</dd>
            </div>
            <div>
              <dt>Estimated first and last send</dt>
              <dd>
                {firstAt !== undefined && lastAt !== undefined ? `${timeIn(tz, firstAt)} – ${timeIn(tz, lastAt)}` : '-'}
              </dd>
            </div>
            <div>
              <dt>Average interval</dt>
              <dd>{avg ? formatGap(avg) : '-'}</dd>
            </div>
            <div>
              <dt>On later days</dt>
              <dd>
                {n(laterInitial)} initial and {n(laterFollow)} projected follow-ups on later days
                {unsent > 0 ? ` · ${n(unsent)} may not fit before the end date` : ''}
              </dd>
            </div>
          </dl>
          {view === 'domains' ? (
            <p className="faint">{domainCounts.map((d) => `${d.domain}: ${plural(d.count, 'email')}`).join(' · ')}</p>
          ) : null}
          <Timeline rows={rows} open={open} close={close} tz={tz} />
          <p className="sched-timeline__legend faint">
            <span className="sched-timeline__key" data-kind="initial" /> Initial email{' '}
            <span className="sched-timeline__key" data-kind="follow" /> Projected follow-up
          </p>
          <details className="sched-more">
            <summary>Estimated sending times ({n(sorted.length)})</summary>
            <div className="table-scroll">
              <table className="grid sched-times">
                <caption className="visually-hidden">Estimated sending times on {formatDay(date)}</caption>
                <thead>
                  <tr>
                    <th scope="col">Time</th>
                    <th scope="col">Message type</th>
                    {advanced ? <th scope="col">Mailbox</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {sorted.slice(0, shown).map((s) => (
                    <tr key={`${String(s.mailbox)}-${String(s.at)}`}>
                      <td className="sched-times__at">{timeIn(tz, s.at, settings.pacing?.pattern === 'fixed')}</td>
                      <td>
                        {STEP_LABEL[s.kind]}
                        {s.projected ? <span className="faint"> (projected)</span> : null}
                      </td>
                      {advanced ? <td>{mailboxes[s.mailbox]?.email ?? ''}</td> : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {sorted.length > shown ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                onClick={() => {
                  setShown((v) => v + PAGE);
                }}
              >
                Show {n(Math.min(PAGE, sorted.length - shown))} more
              </button>
            ) : null}
          </details>
        </div>
      ) : null}
    </details>
  );
}

// ---------------------------------------------------------------------------
// The section
// ---------------------------------------------------------------------------

/**
 * "Sending pattern": three choices as cards, the custom interval fields only when Custom is chosen,
 * the live figures, the capacity notes and the collapsed preview. Used by both the Simple and the
 * Advanced form; each passes its own senders.
 */
export function SendingPattern({
  detail,
  settings,
  change,
  canEdit,
  senders,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  change: Change;
  canEdit: boolean;
  senders: Sender[];
}) {
  const state = useSchedulePlan(detail, settings);
  const pattern = settings.pacing?.pattern;
  return (
    <div className="stack sched-pattern" data-pattern={pattern ?? 'legacy'}>
      {!settings.pacing ? (
        <p className="faint">
          This campaign was created before sending patterns. It keeps its original fixed pace until you choose one.
        </p>
      ) : null}
      <OptionCards<SendingPattern | ''>
        legend="How emails are spread through the sending hours"
        name={`pattern-${detail.id}`}
        value={pattern ?? ''}
        disabled={!canEdit}
        onChange={(v) => {
          if (!v) return;
          change((s) => ({ ...s, pacing: { ...(s.pacing ?? {}), pattern: v } }));
        }}
        options={SENDING_PATTERNS.map((p) => ({
          value: p,
          title: SENDING_PATTERN_TEXT[p].label,
          description: SENDING_PATTERN_TEXT[p].help,
          icon: PATTERN_ICONS[p],
          badge: SENDING_PATTERN_TEXT[p].badge,
        }))}
      />
      {pattern === 'custom' ? <CustomInterval settings={settings} change={change} canEdit={canEdit} /> : null}
      <PatternFacts settings={settings} state={state} senders={senders} />
      <CapacityNotes settings={settings} state={state} senders={senders} />
      <SchedulePreview settings={settings} state={state} advanced={senders.length > 1} />
    </div>
  );
}
