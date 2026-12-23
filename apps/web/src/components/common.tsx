import { useEffect, type ReactNode } from 'react';
import { describeError } from '../errors.ts';

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · ColdOutbox`;
  }, [title]);
}

/** A full-screen wait used while the session is checked. */
export function Splash({ label = 'Loading ColdOutbox' }: { label?: string }) {
  return (
    <div className="splash" role="status" aria-live="polite">
      <p className="wordmark">coldoutbox</p>
      <p className="splash__label">{label}…</p>
    </div>
  );
}

/** A plain-language explanation of any failure. Never a bare status code. */
export function errorText(error: unknown): string {
  return describeError(error).message;
}

/**
 * An error with its next step: a retry button when trying again can help, and
 * the request ID to quote when asking for help. Technical detail stays in the
 * server's logs under that ID.
 */
export function ErrorNotice({
  error,
  onRetry,
  children,
}: {
  error: unknown;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  const { message, retry, requestId } = describeError(error);
  return (
    <div className="notice notice--error" role="alert">
      <p>{children ?? message}</p>
      {requestId ? <p className="readout">Request ID {requestId}</p> : null}
      {onRetry && retry ? (
        <button type="button" className="btn btn--secondary" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

export function SkeletonRows({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <div className="skeleton-list" aria-busy="true">
      <p className="visually-hidden">{label}</p>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="skeleton skeleton--row" aria-hidden="true" />
      ))}
    </div>
  );
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const dateOnly = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export const formatDateTime = (iso: string): string => dateTime.format(new Date(iso));
export const formatDate = (iso: string): string => dateOnly.format(new Date(iso));

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = (parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '');
  return letters.toUpperCase() || '?';
}

/** A person's initials on a tint picked from their name, so a long table is easier to scan. */
export function LeadAvatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return (
    <span className="lead-avatar" data-tint={hash % 5} data-size={size} aria-hidden="true">
      {initials(name.includes('@') ? (name.split('@')[0] ?? name).replace(/[._-]+/g, ' ') : name)}
    </span>
  );
}
