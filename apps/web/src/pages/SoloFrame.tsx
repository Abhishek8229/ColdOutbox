import type { ReactNode } from 'react';
import { Wordmark } from '../components/shell/Brand.tsx';
import { ThemeMenu } from '../components/shell/ThemeMenu.tsx';

/**
 * The frame for the few screens outside a workspace (an invitation, no
 * workspace yet): the wordmark and the appearance menu on a bar, then one
 * centred panel.
 */
export function SoloFrame({
  children,
  labelledBy,
  tone,
}: {
  children: ReactNode;
  labelledBy?: string;
  /** A quieter panel for dead ends (an expired or invalid link). */
  tone?: 'quiet';
}) {
  return (
    <div className="solo">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="solo__bar">
        <Wordmark />
        <ThemeMenu align="end" />
      </header>
      <main id="main" className="solo__main" tabIndex={-1}>
        <section className="solo__panel" data-tone={tone} aria-labelledby={labelledBy}>
          {children}
        </section>
      </main>
    </div>
  );
}
