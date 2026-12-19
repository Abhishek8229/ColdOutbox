/**
 * Change detection for the development API and worker (`pnpm dev`).
 *
 * Node's own `--watch` restarts on any file-watcher event for any imported
 * file, including dependencies in node_modules. On Windows those events also
 * fire when a file is only read and its last-access time is updated. The first
 * request that lazily loads a dependency (Google's HTTP library on the first
 * sign-in) therefore restarted the API mid-request, and the Vite proxy
 * answered 502. Measured: a stale access time on google-auth-library's files
 * caused two restarts with `--watch`, and none with this watcher.
 *
 * This watcher only looks at source folders and restarts only when a file's
 * modification time or size really changed, or a file appeared or vanished.
 */

export interface FileState {
  mtimeMs: number;
  size: number;
}

/** True when a watcher event reflects a real edit rather than a read. */
export function isRealChange(before: FileState | undefined, after: FileState | undefined): boolean {
  if (before === undefined || after === undefined) return before !== after;
  return before.mtimeMs !== after.mtimeMs || before.size !== after.size;
}

const IGNORED = /(^|[\\/])(node_modules|dist|\.git|coverage)([\\/]|$)|\.(test|spec)\.tsx?$|~$|\.swp$/;

/** Files whose edits should restart the process: TypeScript, JavaScript, JSON and SQL sources. */
export function isWatchedFile(path: string): boolean {
  return !IGNORED.test(path) && /\.(ts|tsx|js|mjs|cjs|json|sql)$/.test(path);
}
