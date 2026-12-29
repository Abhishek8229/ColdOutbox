/**
 * CI title check (docs job). Reads the pull request title and the manual run summary from the
 * environment, and for a pull request every commit subject between its base and head.
 *   PR_TITLE, RUN_SUMMARY, BASE_SHA, HEAD_SHA: set by the workflow; each may be empty.
 */
import { execFileSync } from 'node:child_process';
import { subjectProblems, titleProblems } from './lib/titles.ts';

const env = (name: string) => process.env[name] ?? '';
const problems = [
  ...titleProblems('The pull request title', env('PR_TITLE')),
  ...titleProblems('The run summary', env('RUN_SUMMARY')),
];
const base = env('BASE_SHA');
const head = env('HEAD_SHA');
let checked = 0;
if (/^[0-9a-f]{40}$/.test(base) && /^[0-9a-f]{40}$/.test(head)) {
  const subjects = execFileSync('git', ['log', '--no-merges', '--format=%s', `${base}..${head}`], { encoding: 'utf8' })
    .split('\n')
    .filter((s) => s !== '');
  checked = subjects.length;
  problems.push(...subjectProblems(subjects));
}
for (const p of problems) console.error(p);
console.log(`Checked titles${checked > 0 ? ` and ${String(checked)} commit subject(s)` : ''}.`);
if (problems.length > 0) process.exit(1);
console.log('Title check passed.');
