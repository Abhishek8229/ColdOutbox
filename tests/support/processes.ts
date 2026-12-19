/**
 * Helpers for starting ColdOutbox processes as real child processes and
 * stopping them the way an operator or supervisor would.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';

export const repoRoot = resolve(import.meta.dirname, '../..');

export interface StartedProcess {
  child: ChildProcess;
  output: () => string;
  /** Resolves with the exit code (or null when killed by a signal). */
  exited: Promise<number | null>;
}

export interface StartOptions {
  /** Path relative to the repository root, e.g. apps/worker/src/main.ts. */
  entry: string;
  env: Record<string, string>;
  /** Run TypeScript sources instead of built output. */
  source?: boolean;
}

export function startProcess(options: StartOptions): StartedProcess {
  const args = options.source ? ['--conditions=@coldoutbox/source', options.entry] : [options.entry];
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...options.env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  const exited = new Promise<number | null>((resolveExit) => {
    child.once('exit', (code) => {
      resolveExit(code);
    });
  });
  return { child, output: () => output, exited };
}

/** Wait for the `{ type: 'coldoutbox:ready' }` IPC message or fail with the process output. */
export function waitForReady(started: StartedProcess, timeoutMs = 30_000): Promise<Record<string, unknown>> {
  return new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Process did not become ready within ${String(timeoutMs)} ms.\n${started.output()}`));
    }, timeoutMs);
    started.child.on('message', (message: unknown) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        (message as { type?: unknown }).type === 'coldoutbox:ready'
      ) {
        clearTimeout(timer);
        resolveReady(message as Record<string, unknown>);
      }
    });
    void started.exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`Process exited with ${String(code)} before it was ready.\n${started.output()}`));
    });
  });
}

export type StopMethod = 'signal' | 'ipc';

/**
 * Request a graceful stop. "signal" sends SIGTERM where the platform delivers it
 * (Linux, macOS). Windows cannot deliver SIGTERM to a child process, so there the
 * request uses the portable IPC shutdown message instead.
 */
export function requestStop(started: StartedProcess, method: StopMethod): void {
  if (method === 'signal' && process.platform !== 'win32') started.child.kill('SIGTERM');
  else started.child.send({ type: 'coldoutbox:shutdown' });
}

/** Simulate a crash: the process is killed without any chance to clean up. */
export function crash(started: StartedProcess): void {
  started.child.kill('SIGKILL');
}

export async function waitFor<T>(
  check: () => Promise<T | undefined | null | false>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${String(timeoutMs)} ms waiting for ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
}
