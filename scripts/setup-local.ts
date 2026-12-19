/**
 * `pnpm setup:local`: prepare a local development environment.
 *
 * 1. Check Node.js and Docker (Linux containers) are available.
 * 2. Create .env with generated passwords, or add only missing keys.
 * 3. Check the database port is free or already used by this project.
 * 4. Start the isolated PostgreSQL container and wait until healthy.
 * 5. Create the owner and runtime roles and the application database.
 *
 * Safe to run repeatedly. It never overwrites existing settings or touches
 * other Docker projects.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { generateSecret, localEnvDefaults, mergeEnv, parseEnvFile } from './lib/env-file.ts';

const root = resolve(import.meta.dirname, '..');
const envPath = resolve(root, '.env');
const composeArgs = ['compose', '-f', 'ops/local/compose.yaml', '--env-file', '.env'];

function fail(message: string): never {
  console.error(`\nsetup:local stopped: ${message}`);
  process.exit(1);
}

function run(command: string, args: string[], options: { quiet?: boolean } = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', stdio: options.quiet ? 'pipe' : 'inherit' });
  // With stdio 'inherit', Node returns null output even though the type says string.
  const stdout = result.stdout as string | null;
  const stderr = result.stderr as string | null;
  return { ok: result.status === 0, stdout: stdout ?? '', stderr: stderr ?? '' };
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once('error', () => {
      resolvePort(false);
    });
    server.once('listening', () => {
      server.close(() => {
        resolvePort(true);
      });
    });
    server.listen(port, '127.0.0.1');
  });
}

console.log('ColdOutbox local setup\n');

// 1. Tooling
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
if (major !== 24 || minor < 12) fail(`Node.js 24.12 or later 24.x is required. Found ${process.versions.node}.`);
console.log(`- Node.js ${process.versions.node}`);

const docker = run('docker', ['info', '--format', '{{.OSType}} {{.ServerVersion}}'], { quiet: true });
if (!docker.ok) fail('Docker is not running. Start Docker Desktop (Linux containers) and try again.');
const [osType, serverVersion] = docker.stdout.trim().split(' ');
if (osType !== 'linux') fail(`Docker must run Linux containers. Found "${osType ?? 'unknown'}".`);
console.log(`- Docker ${serverVersion ?? ''} (linux)`);
if (!run('docker', ['compose', 'version'], { quiet: true }).ok) fail('Docker Compose v2 is required.');

// 2. Settings
const existingText = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
const existing = parseEnvFile(existingText);
const dbPort = Number(existing.get('COLDOUTBOX_DB_PORT') ?? '54329');
if (!Number.isInteger(dbPort) || dbPort < 1024 || dbPort > 65535)
  fail('COLDOUTBOX_DB_PORT in .env must be a port between 1024 and 65535.');
const { text, added } = mergeEnv(
  existingText,
  localEnvDefaults({
    dbPort,
    adminPassword: generateSecret(),
    ownerPassword: generateSecret(),
    appPassword: generateSecret(),
  }),
);
if (added.length > 0) {
  writeFileSync(envPath, text, { encoding: 'utf8', mode: 0o600 });
  console.log(`- .env ${existingText ? 'updated with' : 'created with'} ${added.join(', ')}`);
} else {
  console.log('- .env already complete, left unchanged');
}
const env = parseEnvFile(text);

// 3. Ports
const running = run('docker', [...composeArgs, 'ps', '--status', 'running', '--services'], { quiet: true });
const ourDatabaseRunning = running.ok && running.stdout.split(/\r?\n/).includes('postgres');
if (!ourDatabaseRunning && !(await portIsFree(dbPort))) {
  fail(
    `Port ${String(dbPort)} is already in use by another program. Set a different COLDOUTBOX_DB_PORT in .env and update the three DATABASE_*_URL values to match.`,
  );
}
for (const key of ['API_PORT', 'WEB_DEV_PORT']) {
  const port = Number(env.get(key));
  if (Number.isInteger(port) && !(await portIsFree(port)))
    console.warn(`  Warning: ${key} ${String(port)} is in use. Change it in .env before running pnpm dev.`);
}

// 4. Database container
console.log('- Starting PostgreSQL (project "coldoutbox")');
if (!run('docker', [...composeArgs, 'up', '-d', '--wait', '--wait-timeout', '120']).ok) {
  fail(
    'The database container did not become healthy. Check `docker compose -f ops/local/compose.yaml logs postgres`.',
  );
}

// 5. Roles and database
const bootstrap = run(process.execPath, [
  '--env-file=.env',
  '--conditions=@coldoutbox/source',
  'packages/db/src/cli/bootstrap.ts',
]);
if (!bootstrap.ok) {
  fail(
    'Creating database roles failed. If you changed passwords in .env after the first setup, reset the local volume with `pnpm db:reset` (this deletes local data).',
  );
}

console.log('\nLocal environment ready. Next steps:\n  pnpm db:migrate\n  pnpm dev\n');
