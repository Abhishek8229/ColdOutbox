import { describe, expect, it } from 'vitest';
import { operationRefusal } from '@coldoutbox/core';
import { GUARDED_ROUTES, WindowCounter, guardedRoute } from './limits.ts';

describe('per-workspace operation limits', () => {
  it('counts each key separately and opens again when the window ends', () => {
    let now = 0;
    const counter = new WindowCounter({ now: () => now });
    const rule = { max: 2, windowMs: 60_000 };
    expect(counter.take('exports:a', rule).allowed).toBe(true);
    expect(counter.take('exports:a', rule).allowed).toBe(true);
    const refused = counter.take('exports:a', rule);
    expect(refused).toEqual({ allowed: false, retryAfterSeconds: 60 });
    // Another workspace and another operation keep their own allowance.
    expect(counter.take('exports:b', rule).allowed).toBe(true);
    expect(counter.take('imports:a', rule).allowed).toBe(true);
    expect(counter.wouldAllow('exports:a', rule)).toBe(false);
    now = 60_000;
    expect(counter.wouldAllow('exports:a', rule)).toBe(true);
    expect(counter.take('exports:a', rule).allowed).toBe(true);
  });

  it('stays bounded when flooded with new keys', () => {
    const counter = new WindowCounter({ maxKeys: 100 });
    const rule = { max: 1, windowMs: 60_000 };
    for (let i = 0; i < 1_000; i += 1) counter.take(`k${String(i)}`, rule);
    expect((counter as unknown as { windows: Map<string, unknown> }).windows.size).toBeLessThanOrEqual(100);
  });

  it('guards only changes, never the emergency stop, opt-outs or resolving uncertain messages', () => {
    expect(guardedRoute('POST', '/api/v1/workspaces/:workspaceId/imports')?.limit).toBe('imports');
    expect(guardedRoute('POST', '/api/v1/workspaces/:workspaceId/sending/stop')).toBeNull();
    expect(guardedRoute('POST', '/api/v1/workspaces/:workspaceId/sending/intents/:intentId/resolve')).toBeNull();
    expect(guardedRoute('POST', '/api/v1/workspaces/:workspaceId/leads/:leadId/do-not-contact')).toBeNull();
    expect(guardedRoute('POST', '/api/v1/workspaces/:workspaceId/mailboxes/:mailboxId/disconnect')).toBeNull();
    expect(guardedRoute('GET', '/api/v1/workspaces/:workspaceId/imports')).toBeNull();
    const categories = new Set(Object.values(GUARDED_ROUTES).map((g) => g.category));
    expect([...categories].sort()).toEqual(['growth', 'outbound', 'spending']);
  });
});

describe('installation holds and quarantine', () => {
  it('pauses outbound and spending during a hold, everything listed during a quarantine', () => {
    const none = { hold: null, quarantined: false };
    for (const c of ['outbound', 'spending', 'growth'] as const) expect(operationRefusal(c, none)).toBeNull();
    const maintenance = { hold: 'maintenance' as const, quarantined: false };
    expect(operationRefusal('outbound', maintenance)?.code).toBe('installation_maintenance');
    expect(operationRefusal('spending', { hold: 'recovery', quarantined: false })?.status).toBe(503);
    expect(operationRefusal('growth', maintenance)).toBeNull();
    const quarantined = operationRefusal('growth', { hold: null, quarantined: true }, 'abuse@coldoutbox.example.com');
    expect(quarantined).toMatchObject({ code: 'workspace_quarantined', status: 423 });
    expect(quarantined?.message).toContain('abuse@coldoutbox.example.com');
  });
});
