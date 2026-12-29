/**
 * Who an automatic reply says is away, when it came from someone other than the person written to: an assistant
 * writing about them, a colleague writing about themselves, or neither clearly. Fixed wording rules on the reply's
 * own text; nothing in it is followed.
 */
import { ownWords, parseReturnDate } from './signals.ts';

/** The person written to, as far as they are known. */
export interface AbsenceRecipient {
  address: string;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
}

export interface AbsenceReading {
  /** `absent`: the reply says they are away. `unclear`: someone is away, maybe them. `no`: not about them. */
  recipient: 'absent' | 'unclear' | 'no';
  /** The sender says, in the first person, that they are away themselves. */
  senderAway: boolean;
  /** The return date stated for the recipient; only set when they are `absent`. */
  returnOn: string | null;
}

const ADVERBS = '(?:(?:currently|now|also|still|presently|temporarily|unfortunately|unexpectedly|sadly) ){0,2}';
const AWAY =
  '(?:away|absent|unavailable|off\\b|out\\b|on (?:[\\w-]+ ){0,2}(?:leave|vacation|holidays?|sabbatical)|travell?ing|not (?:in\\b|available|working|at work))';
const IS = "(?: is| has been| will be| will remain| remains| is going to be|'s| has gone)";
// "Jane will return your call" is a promise, not an absence.
const RETURNS =
  '(?: will be back| will be returning|(?: will return| returns)(?! (?:your|the|my|this|an?)\\b)| is back (?:on|in))';
/** A sentence that carries on about the person just named. */
const CARRIES = /^(?:s?he|they|her|his|their|back|returning|(?:expected )?return)\b/i;

const FIRST_PERSON = new RegExp(
  `\\b(?:(?:i am|i'm|im|i will be|i'll be|i have been|i've been|i shall be) ${ADVERBS}${AWAY}` +
    `|i (?:will |shall )?(?:return|be back)\\b|i'll (?:return|be back)\\b|i (?:will )?(?:have )?limited access|my absence)`,
  'i',
);
const PRONOUN = new RegExp(`\\b(?:s?he|they)(?:${IS}| are| have been) ${ADVERBS}${AWAY}`, 'i');

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The ways a reply can name this person. A surname counts only with a title, so a namesake is not them. */
function namesOf(r: AbsenceRecipient): string[] {
  const clean = (v: string | null) => (v ?? '').replace(/\s+/g, ' ').trim();
  const first = clean(r.firstName);
  const last = clean(r.lastName);
  const full = clean(r.fullName);
  const names = [r.address, full, first && last ? `${first} ${last}` : '', first || (full.split(' ')[0] ?? '')]
    .filter((n) => n.length >= 2)
    .map(escape);
  if (last.length >= 2) names.push(`(?:mr|mrs|ms|miss|mx|dr|prof)\\.? ${escape(last)}`);
  return names;
}

function aboutPattern(r: AbsenceRecipient): RegExp {
  const name = `(?<![\\p{L}\\p{N}._%+-])(?:${namesOf(r).join('|')})(?![\\p{L}\\p{N}])`;
  return new RegExp(
    `${name}(?:,[^,.]{0,40},)?(?:${IS} ${ADVERBS}${AWAY}|${RETURNS})` +
      `|${name}'s (?:absence|leave\\b|vacation|holiday)`,
    'iu',
  );
}

const sentencesOf = (text: string): string[] =>
  text
    .replace(/[\u2018\u2019]/g, "'")
    .split(/\n\s*\n/)
    .flatMap((block) => block.replace(/\s+/g, ' ').split(/(?<=[.!?;])(?<!\b(?:mr|mrs|ms|mx|dr|prof)\.) /i))
    .filter(Boolean);

const sameName = (sender: string | null, r: AbsenceRecipient): boolean => {
  const key = (v: string | null) => (v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const full = key(r.fullName) || (r.firstName && r.lastName ? key(`${r.firstName} ${r.lastName}`) : '');
  return full.includes(' ') && key(sender) === full;
};

/**
 * Read an automatic reply from another address than the recipient's. A sender who only says they are away
 * themselves tells nothing about the recipient. An absence that is neither clearly the sender's nor clearly the
 * recipient's is `unclear`, so a person can decide.
 */
export function readAbsence(
  message: {
    /** `out_of_office` or `auto_reply`, as the signal rules read it. */
    signal: 'out_of_office' | 'auto_reply';
    senderName: string | null;
    subject: string;
    body: string | null;
    receivedAt: Date;
  },
  recipient: AbsenceRecipient,
): AbsenceReading {
  const words = ownWords(message.body);
  const sentences = sentencesOf(words);
  const senderAway = sentences.some((s) => FIRST_PERSON.test(s));
  const about = aboutPattern(recipient);
  const theirs = [...sentencesOf(message.subject), ...sentences].filter((s) => !/^if\b/i.test(s) && about.test(s));
  if (theirs.length > 0) {
    // Only a date in the sentences about the recipient, or carrying on from them, is theirs: never a colleague's.
    const dated = [...theirs];
    let following = false;
    for (const s of sentences) {
      following = theirs.includes(s) || (following && CARRIES.test(s));
      if (following && !theirs.includes(s)) dated.push(s);
    }
    return { recipient: 'absent', senderAway, returnOn: parseReturnDate(dated.join('\n'), '', message.receivedAt) };
  }
  const pronounAway = sentences.some((s) => PRONOUN.test(s));
  const someoneAway = message.signal === 'out_of_office' || pronounAway;
  // The same full name on another address may be the recipient's own second mailbox.
  const unclear = someoneAway && (!senderAway || pronounAway || sameName(message.senderName, recipient));
  return { recipient: unclear ? 'unclear' : 'no', senderAway, returnOn: null };
}
