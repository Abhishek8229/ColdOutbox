/**
 * Title rules for GitHub: pull request titles and manual run summaries become workflow run names, and
 * commit subjects become the history recruiters and reviewers read. All must be one concise line.
 */

export const MAX_TITLE_LENGTH = 72;

/** Conventional Commits subject: type, optional lower-case scope, optional "!", then a description. */
export const CONVENTIONAL_SUBJECT =
  /^(feat|fix|refactor|perf|test|docs|chore|ci|build|style|revert)(\([a-z0-9][a-z0-9-]*\))?!?: \S/;

const VAGUE = /^(update|updates|updated|changes|misc|wip|fix|fixes|stuff|cleanup|tweaks?)\.?$/i;

/** Problems with one authored title (empty means not given, which is allowed). */
export function titleProblems(label: string, value: string): string[] {
  if (value === '') return [];
  const out: string[] = [];
  if (/[\r\n]/.test(value)) out.push(`${label} must be a single line.`);
  if (value !== value.trim()) out.push(`${label} must not start or end with spaces.`);
  if (value.length > MAX_TITLE_LENGTH)
    out.push(`${label} has ${String(value.length)} characters; use at most ${String(MAX_TITLE_LENGTH)}.`);
  return out;
}

/** Problems with commit subjects; merge commits are skipped. */
export function subjectProblems(subjects: readonly string[]): string[] {
  const out: string[] = [];
  for (const subject of subjects) {
    if (subject.startsWith('Merge ')) continue;
    const label = `Commit subject "${subject.slice(0, 80)}"`;
    out.push(...titleProblems(label, subject));
    if (!CONVENTIONAL_SUBJECT.test(subject))
      out.push(`${label} must follow Conventional Commits, for example "feat(compose): add scheduled sending".`);
    else if (VAGUE.test(subject.slice(subject.indexOf(': ') + 2).trim()))
      out.push(`${label} is too vague; say what changes.`);
  }
  return out;
}
