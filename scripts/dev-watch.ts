/**
 * `pnpm dev` launcher for the API and worker. Runs the entry point and
 * restarts it when a source file really changes (see lib/dev-watch.ts for why
 * this replaces `node --watch`).
 *
 *   node ../../scripts/dev-watch.ts src/main.ts
 *
 * Run from the package directory. Watches ./src and every workspace package's
 * src folder. A restart asks the process to stop through its IPC shutdown
 * message, so it closes its connections cleanly; after 10 s it is killed.
 * A crash is reported and waits for the next edit, like `node --watch`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { isRealChange, isWatchedFile, type FileState } from './lib/dev-watch.ts';

const entry = process.argv[2];
if (!entry) {
  console.error('Usage: node scripts/dev-watch.ts <entry>');
  process.exit(2);
}

const cwd = process.cwd();
const root = resolve(import.meta.dirname, '..');
const packages = join(root, 'packages');
const sourceDirs = [
  resolve(cwd, 'src'),
  ...readdirSync(packages)
    .map((name) => join(packages, name, 'src'))
    .filter((dir) => existsSync(dir)),
];

const known = new Map<string, FileState | undefined>();
function stateOf(path: string): FileState | undefined {
  try {
    const stats = statSync(path);
    return stats.isFile() ? { mtimeMs: stats.mtimeMs, size: stats.size } : undefined;
  } catch {
    return undefined;
  }
}
function scan(dir: string): void {
  for (const item of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const path = join(item.parentPath, item.name);
    if (item.isFile() && isWatchedFile(path)) known.set(path, stateOf(path));
  }
}
for (const dir of sourceDirs) scan(dir);

let child: ChildProcess | null = null;
let stopping = false;

function start(): void {
  child = spawn(process.execPath, ['--env-file-if-exists=../../.env', '--conditions=@coldoutbox/source', entry ?? ''], {
    cwd,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
  const current = child;
  current.on('exit', (code, signal) => {
    if (child !== current) return;
    child = null;
    if (stopping) process.exit(code ?? 0);
    // A planned restart, not a crash.
    if (restarting) return;
    console.error(`[dev-watch] ${entry ?? ''} exited (${String(code ?? signal)}). Waiting for a file change.`);
  });
}

function stopChild(): Promise<void> {
  const current = child;
  if (!current || current.exitCode !== null) return Promise.resolve();
  return new Promise((done) => {
    const timer = setTimeout(() => current.kill('SIGKILL'), 10_000);
    current.once('exit', () => {
      clearTimeout(timer);
      done();
    });
    if (current.connected) current.send({ type: 'coldoutbox:shutdown' });
    else current.kill('SIGTERM');
  });
}

let pending: NodeJS.Timeout | undefined;
let restarting = false;
function scheduleRestart(changed: string): void {
  clearTimeout(pending);
  pending = setTimeout(() => {
    if (restarting) return;
    restarting = true;
    console.log(`[dev-watch] ${changed} changed, restarting`);
    void stopChild().then(() => {
      child = null;
      restarting = false;
      start();
    });
  }, 200);
}

for (const dir of sourceDirs) {
  watch(dir, { recursive: true }, (_event, name) => {
    if (!name) return;
    const path = join(dir, name);
    if (!isWatchedFile(path)) return;
    const after = stateOf(path);
    // Ignore events that only reflect a read (Windows reports last-access updates).
    if (!isRealChange(known.get(path), after)) return;
    known.set(path, after);
    scheduleRestart(path);
  });
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopping = true;
    clearTimeout(pending);
    if (child) void stopChild().then(() => process.exit(0));
    else process.exit(0);
  });
}

start();
