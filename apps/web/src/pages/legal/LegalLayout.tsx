import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Wordmark } from '../../components/shell/Brand.tsx';
import { ThemeMenu } from '../../components/shell/ThemeMenu.tsx';

export interface LegalSection {
  id: string;
  title: string;
  body: ReactNode;
}

const PAGES = [
  ['/privacy', 'Privacy Policy'],
  ['/terms', 'Terms of Service'],
] as const;

export function LegalDate({ iso }: { iso: string }) {
  const text = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(iso));
  return <time dateTime={iso}>{text}</time>;
}

/** The shared frame of the two public policy pages: readable without signing in. */
export function LegalLayout({
  path,
  title,
  summary,
  effective,
  updated,
  sections,
}: {
  path: (typeof PAGES)[number][0];
  title: string;
  summary: ReactNode;
  effective: string;
  updated: string;
  sections: LegalSection[];
}) {
  const [wide] = useState(() => window.matchMedia('(min-width: 60.01rem)').matches);

  // The page arrives by script, so the browser cannot place a linked section (or the top) by itself.
  useEffect(() => {
    document.title = `${title} · ColdOutbox`;
    const target = document.getElementById(window.location.hash.slice(1));
    if (target) target.scrollIntoView({ behavior: 'instant' });
    else window.scrollTo({ top: 0, behavior: 'instant' });
  }, [title]);

  return (
    <div className="legal">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="lp-nav">
        <div className="lp-wrap lp-nav__inner">
          <Wordmark to="/" />
          <div className="lp-nav__actions legal__actions">
            <ThemeMenu align="end" />
            <Link to="/sign-in" className="btn btn--secondary">
              Sign in
            </Link>
          </div>
        </div>
      </header>

      <main id="main" className="lp-wrap" tabIndex={-1}>
        <div className="legal__head">
          <nav className="legal__switch" aria-label="Policies">
            {PAGES.map(([to, label]) => (
              <Link key={to} to={to} aria-current={to === path ? 'page' : undefined}>
                {label}
              </Link>
            ))}
          </nav>
          <h1>{title}</h1>
          <div className="legal__summary">{summary}</div>
          <p className="legal__dates">
            <span>
              Effective <LegalDate iso={effective} />
            </span>
            <span>
              Last updated <LegalDate iso={updated} />
            </span>
          </p>
        </div>

        <div className="legal__body">
          <nav className="legal__toc" aria-label="On this page">
            <details open={wide}>
              <summary>On this page</summary>
              <ol>
                {sections.map((s) => (
                  <li key={s.id}>
                    <a href={`#${s.id}`}>{s.title}</a>
                  </li>
                ))}
              </ol>
            </details>
          </nav>
          <article className="legal__article">
            {sections.map((s, i) => (
              <section key={s.id} id={s.id} aria-labelledby={`${s.id}-title`}>
                <h2 id={`${s.id}-title`}>
                  <span className="legal__num">{i + 1}.</span> {s.title}
                </h2>
                {s.body}
              </section>
            ))}
          </article>
        </div>
      </main>

      <footer className="legal__foot">
        <div className="lp-wrap legal__foot-inner">
          <p>ColdOutbox is open-source software under the MIT licence.</p>
          <nav className="legal__foot-links" aria-label="Footer">
            <Link to="/">Home</Link>
            {PAGES.map(([to, label]) => (
              <Link key={to} to={to}>
                {label}
              </Link>
            ))}
            <a href="https://github.com/Abhishek8229/ColdOutbox" rel="noopener noreferrer">
              Source code
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
