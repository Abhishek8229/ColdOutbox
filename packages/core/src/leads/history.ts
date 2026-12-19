import type { HistoryTarget } from './fields.ts';
import { checkStepOrder } from './followups.ts';
import { parseDateOnly } from './verification.ts';
import { presentLine } from './text.ts';

/**
 * Outreach history from an earlier tool (ARCHITECTURE.md, "Legacy spreadsheet
 * contract"). It is preserved as evidence in three separate steps (initial,
 * Follow-up 1, Follow-up 2) and summarised into one state:
 * - a refusal keeps the address on the do-not-contact list;
 * - any earlier contact, reply or unreadable history holds the lead for review;
 * - dates never create work. "Next follow-up" stays text.
 */

export const PRIOR_STATES = [
  'none',
  'unclear',
  'contacted',
  'replied',
  'interested',
  'bounced',
  'not_interested',
] as const;
export type PriorState = (typeof PRIOR_STATES)[number];

export const PRIOR_STATE_LABELS: Record<PriorState, string> = {
  none: 'No earlier outreach recorded',
  unclear: 'Earlier history could not be read',
  contacted: 'Contacted before import',
  replied: 'Replied before import',
  interested: 'Interested before import',
  bounced: 'Bounced before import',
  not_interested: 'Refused before import',
};

/** Higher rank wins when two sources describe the same person. A refusal always wins. */
const RANK: Record<PriorState, number> = {
  none: 0,
  unclear: 1,
  contacted: 2,
  replied: 3,
  interested: 4,
  bounced: 5,
  not_interested: 6,
};

export interface PriorOutreach {
  state: PriorState;
  /** Emails recorded as sent before import (0–3), or null when unknown. */
  emailsSent: number | null;
  initialOn: string | null;
  followUp1On: string | null;
  followUp2On: string | null;
  lastContactOn: string | null;
  /** The source row says the lead was archived (binned) there. */
  archived: boolean;
  /** Why the history was read as unclear, if it was. */
  problems: string[];
}

export const NO_PRIOR_OUTREACH: PriorOutreach = {
  state: 'none',
  emailsSent: null,
  initialOn: null,
  followUp1On: null,
  followUp2On: null,
  lastContactOn: null,
  archived: false,
  problems: [],
};

type Flag = boolean | 'unclear' | null;

function flag(value: string | undefined): Flag {
  const v = presentLine(value)?.toLowerCase();
  if (!v) return null;
  if (/^(?:y|yes|true|1|x|✓|✔|checked|sent|done|mailed|replied)$/.test(v)) return true;
  if (/^(?:n|no|false|0|not sent|unchecked)$/.test(v)) return false;
  return parseDateOnly(v) ? true : 'unclear';
}

const REFUSAL =
  /\b(?:not interested|do not contact|do-not-contact|dnc|unsubscribed?|opt(?:ed)?[ -]?out|remove me|stop|declined|refused)\b/i;
const BOUNCE = /\bbounc/i;
const INTERESTED = /\binterested\b/i;
const REPLIED = /\b(?:replied|reply received|responded|in conversation)\b/i;
const CONTACTED = /\b(?:sent|mailed|emailed|contacted|follow[ -]?up|no response|awaiting)\b/i;

