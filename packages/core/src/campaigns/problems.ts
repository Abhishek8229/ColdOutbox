import { STEP_LABELS, type SequenceStep } from '../leads/followups.ts';
import {
  LEAD_PLACEHOLDERS,
  MISSING_LABEL,
  PLACEHOLDER_LABELS,
  SENDER_PLACEHOLDERS,
  WEBSITE_LINK_FIELD,
  templateIssues,
  type TemplateIssue,
} from './template.ts';

/**
 * Specific, actionable problems of one draft (final revamp): which
 * placeholder, writing note, merge tag or value is wrong, exactly where
 * (subject, body or signature of which email), and what to do about it.
 * They explain the same checks that block approval; nothing here relaxes them.
 */

export type ProblemField = 'subject' | 'body' | 'signature' | 'sender' | 'draft';
export type ProblemFix = 'edit' | 'signature' | 'senders' | 'write';

export interface DraftProblem {
  code:
    | TemplateIssue['code']
    | 'missing_value'
    | 'missing_sender'
    | 'missing_draft'
    | 'missing_subject'
    | 'missing_body'
    | 'website_link';
  step: SequenceStep;
  field: ProblemField;
  /** The exact text at fault, for highlighting and selecting it. */
  token: string | null;
  /** Where it is, in words: "Signature", "Follow-up 1 subject". */
  location: string;
  message: string;
  fix: ProblemFix;
}

const KNOWN = [...LEAD_PLACEHOLDERS, ...SENDER_PLACEHOLDERS, WEBSITE_LINK_FIELD] as const;
const squash = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Common ways people write a field, mapped to ColdOutbox's name for it. */
const ALIASES: Record<string, string> = {
  firstname: 'first_name',
  fname: 'first_name',
  first: 'first_name',
  givenname: 'first_name',
  lastname: 'last_name',
  lname: 'last_name',
  surname: 'last_name',
  name: 'full_name',
  fullname: 'full_name',
  companyname: 'company',
  organisation: 'company',
  organization: 'company',
  org: 'company',
  jobtitle: 'title',
  position: 'title',
  role: 'title',
  domain: 'company_domain',
  url: 'website',
  site: 'website',
  myname: 'sender_name',
  yourname: 'sender_name',
  sender: 'sender_name',
  sendername: 'sender_name',
  myemail: 'sender_email',
  portfolio: WEBSITE_LINK_FIELD,
  portfoliourl: WEBSITE_LINK_FIELD,
  websitelink: WEBSITE_LINK_FIELD,
  websiteurl: WEBSITE_LINK_FIELD,
};

const WEBSITE_LINK_TEXT: Record<string, string> = {
  [WEBSITE_LINK_FIELD]:
    'has no website link for its sending mailbox. Turn on "Use mailbox-specific website attribution" for this campaign and set up a link for the mailbox under Mailboxes, or remove the placeholder.',
  website_link_repeated: 'contains the sending mailbox’s website link more than once. Keep it once.',
  website_link_missing:
    'does not include {{portfolio_link}}. Add it once to the first email, or turn website attribution off for this campaign.',
  website_link_foreign:
    'contains another mailbox’s website link. Use {{portfolio_link}} so each mailbox sends its own link.',
};

/** The field someone probably meant, or null. */
export function suggestPlaceholder(name: string): string | null {
  const key = squash(name);
  if (!key) return null;
  const direct = KNOWN.find((k) => squash(k) === key);
  if (direct) return direct;
  return ALIASES[key] ?? null;
}

export function problemLocation(step: SequenceStep, field: ProblemField): string {
  if (field === 'signature') return 'Signature';
  if (field === 'sender') return 'Sending mailbox';
  const prefix = step === 'initial' ? '' : `${STEP_LABELS[step]} `;
  if (field === 'subject') return step === 'initial' ? 'Subject' : `${prefix}subject`;
  if (field === 'body') return step === 'initial' ? 'Email body' : `${prefix}body`;
  return STEP_LABELS[step];
}

const innerName = (token: string) =>
  token
    .replace(/^\{\{\s*|\s*\}\}$/g, '')
    .split('|')[0]
    ?.trim() ?? '';

