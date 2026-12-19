/**
 * CI gate. Usage (inside GitHub Actions):
 *   NEEDS_JSON='${{ toJSON(needs) }}' REQUIRED_JOBS="docs,quality" REQUIRED_REPORTS="unit" \
 *     node scripts/ci-gate.ts reports
 * REQUIRED_REPORTS lists sub-directories of the reports directory that must hold JUnit XML.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  decide,
  evaluateJobs,
  evaluateReports,
  summariseJUnit,
  type JobResult,
  type ReportSummary,
} from './lib/ci-gate.ts';

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const requiredJobs = list(process.env.REQUIRED_JOBS);
const requiredReports = list(process.env.REQUIRED_REPORTS);
const reportsDir = resolve(process.argv[2] ?? 'reports');

let needs: Record<string, JobResult | undefined> = {};
try {
  needs = JSON.parse(process.env.NEEDS_JSON ?? '{}') as Record<string, JobResult | undefined>;
} catch {
  console.error('NEEDS_JSON is not valid JSON.');
  process.exit(1);
}

function xmlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.xml'))
    .map((entry) => join(entry.parentPath, entry.name));
}

const summaries: ReportSummary[] = requiredReports.map((name) => {
  const files = xmlFiles(join(reportsDir, name));
  for (const file of files) console.log(`found report file ${file}`);
  const totals = files.map((file) => summariseJUnit(readFileSync(file, 'utf8')));
  return {
    name,
    files: files.length,
    tests: totals.reduce((n, t) => n + t.tests, 0),
    failures: totals.reduce((n, t) => n + t.failures, 0),
    errors: totals.reduce((n, t) => n + t.errors, 0),
    skipped: totals.reduce((n, t) => n + t.skipped, 0),
  };
});

const decision = decide(evaluateJobs(requiredJobs, needs), evaluateReports(summaries), summaries);
for (const [job, value] of Object.entries(needs)) console.log(`job ${job}: ${value?.result ?? 'unknown'}`);
for (const line of decision.lines) console.log(line);

if (!decision.passed) {
  console.error('Gate failed. Every required job must succeed with a non-empty, fully passing test report.');
  process.exit(1);
}
console.log(`Gate passed: ${requiredJobs.length} required job(s), ${requiredReports.length} required report(s).`);
