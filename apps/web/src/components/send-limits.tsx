import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { CSSProperties } from 'react';
import type { Allowance } from '@coldoutbox/contracts';
import { CAPACITY_TEXT, type CapacityState } from '@coldoutbox/core';
import { setReportingTimeZone } from '../api.ts';
import { errorText } from './common.tsx';
import { workspaceKey } from './workspace.ts';
import { n } from './leads.tsx';

/** Shared pieces of the Global Limits and Sending Activity pages. */

export const limitsKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'global-limits'] as const;
export const activityKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'send-activity'] as const;

/** "in 3 h 20 min", "in 12 min", "in under a minute". */
export function untilText(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const minutes = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000));
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return `in ${String(minutes)} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `in ${String(h)} h${m > 0 ? ` ${String(m)} min` : ''}`;
}

export function timeIn(zone: string, iso: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', timeZone: zone }).format(
    new Date(iso),
  );
}

export function dateIn(zone: string, iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: zone,
  }).format(new Date(iso));
}

/** A local date (YYYY-MM-DD) as "Mon 12 Jan". */
export function dayText(date: string): string {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

const TONE: Record<CapacityState, 'ok' | 'warn' | 'down' | 'muted'> = {
  normal: 'ok',
  near: 'warn',
  reached: 'down',
  paused: 'muted',
};

/** A compact rolling-allowance bar: the fill, the numbers and a status word (never colour alone). */
export function CapacityBar({
  allowance,
  label,
  compact = false,
}: {
  allowance: Allowance;
  label: string;
  compact?: boolean;
}) {
  const share = allowance.limit > 0 ? Math.min(1, allowance.used / allowance.limit) : 1;
  return (
    <div className="cap" data-state={allowance.state} data-compact={compact || undefined}>
      <span
        className="cap__track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={allowance.limit}
        aria-valuenow={Math.min(allowance.used, allowance.limit)}
        aria-valuetext={`${n(allowance.used)} of ${n(allowance.limit)} used in the last 24 hours, ${n(allowance.remaining)} left`}
      >
        <span className="cap__fill" style={{ '--share': String(share) } as CSSProperties} />
      </span>
      {compact ? null : (
        <span className="cap__text">
          <span className="num">
            {n(allowance.used)} / {n(allowance.limit)}
          </span>
          <CapacityBadge state={allowance.state} />
        </span>
      )}
    </div>
  );
}

export function CapacityBadge({ state }: { state: CapacityState }) {
  if (state === 'normal') return null;
  return (
    <span className="badge" data-tone={TONE[state]}>
      {CAPACITY_TEXT[state]}
    </span>
  );
}

export const TYPE_TEXT = {
  initial: 'Initial email',
  follow_up_1: 'Follow-up 1',
  follow_up_2: 'Follow-up 2',
  reply: 'Manual reply',
  placement_test: 'Inbox test',
  manual: 'Manual email',
} as const;

/** The browser's IANA time zone, or null when it cannot be read. */
export function browserTimeZone(): string | null {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone || null;
  } catch {
    return null;
  }
}

/**
 * First-time setup of the reporting zone: while nobody has chosen one, offer the browser's zone.
 * Nothing is saved until a person chooses; a saved choice is never replaced or offered again.
 */
export function ZoneSuggestion({
  workspaceId,
  chosen,
  canEdit,
}: {
  workspaceId: string;
  chosen: boolean;
  canEdit: boolean;
}) {
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (zone: string) => setReportingTimeZone(workspaceId, zone),
    onSuccess: () => client.invalidateQueries({ queryKey: workspaceKey(workspaceId) }),
  });
  const browser = browserTimeZone();
  if (chosen || !canEdit || !browser || browser === 'UTC' || browser === 'Etc/UTC') return null;
  return (
    <div className="notice zone-suggest" role="status">
      <p>
        Your browser is set to <strong>{browser}</strong>. Use it to count calendar days (“sent today”)? Until you
        choose, Sending Activity uses UTC. Sending limits and campaign schedules are not affected.
      </p>
      {save.isError ? <p className="notice notice--error">{errorText(save.error)}</p> : null}
      <div className="actions">
        <button
          type="button"
          className="btn btn--ghost btn--small"
          disabled={save.isPending}
          onClick={() => {
            save.mutate('UTC');
          }}
        >
          Keep UTC
        </button>
        <button
          type="button"
          className="btn btn--primary btn--small"
          disabled={save.isPending}
          onClick={() => {
            save.mutate(browser);
          }}
        >
          Use {browser}
        </button>
      </div>
    </div>
  );
}
