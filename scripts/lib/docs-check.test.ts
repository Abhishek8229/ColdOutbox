import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectAnchors,
  extractLinks,
  isExternal,
  parseScopeRegister,
  slugify,
  validateScopeRegister,
} from './docs-check.ts';

const expected = { confirmed: 72, postponed: 6, rejected: 32 };
const prd = readFileSync(resolve(import.meta.dirname, '../../PRD.md'), 'utf8');

describe('slugify and anchors', () => {
  it('matches GitHub heading anchors', () => {
    expect(slugify('Build sequence')).toBe('build-sequence');
    expect(slugify('AI and credits')).toBe('ai-and-credits');
    expect(slugify('5. Feature register and acceptance checks')).toBe('5-feature-register-and-acceptance-checks');
    expect(slugify('Identity and boundaries between customers')).toBe('identity-and-boundaries-between-customers');
  });

  it('numbers duplicate headings and ignores fenced code', () => {
    const anchors = collectAnchors('# Setup\n## Setup\n```\n# Not a heading\n```\n');
    expect([...anchors]).toEqual(['setup', 'setup-1']);
  });
});

describe('extractLinks', () => {
  it('finds inline links but not code spans or fences', () => {
    const links = extractLinks('See [a](A.md#x) and `[b](B.md)`.\n```\n[c](C.md)\n```\n[d](https://e.com)');
    expect(links.map((l) => l.target)).toEqual(['A.md#x', 'https://e.com']);
    expect(isExternal('https://e.com')).toBe(true);
    expect(isExternal('A.md')).toBe(false);
  });
});

describe('PRD scope register', () => {
  it('holds exactly 72 confirmed, 6 postponed and 32 rejected IDs with Postmaster last', () => {
    const register = parseScopeRegister(prd);
    expect(validateScopeRegister(register, expected)).toEqual([]);
    expect(register.confirmed.get('2.06')).toBe('S10');
    expect(register.confirmed.get('1.57')).toBe('S01');
  });

  it('detects a feature that is both confirmed and rejected', () => {
    const tampered = prd.replace('| 2.15, 2.16 |', '| 2.15, 2.16, 1.15 |');
    const problems = validateScopeRegister(parseScopeRegister(tampered), expected);
    expect(problems.join('\n')).toMatch(/1\.15 is both confirmed and excluded/);
  });

  it('detects a dropped confirmed row', () => {
    const tampered = prd
      .split('\n')
      .filter((line) => !line.startsWith('| 1.07 |'))
      .join('\n');
    expect(validateScopeRegister(parseScopeRegister(tampered), expected).join('\n')).toMatch(/Expected 72 confirmed/);
  });

  it('detects Postmaster moved out of the last stage', () => {
    const tampered = prd.replace(/(\| 2\.06 \|.*\| )S10( \|)/, '$1S09$2');
    expect(validateScopeRegister(parseScopeRegister(tampered), expected).join('\n')).toMatch(/must be the last stage/);
  });
});
