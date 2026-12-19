import { describe, expect, it } from 'vitest';
import { decide, evaluateJobs, evaluateReports, summariseJUnit, type ReportSummary } from './ci-gate.ts';

const required = ['quality', 'unit'];

describe('evaluateJobs', () => {
  it('passes only when every required job succeeded', () => {
    expect(evaluateJobs(required, { quality: { result: 'success' }, unit: { result: 'success' } })).toEqual([]);
  });

  it.each(['failure', 'cancelled', 'skipped', 'neutral', 'timed_out'])(
    'rejects a required job with result %s',
    (result) => {
      const problems = evaluateJobs(required, { quality: { result: 'success' }, unit: { result } });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`"${result}"`);
    },
  );

  it('rejects a required job missing from needs', () => {
    expect(evaluateJobs(required, { quality: { result: 'success' } })[0]).toMatch(/"unit" is missing/);
  });

  it('rejects an empty required list', () => {
    expect(evaluateJobs([], {})[0]).toMatch(/No required jobs/);
  });

  it('rejects a dependency that is not listed as required', () => {
    const problems = evaluateJobs(required, {
      quality: { result: 'success' },
      unit: { result: 'success' },
      extra: { result: 'failure' },
    });
    expect(problems).toEqual(['Job "extra" is a gate dependency but is not listed in REQUIRED_JOBS.']);
  });
});

const vitestXml = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="3" failures="0" errors="0" time="0.1">
  <testsuite name="a.test.ts" tests="3" failures="0" errors="0" skipped="0">
    <testcase name="one"/><testcase name="two"/><testcase name="three"/>
  </testsuite>
</testsuites>`;

describe('summariseJUnit', () => {
  it('reads Vitest totals', () => {
    expect(summariseJUnit(vitestXml)).toEqual({ tests: 3, failures: 0, errors: 0, skipped: 0 });
  });

  it('counts skipped testcases and falls back to suite sums', () => {
    const xml = `<testsuite tests="2" failures="1" errors="0"><testcase name="a"><skipped/></testcase><testcase name="b"/></testsuite>`;
    expect(summariseJUnit(xml)).toEqual({ tests: 2, failures: 1, errors: 0, skipped: 1 });
  });

  it('counts failure and error elements even when the summary attributes say zero', () => {
    const xml = `<testsuites tests="3" failures="0" errors="0"><testsuite tests="3"><testcase name="a"><failure message="x"/></testcase><testcase name="b"><error message="y"/></testcase><testcase name="c"/></testsuite></testsuites>`;
    expect(summariseJUnit(xml)).toEqual({ tests: 3, failures: 1, errors: 1, skipped: 0 });
  });
});

describe('evaluateReports', () => {
  const ok: ReportSummary = { name: 'unit', files: 1, tests: 5, failures: 0, errors: 0, skipped: 0 };

  it('accepts a non-empty passing report', () => {
    expect(evaluateReports([ok])).toEqual([]);
  });

  it.each([
    [{ files: 0, tests: 0 }, /missing/],
    [{ tests: 0 }, /zero tests/],
    [{ failures: 2 }, /2 failure/],
    [{ errors: 1 }, /1 error/],
    [{ skipped: 1 }, /skipped 1/],
  ])('rejects %o', (override, pattern) => {
    expect(evaluateReports([{ ...ok, ...override }]).join('\n')).toMatch(pattern);
  });

  it('combines job and report problems into one decision', () => {
    const decision = decide(['job failed'], [], [ok]);
    expect(decision.passed).toBe(false);
    expect(decision.lines).toContain('job failed');
    expect(decide([], [], [ok]).passed).toBe(true);
  });
});
