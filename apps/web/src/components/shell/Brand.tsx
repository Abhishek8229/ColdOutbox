import { Link } from 'react-router';

/** The ColdOutbox mark: an envelope on a cobalt key, cut on two corners like every Cobalt panel. */
export function Mark({ size = 22 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path d="M7 1h24v24l-6 6H1V7z" className="mark__key" />
      <path d="M8 11h16v11H8z" className="mark__line" />
      <path d="M8 11l8 6.5 8-6.5" className="mark__line" />
    </svg>
  );
}

export function Wordmark({
  to = '/',
  compact = false,
  label = 'ColdOutbox home',
}: {
  to?: string;
  compact?: boolean;
  label?: string;
}) {
  return (
    <Link to={to} className="brand" aria-label={label}>
      <Mark />
      {compact ? null : <span className="brand__name">ColdOutbox</span>}
    </Link>
  );
}
