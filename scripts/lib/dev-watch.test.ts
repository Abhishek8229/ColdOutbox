import { describe, expect, it } from 'vitest';
import { isRealChange, isWatchedFile } from './dev-watch.ts';

describe('dev watcher change detection', () => {
  it('ignores events that only reflect a read (same modification time and size)', () => {
    expect(isRealChange({ mtimeMs: 10, size: 5 }, { mtimeMs: 10, size: 5 })).toBe(false);
  });

  it('restarts for real edits, new files and deleted files', () => {
    expect(isRealChange({ mtimeMs: 10, size: 5 }, { mtimeMs: 11, size: 5 })).toBe(true);
    expect(isRealChange({ mtimeMs: 10, size: 5 }, { mtimeMs: 10, size: 6 })).toBe(true);
    expect(isRealChange(undefined, { mtimeMs: 10, size: 5 })).toBe(true);
    expect(isRealChange({ mtimeMs: 10, size: 5 }, undefined)).toBe(true);
    expect(isRealChange(undefined, undefined)).toBe(false);
  });

  it('watches sources only, never dependencies, builds or tests', () => {
    expect(isWatchedFile('D:/repo/apps/api/src/app.ts')).toBe(true);
    expect(isWatchedFile('D:\\repo\\packages\\db\\src\\schema.ts')).toBe(true);
    expect(isWatchedFile('D:/repo/node_modules/google-auth-library/build/src/auth/passthrough.js')).toBe(false);
    expect(isWatchedFile('D:\\repo\\packages\\db\\dist\\index.js')).toBe(false);
    expect(isWatchedFile('D:/repo/packages/core/src/core.test.ts')).toBe(false);
    expect(isWatchedFile('D:/repo/apps/api/src/notes.md')).toBe(false);
  });
});
