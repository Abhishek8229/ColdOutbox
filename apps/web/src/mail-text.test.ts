import { describe, expect, it } from 'vitest';
import { CONNECT_RESULT_TEXT, ago, isConnectResult } from './mail-text.ts';

describe('mailbox connection results', () => {
  it('accepts only known results, never inherited object keys from a crafted link', () => {
    expect(isConnectResult('connected')).toBe(true);
    for (const value of ['constructor', 'toString', '__proto__', 'hasOwnProperty', '', null]) {
      expect(isConnectResult(value)).toBe(false);
    }
    expect(Object.values(CONNECT_RESULT_TEXT).every((r) => r.text.length > 20)).toBe(true);
  });

  it('describes recent times in words', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    expect(ago('2026-12-21T11:59:50Z', now)).toBe('just now');
    expect(ago('2026-12-21T11:50:00Z', now)).toMatch(/10 minutes ago/);
  });
});
