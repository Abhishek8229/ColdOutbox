/**
 * `pnpm db:check`: the committed SQL migrations must match the Drizzle schema.
 *
 * 1. drizzle-kit check validates the migration journal and snapshots.
 * 2. drizzle-kit generate must produce nothing. If it writes a file, the schema
 *    changed without a migration. The generated file is left in place so the
 *    developer can review and commit it.
 *
 * Needs no database connection.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { runPnpm } from './lib/pnpm.ts';

const root = resolve(import.meta.dirname, '..');

for (const step of [
  ['--filter', '@coldoutbox/db', 'exec', 'drizzle-kit', 'check'],
  ['--filter', '@coldoutbox/db', 'exec', 'drizzle-kit', 'generate', '--name', 'schema_drift'],
]) {
  const result = runPnpm(step, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`db:check failed: pnpm ${step.join(' ')}`);
    process.exit(1);
  }
}

const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all', '--', 'packages/db/migrations'], {
  cwd: root,
  encoding: 'utf8',
});
if (status.status !== 0) {
  console.error('db:check could not read git status.');
  process.exit(1);
}
if (status.stdout.trim() !== '') {
  console.error(`The Drizzle schema and the committed migrations differ:\n${status.stdout}`);
  console.error('Review the generated migration, rename it meaningfully and commit it, or revert the schema change.');
  process.exit(1);
}
console.log('Migrations match the schema.');
