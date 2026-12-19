import { useEffect, type ReactNode } from 'react';
import { ApiError } from '../api.ts';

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

export function errorText(error: unknown, fallback = 'Something went wrong. Try again.'): string {
  return error instanceof ApiError ? error.message : fallback;
}

/** An error with a retry button and, when the server gave one, the request ID for support. */
export function ErrorNotice({
  error,
  onRetry,
  children,
}: {
  error: unknown;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  const requestId = error instanceof ApiError ? error.requestId : null;
  return (
    <div className="notice notice--error" role="alert">
      <p>{children ?? errorText(error)}</p>
      {requestId ? <p className="readout">Request {requestId}</p> : null}
      {onRetry ? (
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
