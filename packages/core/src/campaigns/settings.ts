import { FOLLOW_UP_CHOICES, type FollowUpChoice, type SequenceStep, stepsFor } from '../leads/followups.ts';

/**
 * Campaign settings (S05): what a person edits in the campaign builder. Every
 * save stores an immutable revision of these settings. Nothing here schedules,
 * reserves or sends anything; dispatch arrives with the worker in S06.
 *
 * The follow-up choice (0, 1 or 2) belongs to the campaign revision, never to
 * a lead (PRD.md, "Follow-up options").
 */

export const APPROVAL_MODES = ['individual', 'batch', 'campaign'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export const APPROVAL_MODE_TEXT: Record<ApprovalMode, { label: string; explanation: string }> = {
  individual: {
    label: 'Individual approval',
    explanation:
      'Review and approve each exact message to each person, including every follow-up. The default for a new campaign.',
  },
  batch: {
    label: 'Batch approval',
    explanation:
      'Select specific drafts and approve exactly those versions together. Drafts you leave out, and people added later, stay unapproved.',
  },
  campaign: {
    label: 'Campaign approval',
    explanation:
      'Approve the frozen plan: audience, senders, messages, follow-ups, schedule and limits. Any change returns it for approval. Drafts edited by hand still need their own approval.',
  },
};

export const CAMPAIGN_STATUSES = ['draft', 'archived'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const WEEKDAY_LABELS: Record<number, string> = {
  1: 'Mon',
  2: 'Tue',
  3: 'Wed',
  4: 'Thu',
  5: 'Fri',
  6: 'Sat',
  7: 'Sun',
};

export interface StepTemplate {
  subject: string;
  body: string;
}

export interface FollowUpTemplate extends StepTemplate {
  /** Calendar days after the previous step was sent. */
  delayDays: number;
}

export interface ExcludedPeriod {
  from: string;
  to: string;
  label: string;
}

export interface CampaignSettings {
  /** What the campaign is for, in the person's own words. Shown to reviewers. */
  purpose: string;
  audience: { listIds: string[] };
  senders: { mailboxIds: string[] };
  sequence: {
    followUps: FollowUpChoice;
    initial: StepTemplate;
    followUp1: FollowUpTemplate;
    followUp2: FollowUpTemplate;
    signature: string;
  };
  schedule: {
    timeZone: string;
    startDate: string | null;
    endDate: string | null;
    /** ISO weekdays, 1 = Monday … 7 = Sunday. */
    days: number[];
    windowStart: string;
    windowEnd: string;
    excluded: ExcludedPeriod[];
  };
  limits: {
    mailboxDaily: number;
    domainDaily: number;
    campaignDaily: number;
    companyDaily: number;
  };
  /**
   * S06, optional gradual sending (2.08). Absent means off, the default. When
   * present, the campaign's daily allowance starts at `startDaily` and grows
   * by `stepDaily` each day after launch, never above any other limit, and it
   * stops growing (freezes) at the first warning.
   */
  gradual?: GradualSending;
}

export interface GradualSending {
  startDaily: number;
  stepDaily: number;
}

export const GRADUAL_LIMITS = { startMax: 200, stepMax: 50 } as const;

export type CampaignLimits = CampaignSettings['limits'];

/**
 * Upper bounds no setting can exceed (ARCHITECTURE.md: platform limits above
 * user settings). They are product safeguards, not provider allowances, and
 * ColdOutbox never raises a setting to meet a deadline.
 */
export const LIMIT_CEILINGS: CampaignLimits = {
  mailboxDaily: 200,
  domainDaily: 600,
  campaignDaily: 2000,
  companyDaily: 20,
};

/** The platform's combined daily ceiling across a workspace. From S06 an owner may set a lower workspace limit. */
export const WORKSPACE_DAILY_CEILING = 2000;

/** Each contact receives at most one message from a campaign per day, and steps are at least a day apart. */
export const CONTACT_DAILY_LIMIT = 1;

export const DEFAULT_LIMITS: CampaignLimits = {
  mailboxDaily: 30,
  domainDaily: 90,
  campaignDaily: 270,
  companyDaily: 3,
};

export const LIMIT_TEXT: Record<keyof CampaignLimits | 'workspace' | 'contact', { label: string; help: string }> = {
  mailboxDaily: {
    label: 'Per mailbox per day',
    help: 'Messages one sending mailbox may send for this campaign in one day.',
  },
  domainDaily: {
    label: 'Per sending domain per day',
    help: 'All mailboxes on one sending domain together, for this campaign.',
  },
  campaignDaily: { label: 'Campaign per day', help: 'Every message of this campaign together in one day.' },
  companyDaily: {
    label: 'Per company per day',
    help: 'People at the same company, across all mailboxes. Public mail services are never grouped.',
  },
  workspace: {
    label: 'Workspace per day',
    help: `A fixed ceiling of ${WORKSPACE_DAILY_CEILING.toLocaleString('en')} messages a day across the workspace.`,
  },
  contact: { label: 'Per person per day', help: 'One message to a person per day, at most.' },
};

export const MAX_AUDIENCE = 25_000;
export const MAX_SENDERS = 50;
export const MAX_SUBJECT = 200;
export const MAX_BODY = 10_000;
export const MAX_SIGNATURE = 1_000;
export const MAX_EXCLUDED = 50;

export const DEFAULT_TIME_ZONE = 'UTC';

export function defaultSettings(timeZone: string = DEFAULT_TIME_ZONE): CampaignSettings {
  return {
    purpose: '',
    audience: { listIds: [] },
    senders: { mailboxIds: [] },
    sequence: {
      followUps: 1,
      initial: { subject: '', body: '' },
      followUp1: { subject: '', body: '', delayDays: 3 },
      followUp2: { subject: '', body: '', delayDays: 5 },
      signature: '',
    },
    schedule: {
      timeZone: isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE,
      startDate: null,
      endDate: null,
      days: [1, 2, 3, 4, 5],
      windowStart: '09:00',
      windowEnd: '17:00',
      excluded: [],
    },
    limits: { ...DEFAULT_LIMITS },
  };
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const isDate = (v: unknown): v is string => {
  if (typeof v !== 'string' || !DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
export const isTime = (v: unknown): v is string => typeof v === 'string' && TIME.test(v);
export const minutesOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
  return Math.min(max, Math.max(min, n));
};

const text = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/\r\n?/g, '\n').slice(0, max) : '';
const line = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').slice(0, max) : '';

const uniqueIds = (v: unknown, max: number): string[] =>
  Array.isArray(v)
    ? [...new Set(v.filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)))].slice(0, max)
    : [];

/**
 * Bring stored or submitted settings into the current shape. Unknown keys are
 * dropped; numbers are clamped to the ceilings (never raised above what the
 * person chose); text keeps its line breaks. Incomplete settings are allowed:
 * a draft can be saved half-done and finished later.
 */
export function normalizeSettings(input: unknown): CampaignSettings {
  const base = defaultSettings();
  const s = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const seq = (s.sequence ?? {}) as Record<string, unknown>;
  const sch = (s.schedule ?? {}) as Record<string, unknown>;
  const lim = (s.limits ?? {}) as Record<string, unknown>;
  const step = (v: unknown): StepTemplate => {
    const o = (v ?? {}) as Record<string, unknown>;
    return { subject: line(o.subject, MAX_SUBJECT), body: text(o.body, MAX_BODY) };
  };
  const follow = (v: unknown, fallbackDelay: number): FollowUpTemplate => {
    const o = (v ?? {}) as Record<string, unknown>;
    return { ...step(o), delayDays: clampInt(o.delayDays, 1, 60, fallbackDelay) };
  };
  const followUps = FOLLOW_UP_CHOICES.includes(seq.followUps as FollowUpChoice)
    ? (seq.followUps as FollowUpChoice)
    : base.sequence.followUps;
  const tz = typeof sch.timeZone === 'string' && isValidTimeZone(sch.timeZone) ? sch.timeZone : base.schedule.timeZone;
  const days = Array.isArray(sch.days)
    ? [
        ...new Set(
          sch.days.filter((d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 7),
        ),
      ].sort((a, b) => a - b)
    : base.schedule.days;
  const excluded = Array.isArray(sch.excluded)
    ? sch.excluded
        .map((e) => (e ?? {}) as Record<string, unknown>)
        .filter((e) => isDate(e.from) && isDate(e.to ?? e.from))
        .map((e) => {
          const from = e.from as string;
          const to = isDate(e.to) ? e.to : from;
          return { from: from <= to ? from : to, to: from <= to ? to : from, label: line(e.label, 60) };
        })
        .slice(0, MAX_EXCLUDED)
    : [];
  const limit = (key: keyof CampaignLimits) =>
    clampInt(lim[key], 1, LIMIT_CEILINGS[key], Math.min(DEFAULT_LIMITS[key], LIMIT_CEILINGS[key]));
  // Gradual sending is kept only when switched on, so settings saved before it existed keep their fingerprint.
  const g = (s.gradual ?? null) as Record<string, unknown> | null;
  const gradual: GradualSending | null =
    g && typeof g === 'object' && g.enabled !== false
      ? {
          startDaily: clampInt(g.startDaily, 1, GRADUAL_LIMITS.startMax, 5),
          stepDaily: clampInt(g.stepDaily, 1, GRADUAL_LIMITS.stepMax, 2),
        }
      : null;
  return {
    purpose: line(s.purpose, 300),
    audience: { listIds: uniqueIds((s.audience as Record<string, unknown> | undefined)?.listIds, 50) },
    senders: { mailboxIds: uniqueIds((s.senders as Record<string, unknown> | undefined)?.mailboxIds, MAX_SENDERS) },
    sequence: {
      followUps,
      initial: step(seq.initial),
      followUp1: follow(seq.followUp1, base.sequence.followUp1.delayDays),
      followUp2: follow(seq.followUp2, base.sequence.followUp2.delayDays),
      signature: text(seq.signature, MAX_SIGNATURE),
    },
    schedule: {
      timeZone: tz,
      startDate: isDate(sch.startDate) ? sch.startDate : null,
      endDate: isDate(sch.endDate) ? sch.endDate : null,
      days,
      windowStart: isTime(sch.windowStart) ? sch.windowStart : base.schedule.windowStart,
      windowEnd: isTime(sch.windowEnd) ? sch.windowEnd : base.schedule.windowEnd,
      excluded,
    },
    limits: {
      mailboxDaily: limit('mailboxDaily'),
      domainDaily: limit('domainDaily'),
      campaignDaily: limit('campaignDaily'),
      companyDaily: limit('companyDaily'),
    },
    ...(gradual ? { gradual } : {}),
  };
}

/** The template of one step. */
export function stepTemplate(settings: CampaignSettings, step: SequenceStep): StepTemplate {
  return step === 'initial'
    ? settings.sequence.initial
    : step === 'follow_up_1'
      ? settings.sequence.followUp1
      : settings.sequence.followUp2;
}

export function stepDelay(settings: CampaignSettings, step: SequenceStep): number {
  return step === 'follow_up_1'
    ? settings.sequence.followUp1.delayDays
    : step === 'follow_up_2'
      ? settings.sequence.followUp2.delayDays
      : 0;
}

/** The steps this campaign plans, in order. Follow-up 2 only with Follow-up 1 before it. */
export const plannedSteps = (settings: CampaignSettings): SequenceStep[] => stepsFor(settings.sequence.followUps);

export const BUILDER_SECTIONS = ['details', 'audience', 'senders', 'messages', 'schedule', 'review'] as const;
export type BuilderSection = (typeof BUILDER_SECTIONS)[number];

export const BUILDER_SECTION_LABELS: Record<BuilderSection, string> = {
  details: 'Name and purpose',
  audience: 'Audience',
  senders: 'Senders',
  messages: 'Messages and follow-ups',
  schedule: 'Schedule and limits',
  review: 'Checks and approval',
};

export interface SettingsProblem {
  section: BuilderSection;
  field: string;
  message: string;
}

/**
 * What still has to be filled in before drafts can be approved. A campaign
 * with problems can still be saved and reopened later.
 */
export function settingsProblems(
  name: string,
  s: CampaignSettings,
  audienceCount: number,
  today: string | null = null,
): SettingsProblem[] {
  const out: SettingsProblem[] = [];
  if (!name.trim()) out.push({ section: 'details', field: 'name', message: 'Give the campaign a name.' });
  if (audienceCount === 0)
    out.push({ section: 'audience', field: 'audience', message: 'Add at least one person to the audience.' });
  if (s.senders.mailboxIds.length === 0)
    out.push({
      section: 'senders',
      field: 'senders',
      message: 'Choose at least one sending mailbox. ColdOutbox never picks one for you.',
    });
  for (const step of plannedSteps(s)) {
    const t = stepTemplate(s, step);
    const label = step === 'initial' ? 'initial email' : step === 'follow_up_1' ? 'Follow-up 1' : 'Follow-up 2';
    if (step === 'initial' && !t.subject.trim())
      out.push({ section: 'messages', field: `${step}.subject`, message: `Write a subject for the ${label}.` });
    if (!t.body.trim())
      out.push({ section: 'messages', field: `${step}.body`, message: `Write the text of the ${label}.` });
  }
  const sch = s.schedule;
  if (!sch.startDate)
    out.push({ section: 'schedule', field: 'startDate', message: 'Choose the first day messages may go out.' });
  if (sch.startDate && today && sch.startDate < today)
    out.push({ section: 'schedule', field: 'startDate', message: 'The start date has passed. Choose today or later.' });
  if (sch.startDate && sch.endDate && sch.endDate < sch.startDate)
    out.push({ section: 'schedule', field: 'endDate', message: 'The end date is before the start date.' });
  if (sch.days.length === 0)
    out.push({ section: 'schedule', field: 'days', message: 'Choose at least one sending day.' });
  if (minutesOf(sch.windowEnd) - minutesOf(sch.windowStart) < 30)
    out.push({
      section: 'schedule',
      field: 'window',
      message: 'The sending window must end at least 30 minutes after it starts, on the same day.',
    });
  return out;
}

/** Sections whose settings differ between two versions, for revision history. */
export function changedSections(a: CampaignSettings, b: CampaignSettings): BuilderSection[] {
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  const out: BuilderSection[] = [];
  if (a.purpose !== b.purpose) out.push('details');
  if (!same(a.audience, b.audience)) out.push('audience');
  if (!same(a.senders, b.senders)) out.push('senders');
  if (!same(a.sequence, b.sequence)) out.push('messages');
  if (!same(a.schedule, b.schedule) || !same(a.limits, b.limits) || !same(a.gradual ?? null, b.gradual ?? null))
    out.push('schedule');
  return out;
}

/** Steps whose own content (subject, body, the shared signature or delay) changed. */
export function changedSteps(a: CampaignSettings, b: CampaignSettings): SequenceStep[] {
  const out: SequenceStep[] = [];
  const sig = a.sequence.signature !== b.sequence.signature;
  const initialSubject = a.sequence.initial.subject !== b.sequence.initial.subject;
  for (const step of ['initial', 'follow_up_1', 'follow_up_2'] as const) {
    const x = stepTemplate(a, step);
    const y = stepTemplate(b, step);
    const changed =
      sig ||
      x.subject !== y.subject ||
      x.body !== y.body ||
      stepDelay(a, step) !== stepDelay(b, step) ||
      // A follow-up without its own subject replies under the initial subject.
      (step !== 'initial' && initialSubject && !y.subject.trim());
    if (changed) out.push(step);
  }
  return out;
}
