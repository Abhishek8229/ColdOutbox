/**
 * `pnpm verify`: run every applicable check in order and report actual test
 * counts from the JUnit files each suite writes. Stops at the first failure.
 *
 * Needs a local database (pnpm setup:local) for the integration, smoke and
 * browser suites, and Chromium for Playwright (pnpm exec playwright install chromium).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { summariseJUnit } from './lib/ci-gate.ts';

const root = resolve(import.meta.dirname, '..');
if (existsSync(resolve(root, '.env'))) process.loadEnvFile(resolve(root, '.env'));
if (!process.env.DATABASE_ADMIN_URL && !process.env.TEST_DATABASE_ADMIN_URL) {
  console.error('verify needs a database. Run pnpm setup:local first.');
  process.exit(1);
}

interface Step {
  label: string;
  script: string[];
  report?: string;
}

const steps: Step[] = [
  { label: 'install (frozen lockfile)', script: ['install', '--frozen-lockfile'] },
  { label: 'format', script: ['format:check'] },
  { label: 'lint', script: ['lint'] },
  { label: 'typecheck', script: ['typecheck'] },
  { label: 'docs', script: ['docs:check'] },
  { label: 'unit tests', script: ['test'], report: 'unit' },
  { label: 'migrations', script: ['db:migrate'] },
  { label: 'integration tests', script: ['test:integration'], report: 'integration' },
  { label: 'production build', script: ['build'] },
  { label: 'smoke tests', script: ['test:smoke'], report: 'smoke' },
  { label: 'browser tests', script: ['test:e2e'], report: 'browser' },
];

rmSync(resolve(root, 'reports'), { recursive: true, force: true });
const results: string[] = [];
const started = Date.now();

for (const step of steps) {
  const stepStart = Date.now();
  console.log(`\n=== ${step.label} ===`);
  const env = step.report ? { ...process.env, JUNIT_OUTPUT: `reports/${step.report}/junit.xml` } : process.env;
  // Fixed arguments only; the shell is needed to run pnpm's .cmd shim on Windows.
  const run = spawnSync('pnpm', step.script, { cwd: root, env, stdio: 'inherit', shell: process.platform === 'win32' });
  const seconds = ((Date.now() - stepStart) / 1000).toFixed(1);
  let detail = '';
  if (step.report) {
    const file = resolve(root, 'reports', step.report, 'junit.xml');
    if (existsSync(file)) {
      const s = summariseJUnit(readFileSync(file, 'utf8'));
      detail = ` ${String(s.tests)} tests, ${String(s.failures + s.errors)} failed, ${String(s.skipped)} skipped`;
      if (s.tests === 0 || s.skipped > 0) {
        results.push(`FAIL  ${step.label}:${detail} (empty or skipped tests are not a pass)`);
        break;
      }
    } else if (run.status === 0) {
      results.push(`FAIL  ${step.label}: no test report was written`);
      break;
    }
  }
  if (run.status !== 0) {
    results.push(`FAIL  ${step.label}${detail} (${seconds} s)`);
    break;
  }
  results.push(`ok    ${step.label}${detail} (${seconds} s)`);
}

console.log('\n=== verify summary ===');
for (const line of results) console.log(line);
const failed = results.some((line) => line.startsWith('FAIL')) || results.length !== steps.length;
console.log(`${failed ? 'verify FAILED' : 'verify passed'} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(failed ? 1 : 0);
