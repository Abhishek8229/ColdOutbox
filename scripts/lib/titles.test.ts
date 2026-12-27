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

  it('requires Conventional Commit subjects and skips merges', () => {
    expect(
      subjectProblems([
        'feat(compose): add manual email drafting and scheduling',
        'ci: improve workflow naming and validation',
        'Merge PR #16: anything',
      ]),
    ).toEqual([]);
    expect(subjectProblems(['Add things'])[0]).toMatch(/Conventional Commits/);
    expect(subjectProblems(['feat(Compose): add x'])[0]).toMatch(/Conventional Commits/);
    expect(subjectProblems(['fix: updates'])[0]).toMatch(/too vague/);
    expect(subjectProblems([`docs: ${'x'.repeat(70)}`])[0]).toMatch(/characters/);
  });
});