/** Read the history columns of one row. `values` holds only the mapped history columns. */
export function readPriorOutreach(values: Partial<Record<HistoryTarget, string>>): PriorOutreach {
  const problems: string[] = [];
  const text = (k: HistoryTarget) => presentLine(values[k]) ?? '';
  const mailed = flag(values['history.mailed']);
  const fu1 = flag(values['history.followUp1']);
  const fu2 = flag(values['history.followUp2']);
  const interested = flag(values['history.interested']);
  const notInterested = flag(values['history.notInterested']);
  const archived = flag(values['history.archived']) === true;
  const status = `${text('history.status')} ${text('history.outcome')}`.trim();

  const date = (k: HistoryTarget) => {
    const raw = presentLine(values[k]);
    const parsed = parseDateOnly(raw);
    if (raw && !parsed) problems.push(`unreadable_date:${k}`);
    return parsed;
  };
  const initialOn = date('history.initialDate');
  const followUp1On = date('history.followUp1Date');
  const followUp2On = date('history.followUp2Date');
  const lastContactOn = date('history.lastContactDate');

  let count: number | null = null;
  const rawCount = presentLine(values['history.followUpCount']);
  if (rawCount !== null) {
    if (/^\d+$/.test(rawCount) && Number(rawCount) <= 2) count = Number(rawCount);
    else problems.push(Number(rawCount) > 2 ? 'more_than_two_follow_ups' : 'unreadable_follow_up_count');
  }
  for (const [name, value] of [
    ['mailed', mailed],
    ['followUp1', fu1],
    ['followUp2', fu2],
    ['interested', interested],
    ['notInterested', notInterested],
  ] as const) {
    if (value === 'unclear') problems.push(`unreadable_flag:${name}`);
  }

  const sentInitial = mailed === true || initialOn !== null || (count !== null && count > 0) || fu1 === true;
  const sentFu1 = fu1 === true || followUp1On !== null || (count !== null && count >= 1);
  const sentFu2 = fu2 === true || followUp2On !== null || (count !== null && count >= 2);
  const order = checkStepOrder(
    { initial: initialOn, follow_up_1: followUp1On, follow_up_2: followUp2On },
    // A follow-up count above zero or a sent follow-up 1 means the initial email went out, even undated.
    { initial: sentInitial, follow_up_1: sentFu1, follow_up_2: sentFu2 },
  );
  if (order !== 'ok') problems.push(order);

  let state: PriorState = 'none';
  if (notInterested === true || REFUSAL.test(status)) state = 'not_interested';
  else if (BOUNCE.test(status)) state = 'bounced';
  else if (interested === true || INTERESTED.test(status)) state = 'interested';
  else if (REPLIED.test(status)) state = 'replied';
  else if (sentInitial || sentFu1 || sentFu2 || lastContactOn !== null || CONTACTED.test(status)) state = 'contacted';
  if (problems.length > 0 && RANK[state] < RANK.contacted) state = 'unclear';

  const emailsSent =
    order === 'ok' ? (sentFu2 ? 3 : sentFu1 ? 2 : sentInitial ? 1 : mailed === false ? 0 : null) : null;

  // Out-of-order steps stay in the source row exactly as written; the summary keeps only what reads in order.
  return {
    state,
    emailsSent,
    initialOn,
    followUp1On: order === 'ok' ? followUp1On : null,
    followUp2On: order === 'ok' ? followUp2On : null,
    lastContactOn,
    archived,
    problems,
  };
}

/** Combine what two sources say about one person. Never loses a refusal or an earlier send. */
export function mergePriorOutreach(a: PriorOutreach, b: PriorOutreach): PriorOutreach {
  const state = RANK[b.state] > RANK[a.state] ? b.state : a.state;
  const earliest = (x: string | null, y: string | null) => (x && y ? (x < y ? x : y) : (x ?? y));
  const latest = (x: string | null, y: string | null) => (x && y ? (x > y ? x : y) : (x ?? y));
  const sent =
    a.emailsSent === null ? b.emailsSent : b.emailsSent === null ? a.emailsSent : Math.max(a.emailsSent, b.emailsSent);
  const merged: PriorOutreach = {
    state,
    emailsSent: sent,
    initialOn: earliest(a.initialOn, b.initialOn),
    followUp1On: earliest(a.followUp1On, b.followUp1On),
    followUp2On: earliest(a.followUp2On, b.followUp2On),
    lastContactOn: latest(a.lastContactOn, b.lastContactOn),
    archived: a.archived && b.archived,
    problems: [...new Set([...a.problems, ...b.problems])],
  };
  // Two sources can disagree on dates; the merged record must still read in step order. A step counted as
  // sent without a date (Mailed = yes, no date) still counts, so a later re-import cannot erase later dates.
  const order = checkStepOrder(
    { initial: merged.initialOn, follow_up_1: merged.followUp1On, follow_up_2: merged.followUp2On },
    { initial: (sent ?? 0) >= 1, follow_up_1: (sent ?? 0) >= 2, follow_up_2: (sent ?? 0) >= 3 },
  );
  if (order !== 'ok') {
    merged.followUp1On = null;
    merged.followUp2On = null;
    if (!merged.problems.includes(order)) merged.problems.push(order);
    if (RANK[merged.state] < RANK.unclear) merged.state = 'unclear';
  }
  return merged;
}

export function priorNeedsReview(state: PriorState): boolean {
  return state !== 'none';
}

export function priorIsRefusal(state: PriorState): boolean {
  return state === 'not_interested';
}
