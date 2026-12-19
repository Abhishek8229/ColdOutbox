import { spawnSync, type SpawnSyncOptions } from 'node:child_process';

/**
 * Run pnpm without a shell. When a script is started by pnpm, npm_execpath
 * points at the running pnpm (a native executable or a JavaScript entry point),
 * so arguments are passed directly and never interpreted by a shell.
 */
export function runPnpm(args: readonly string[], options: SpawnSyncOptions) {
  const execPath = process.env.npm_execpath;
  if (!execPath) throw new Error('Run this script through pnpm, for example `pnpm verify`.');
  const [command, prefix] = /\.(c|m)?js$/i.test(execPath) ? [process.execPath, [execPath]] : [execPath, []];
  return spawnSync(command, [...prefix, ...args], options);
}
