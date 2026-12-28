import { describe, expect, it } from 'vitest';
import { MAX_TITLE_LENGTH, subjectProblems, titleProblems } from './titles.ts';

describe('titles', () => {
  it('accepts a concise single-line title and an empty one', () => {
    expect(titleProblems('Title', 'Expand campaign management and manual outreach')).toEqual([]);
    expect(titleProblems('Title', '')).toEqual([]);
    expect(titleProblems('Title', 'x'.repeat(MAX_TITLE_LENGTH))).toEqual([]);
  });

  it('refuses multi-line, padded and long titles', () => {
    expect(titleProblems('Title', 'Merge PR #16\n\nLong description')[0]).toMatch(/single line/);
    expect(titleProblems('Title', ' padded')[0]).toMatch(/spaces/);
    expect(titleProblems('Title', 'x'.repeat(MAX_TITLE_LENGTH + 1))[0]).toMatch(/73 characters/);
  });

  it('requires a scoped Conventional Commit subject of a listed type', () => {
    expect(subjectProblems(['feat(compose): add manual email drafting and scheduling'])).toEqual([]);
    expect(subjectProblems(['Add things'])[0]).toMatch(/Conventional Commits/);
    expect(subjectProblems(['ci: improve workflow naming'])[0]).toMatch(/Conventional Commits/);
    expect(subjectProblems(['perf(web): split chunks'])[0]).toMatch(/Conventional Commits/);
    expect(subjectProblems(['feat(Compose): add x'])[0]).toMatch(/Conventional Commits/);
    expect(subjectProblems(['fix(web): updates'])[0]).toMatch(/too vague/);
    expect(subjectProblems([`docs(readme): ${'x'.repeat(70)}`])[0]).toMatch(/characters/);
  });

  it('checks a wording that only looks like a merge', () => {
    // Real merge commits are left out by check-titles.ts (git log --no-merges).
    expect(subjectProblems(['Merge the sending fixes'])[0]).toMatch(/Conventional Commits/);
  });
});
