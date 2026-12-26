import { Link } from 'react-router';
import type { DraftProblemView } from '@coldoutbox/contracts';
import { fieldProblems, type SequenceStep } from '@coldoutbox/core';
import { AlertIcon, ArrowRightIcon } from './icons.ts';

/**
 * Specific draft problems (final revamp): the exact placeholder, note or
 * value at fault, where it is, and a "Go to fix" that opens the right field.
 * They explain the checks that block approval; fixing is still the only way through.
 */

export type FixTarget = { kind: 'action'; run: () => void } | { kind: 'link'; to: string };

export function ProblemList({
  problems,
  fixFor,
  title = 'Fix these before this draft can be approved',
}: {
  problems: DraftProblemView[];
  fixFor: (p: DraftProblemView) => FixTarget | null;
  title?: string;
}) {
  if (problems.length === 0) return null;
  return (
    <div className="problem-list" role="status">
      <p className="problem-list__title">
        <AlertIcon size={15} aria-hidden="true" /> {title}
      </p>
      <ul>
        {problems.map((p, i) => {
          const fix = fixFor(p);
          return (
            <li key={`${p.code}-${p.field}-${String(i)}`}>
              <span className="problem-list__where">{p.location}</span>
              <span className="problem-list__message">{p.message}</span>
              {fix ? (
                fix.kind === 'link' ? (
                  <Link className="btn btn--secondary btn--small problem-list__fix" to={fix.to}>
                    Go to fix <ArrowRightIcon size={13} aria-hidden="true" />
                  </Link>
                ) : (
                  <button type="button" className="btn btn--secondary btn--small problem-list__fix" onClick={fix.run}>
                    Go to fix <ArrowRightIcon size={13} aria-hidden="true" />
                  </button>
                )
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Checks of one field while a person types, shown right under it. */
export function InlineIssues({
  id,
  step,
  field,
  value,
  allowNotes = false,
}: {
  id: string;
  step: SequenceStep;
  field: 'subject' | 'body' | 'signature';
  value: string;
  /** Structures may hold [[writing notes]] on purpose. */
  allowNotes?: boolean;
}) {
  const problems = fieldProblems(step, field, value).filter((p) => !allowNotes || p.code !== 'fill_in');
  if (problems.length === 0) return null;
  return (
    <ul id={id} className="inline-issues" aria-live="polite">
      {problems.map((p, i) => (
        <li key={`${p.code}-${String(i)}`}>{p.message}</li>
      ))}
    </ul>
  );
}

/** The builder link that opens the right editor for a problem, from any page that shows a draft. */
export function fixLink(
  base: { workspaceId: string; campaignId: string; leadId: string; personal: boolean },
  p: DraftProblemView,
): string {
  const root = `/w/${base.workspaceId}/campaigns/${base.campaignId}`;
  if (p.fix === 'senders') return `${root}?step=senders`;
  if (!base.personal)
    return `${root}?step=messages&focus=${p.field === 'signature' ? 'signature' : `${p.step}-${p.field === 'subject' ? 'subject' : 'body'}`}`;
  if (p.fix === 'signature') return `${root}?step=messages&tab=setup&focus=signature`;
  return `${root}?step=messages&tab=write&lead=${base.leadId}&draftStep=${p.step}&focus=${p.field === 'subject' ? 'subject' : 'body'}`;
}

/** Focus a field and select the text at fault, when it is there. */
export function focusField(id: string, token: string | null): void {
  requestAnimationFrame(() => {
    const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
    if (!el) return;
    el.focus();
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
    const at = token ? el.value.indexOf(token) : -1;
    if (at >= 0) el.setSelectionRange(at, at + (token?.length ?? 0));
  });
}
