/**
 * Pure decision logic for the CI "gate" job. The gate passes only when every
 * required job reported "success" and every required test report exists,
 * contains at least one test and has no failed, errored or skipped tests.
 */

export interface JobResult {
  result?: string;
}

export interface ReportSummary {
  name: string;
  files: number;
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
}

export interface GateDecision {
  passed: boolean;
  lines: string[];
}

export function evaluateJobs(requiredJobs: readonly string[], needs: Record<string, JobResult | undefined>): string[] {
  const problems: string[] = [];
  if (requiredJobs.length === 0) problems.push('No required jobs were configured for the gate.');
  for (const job of requiredJobs) {
    const result = needs[job]?.result;
    if (result === undefined) problems.push(`Required job "${job}" is missing from the gate's dependencies.`);
    else if (result !== 'success') problems.push(`Required job "${job}" finished with "${result}", not "success".`);
  }
  // Every dependency must also be required, so a job added to `needs` alone cannot go unchecked.
  for (const job of Object.keys(needs)) {
    if (!requiredJobs.includes(job))
      problems.push(`Job "${job}" is a gate dependency but is not listed in REQUIRED_JOBS.`);
  }
  return problems;
}

function attribute(tag: string, name: string): number | undefined {
  const match = new RegExp(`\\s${name}="(\\d+)"`).exec(tag);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** Summarise one JUnit XML document produced by Vitest or Playwright. */
export function summariseJUnit(xml: string): Omit<ReportSummary, 'name' | 'files'> {
  const suites = [...xml.matchAll(/<testsuite\b[^>]*>/g)].map((m) => m[0]);
  const root = /<testsuites\b[^>]*>/.exec(xml)?.[0];
  const sum = (name: string): number =>
    root !== undefined && attribute(root, name) !== undefined
      ? (attribute(root, name) ?? 0)
      : suites.reduce((total, tag) => total + (attribute(tag, name) ?? 0), 0);

  const testcaseCount = (xml.match(/<testcase\b/g) ?? []).length;
  const skippedElements = (xml.match(/<skipped\b/g) ?? []).length;
  const failureElements = (xml.match(/<failure\b/g) ?? []).length;
  const errorElements = (xml.match(/<error\b/g) ?? []).length;
  // Trust whichever is larger: the summary attributes or the elements themselves.
  return {
    tests: Math.max(sum('tests'), testcaseCount),
    failures: Math.max(sum('failures'), failureElements),
    errors: Math.max(sum('errors'), errorElements),
    skipped: Math.max(sum('skipped'), skippedElements),
  };
}

export function evaluateReports(summaries: readonly ReportSummary[]): string[] {
  const problems: string[] = [];
  for (const s of summaries) {
    if (s.files === 0) problems.push(`Test report "${s.name}" is missing.`);
    else if (s.tests === 0) problems.push(`Test report "${s.name}" contains zero tests.`);
    if (s.failures > 0 || s.errors > 0)
      problems.push(`Test report "${s.name}" has ${s.failures} failure(s) and ${s.errors} error(s).`);
    if (s.skipped > 0)
      problems.push(`Test report "${s.name}" skipped ${s.skipped} test(s). Required suites may not skip tests.`);
  }
  return problems;
}

export function decide(
  jobProblems: readonly string[],
  reportProblems: readonly string[],
  summaries: readonly ReportSummary[],
): GateDecision {
  const lines = summaries.map(
    (s) =>
      `report ${s.name}: ${s.tests} tests, ${s.failures} failures, ${s.errors} errors, ${s.skipped} skipped (${s.files} file(s))`,
  );
  const problems = [...jobProblems, ...reportProblems];
  return { passed: problems.length === 0, lines: [...lines, ...problems] };
}