function issueMessage(issue: TemplateIssue, where: string): string {
  if (issue.code === 'unknown_placeholder') {
    const name = innerName(issue.text);
    const plain = name.replace(/[_.]+/g, ' ').trim();
    const guess = suggestPlaceholder(name);
    if (guess && guess !== name)
      return `Unknown placeholder ${issue.text} in ${where}. Did you mean {{${guess}}}? Placeholders use lower case and underscores.`;
    if (issue.field === 'signature')
      return `Unknown placeholder ${issue.text} in ${where}. Use ${plain || 'it'} as plain text or {{sender_name}} for automatic personalisation.`;
    return `Unknown placeholder ${issue.text} in ${where}. Remove the braces to send “${plain}” as plain text, use a lead field such as {{first_name}} or {{company}}, or {{custom.${plain || 'Field name'}}} for an imported column.`;
  }
  if (issue.code === 'broken_placeholder')
    return `A placeholder in ${where} is not opened or closed correctly near “${issue.text}”. Use two braces on each side, like {{first_name}}.`;
  if (issue.code === 'foreign_placeholder') {
    const t = issue.text.toLowerCase();
    const use = t.includes('first')
      ? '{{first_name}}'
      : t.includes('last')
        ? '{{last_name}}'
        : t.includes('company')
          ? '{{company}}'
          : t.includes('title')
            ? '{{title}}'
            : t.includes('name')
              ? '{{full_name}}'
              : 'a ColdOutbox placeholder such as {{first_name}}';
    return `${issue.text} in ${where} is a merge tag from another tool and would be sent exactly as written. Use ${use} instead.`;
  }
  return `Writing note ${issue.text} in ${where} is still there. Replace it with your own words before approval.`;
}

const tokenFor = (field: string) =>
  new RegExp(`\\{\\{\\s*${field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(\\|[^{}]*)?\\}\\}`);

/**
 * Every problem of one draft, from the text it was rendered from (subject,
 * body, signature), its template issues and the fields it is missing.
 */
export function draftProblems(input: {
  step: SequenceStep;
  subject: string;
  body: string;
  /** The signature added to this draft, or '' when it is already part of the body. */
  signature: string;
  issues: TemplateIssue[];
  missing: string[];
}): DraftProblem[] {
  const out: DraftProblem[] = [];
  const { step } = input;
  for (const i of input.issues) {
    const where = problemLocation(step, i.field);
    out.push({
      code: i.code,
      step,
      field: i.field,
      token: i.text,
      location: where,
      message: issueMessage(i, where),
      fix: i.field === 'signature' ? 'signature' : 'edit',
    });
  }
  const stepName = STEP_LABELS[step].toLowerCase();
  for (const m of input.missing) {
    if (m === 'placeholder') continue;
    if (m === 'sender') {
      out.push({
        code: 'missing_sender',
        step,
        field: 'sender',
        token: null,
        location: problemLocation(step, 'sender'),
        message: 'No sending mailbox is chosen for this person. Choose one under Senders.',
        fix: 'senders',
      });
      continue;
    }
    if (m === 'draft') {
      out.push({
        code: 'missing_draft',
        step,
        field: 'draft',
        token: null,
        location: STEP_LABELS[step],
        message: `There is no personalised ${stepName} for this person yet. Write it, fill it from the structure, or import it.`,
        fix: 'write',
      });
      continue;
    }
    if (m === 'subject' || m === 'body') {
      out.push({
        code: m === 'subject' ? 'missing_subject' : 'missing_body',
        step,
        field: m,
        token: null,
        location: problemLocation(step, m),
        message: m === 'subject' ? `The ${stepName} has no subject.` : `The ${stepName} has no text.`,
        fix: 'edit',
      });
      continue;
    }
    const linkText = WEBSITE_LINK_TEXT[m];
    if (linkText) {
      const re = tokenFor(WEBSITE_LINK_FIELD);
      const field: ProblemField = re.test(input.subject)
        ? 'subject'
        : re.test(input.signature) && !re.test(input.body)
          ? 'signature'
          : 'body';
      const where = problemLocation(step, field);
      out.push({
        code: 'website_link',
        step,
        field,
        token: m === WEBSITE_LINK_FIELD ? `{{${WEBSITE_LINK_FIELD}}}` : null,
        location: where,
        message: `The ${where.toLowerCase()} ${linkText}`,
        fix: field === 'signature' ? 'signature' : 'edit',
      });
      continue;
    }
    // A known field this person has no value for: find where it is used.
    const re = tokenFor(m);
    const field: ProblemField = re.test(input.subject)
      ? 'subject'
      : re.test(input.body)
        ? 'body'
        : re.test(input.signature)
          ? 'signature'
          : 'body';
    const token = re.exec(field === 'subject' ? input.subject : field === 'body' ? input.body : input.signature)?.[0];
    const where = problemLocation(step, field);
    const label = (PLACEHOLDER_LABELS as Record<string, string | undefined>)[m] ?? MISSING_LABEL(m);
    out.push({
      code: 'missing_value',
      step,
      field,
      token: token ?? `{{${m}}}`,
      location: where,
      message: `${token ?? `{{${m}}}`} in ${where} has no value for this person (no ${label.toLowerCase()}). Add a fallback such as {{${m}|there}}, or add the ${label.toLowerCase()} to the lead.`,
      fix: field === 'signature' ? 'signature' : 'edit',
    });
  }
  return out;
}

/** Live checks for one field while a person types: the same messages, for that field only. */
export function fieldProblems(
  step: SequenceStep,
  field: 'subject' | 'body' | 'signature',
  value: string,
): DraftProblem[] {
  const parts = { subject: '', body: '', signature: '' };
  parts[field] = value;
  return draftProblems({ step, ...parts, issues: templateIssues(parts), missing: [] });
}
