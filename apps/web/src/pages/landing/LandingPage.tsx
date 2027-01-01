import { useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { AsciiField, type Lane } from '../../components/ascii/AsciiField.tsx';
import { Wordmark } from '../../components/shell/Brand.tsx';
import { ThemeMenu } from '../../components/shell/ThemeMenu.tsx';
import { ArrowRightIcon, CheckIcon, PauseIcon, PlayIcon } from '../../components/icons.ts';
import { ProductPreview } from './ProductPreview.tsx';
import { AsciiWordmark } from './AsciiWordmark.tsx';

/**
 * The public page: what ColdOutbox is, shown with the product itself. Every
 * claim here is a rule the product enforces; nothing is a metric, a customer
 * or a promise about delivery.
 */
const LANES: Lane[] = [
  { y: 0.2, token: 'email,first_name,company', speed: 0.9 },
  { y: 0.33, token: '{"subject":"Platform roles"}', speed: 1.15 },
  { y: 0.46, token: 'priya.shah@cedar.example.com', speed: 0.8 },
  { y: 0.59, token: 'Re: Platform roles', speed: 1.05 },
  { y: 0.72, token: '"unsubscribe":true', speed: 0.95, alert: true },
  { y: 0.85, token: 'status=unknown', speed: 0.7 },
];

const OUTCOMES: { event: string; text: string; tone?: 'alert' | 'held' }[] = [
  { event: 'lead.imported', text: 'Checked, nothing scheduled' },
  { event: 'draft.approved', text: 'By a person, exact version' },
  { event: 'send.accepted', text: 'Handed to your provider' },
  { event: 'reply.received', text: 'Follow-ups cancelled' },
  { event: 'optout.recorded', text: 'Blocked in every campaign', tone: 'alert' },
  { event: 'outcome.unknown', text: 'Held, never resent', tone: 'held' },
];

const RULES: [string, string, boolean?][] = [
  ['Open and click tracking', 'Never. Plain text and direct links.'],
  ['Automatic replies', 'Never. A person writes and sends every reply.'],
  ['Warm-up or fake engagement', 'Never.'],
  ['Opt-outs', 'Kept across campaigns, mailboxes, deletes and imports.', true],
  ['A send with an unknown outcome', 'Held for you. Never retried blindly.'],
  ['Emergency stop', 'One action stops new sending in the workspace.'],
  ['Signing in with Google', 'Gives no access to your mail.'],
  ['Other workspaces', 'Cannot read, export or spend from yours.'],
];

const STEPS: [string, string, string][] = [
  ['01', 'Connect inboxes', 'Google Workspace or Microsoft 365, with separate permissions to read and to send.'],
  ['02', 'Load leads', 'CSV or Excel. Match columns, review repeats and exclusions.'],
  ['03', 'Launch a campaign', 'Approve the exact drafts. Review the checks. Confirm the count.'],
];

function useTitle() {
  useEffect(() => {
    document.title = 'ColdOutbox: cold email made simple';
  }, []);
}

function Mapping() {
  // Both panes share one row grid, so each connector joins row i to row j with one elbow.
  const left = ['email', 'first_name', 'company', 'title', 'city'];
  const leftValues = ['priya.shah@cedar.example.com', 'Priya', 'Demo Cedar', 'Recruiter', 'Bengaluru'];
  const joins: [number, number][] = [
    [0, 0],
    [1, 2],
    [2, 3],
  ];
  const ROW = 30;
  return (
    <div className="mapping graphite cut">
      <div className="mapping__bar">
        <span className="mapping__file">leads.csv</span>
        <span className="mapping__arrow" aria-hidden="true">
          row 1
        </span>
        <span className="mapping__file">Initial email, as Priya will read it</span>
      </div>
      <div className="mapping__grid">
        <ol className="mapping__pane" aria-label="The spreadsheet row">
          {left.map((key, i) => (
            <li key={key} data-joined={joins.some(([a]) => a === i) || undefined}>
              <span className="mapping__key">{key}</span>
              <span className="mapping__value">{leftValues[i]}</span>
            </li>
          ))}
        </ol>
        <svg
          className="mapping__lines"
          viewBox={`0 0 100 ${String(ROW * 5)}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {joins.map(([a, b]) => {
            const y1 = a * ROW + ROW / 2;
            const y2 = b * ROW + ROW / 2;
            return (
              <path key={`${String(a)}-${String(b)}`} d={`M0 ${String(y1)} H50 V${String(y2)} H100`} pathLength={1} />
            );
          })}
        </svg>
        <ol className="mapping__pane mapping__pane--mail" aria-label="The rendered email">
          <li data-joined="">
            <span className="mapping__key">to</span>
            <span className="mapping__value">priya.shah@cedar.example.com</span>
          </li>
          <li>
            <span className="mapping__key">subject</span>
            <span className="mapping__value">Platform roles at Demo Cedar</span>
          </li>
          <li data-joined="">
            <span className="mapping__value">
              Hi <mark>Priya</mark>,
            </span>
          </li>
          <li data-joined="">
            <span className="mapping__value">
              I saw <mark>Demo Cedar</mark> is growing its platform team.
            </span>
          </li>
          <li>
            <span className="mapping__value mapping__value--faint">Would you be open to a short call?</span>
          </li>
        </ol>
      </div>
    </div>
  );
}

function Planner() {
  const [contacts, setContacts] = useState(1200);
  const [followUps, setFollowUps] = useState<0 | 1 | 2>(1);
  const id = useId();
  const emails = contacts * (1 + followUps);
  const cells = 50;
  // The meter shows the share of the most a campaign could send (two follow-ups).
  const filled = Math.round(((1 + followUps) / 3) * cells);
  const format = useMemo(() => new Intl.NumberFormat('en'), []);
  return (
    <div className="planner cut">
      <div className="planner__controls">
        <div className="field">
          <label htmlFor={`${id}-contacts`}>Eligible contacts</label>
          <input
            id={`${id}-contacts`}
            className="input input--mono"
            type="number"
            inputMode="numeric"
            min={0}
            max={25000}
            step={100}
            value={contacts}
            onChange={(e) => {
              const v = Math.max(0, Math.min(25000, Math.round(Number(e.target.value) || 0)));
              setContacts(v);
            }}
          />
        </div>
        <fieldset className="field">
          <legend>Follow-ups</legend>
          <div className="segmented">
            {([0, 1, 2] as const).map((v) => (
              <label key={v}>
                <input
                  type="radio"
                  name={`${id}-fu`}
                  checked={followUps === v}
                  onChange={() => {
                    setFollowUps(v);
                  }}
                />
                {v === 0 ? 'None' : String(v)}
              </label>
            ))}
          </div>
        </fieldset>
      </div>
      <p className="planner__figure num" aria-live="polite">
        {format.format(emails)}
      </p>
      <p className="planner__label">emails at most, before exclusions. A reply, bounce or opt-out cancels the rest.</p>
      <div className="planner__meter" aria-hidden="true">
        {Array.from({ length: cells }, (_, i) => (
          <span key={i} data-on={i < filled || undefined}>
            {i < filled ? '|' : '.'}
          </span>
        ))}
      </div>
    </div>
  );
}

export function LandingPage() {
  useTitle();
  const quiet = useMemo(() => ({ x0: 0.08, x1: 0.46, y0: 0.22, y1: 0.8 }), []);
  // The background moves for longer than five seconds, so it gets a pause control (WCAG 2.2.2). Under reduced motion it is
  // already one still frame.
  const moving = useMemo(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches, []);
  const [still, setStill] = useState(false);
  return (
    <div className="landing">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="lp-nav">
        <div className="lp-wrap lp-nav__inner">
          <Wordmark to="/" />
          <nav className="lp-nav__links" aria-label="Page sections">
            <a href="#product">Product</a>
            <a href="#how">How it works</a>
            <a href="#safety">Safety</a>
            <a href="#pricing">Pricing</a>
          </nav>
          <div className="lp-nav__actions">
            <ThemeMenu align="end" className="lp-nav__theme" />
            <Link to="/sign-in" className="btn btn--secondary">
              Sign in
            </Link>
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1}>
        <section className="lp-hero" aria-labelledby="hero-title">
          <AsciiField lanes={LANES} line={0.6} quiet={quiet} paused={still} className="lp-hero__field" />
          {moving ? (
            <button
              type="button"
              className="btn btn--ghost btn--small lp-hero__pause"
              aria-pressed={still}
              onClick={() => {
                setStill((s) => !s);
              }}
            >
              {still ? <PlayIcon aria-hidden /> : <PauseIcon aria-hidden />}
              Pause background
            </button>
          ) : null}
          <div className="lp-wrap lp-hero__inner">
            <div className="lp-hero__copy">
              <h1 id="hero-title">Cold email made simple.</h1>
              <p className="lp-hero__lead">Built for inboxes. Almost free.</p>
              <div className="lp-hero__actions">
                <Link to="/sign-in" className="btn btn--primary btn--large">
                  Start free with Google
                </Link>
                <a href="#product" className="btn btn--secondary btn--large">
                  See the product
                </a>
              </div>
              <p className="lp-hero__note">Manual use is free. No card, no AI needed.</p>
            </div>
            <div className="lp-ledger">
              <p className="lp-ledger__title" id="outcomes-title">
                What happens to each message
              </p>
              <ol className="lp-outcomes" aria-labelledby="outcomes-title">
                {OUTCOMES.map((o) => (
                  <li key={o.event} data-tone={o.tone}>
                    <span className="lp-outcomes__event">{o.event}</span>
                    <span className="lp-outcomes__text">{o.text}</span>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </section>

        <section id="product" className="lp-section" aria-labelledby="product-title">
          <div className="lp-wrap">
            <div className="lp-head">
              <h2 id="product-title">One workspace for the whole job</h2>
              <p>Leads, campaigns, approvals and replies, with the stop button always in reach.</p>
            </div>
            <ProductPreview />
          </div>
        </section>

        <section id="how" className="lp-section" aria-labelledby="how-title">
          <div className="lp-wrap">
            <div className="lp-head">
              <h2 id="how-title">Three steps, in your control</h2>
              <p>
                Importing schedules nothing. After you approve and confirm, mail goes out from your own mailboxes within
                daily limits, and replies come back to one inbox.
              </p>
            </div>
            <ol className="ruler">
              {STEPS.map(([num, title, text]) => (
                <li key={num} className="ruler__step">
                  <span className="ruler__num">{num}</span>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ol>
            <Mapping />
          </div>
        </section>

        <section id="safety" className="lp-section" aria-labelledby="safety-title">
          <div className="lp-wrap lp-split">
            <div className="lp-head lp-head--stack">
              <h2 id="safety-title">Rules the product keeps</h2>
              <p>Enforced on the server for every message, including yours.</p>
            </div>
            <table className="lp-rules">
              <thead>
                <tr>
                  <th scope="col">Practice</th>
                  <th scope="col">ColdOutbox</th>
                </tr>
              </thead>
              <tbody>
                {RULES.map(([what, rule, highlight]) => (
                  <tr key={what} data-highlight={highlight || undefined}>
                    <th scope="row">{what}</th>
                    <td>{rule}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="pricing" className="lp-section lp-section--paper" aria-labelledby="pricing-title">
          <div className="lp-wrap lp-split">
            <div className="lp-price">
              <h2 id="pricing-title">Free by hand. Bring your own AI tool.</h2>
              <ul className="lp-price__list">
                <li>
                  <CheckIcon aria-hidden />
                  <span>
                    <strong>Manual writing, approvals and sending:</strong> free, with your own mailboxes.
                  </span>
                </li>
                <li>
                  <CheckIcon aria-hidden />
                  <span>
                    <strong>Your own AI tool:</strong> copy a prepared prompt into it and import the answer. Free in
                    ColdOutbox.
                  </span>
                </li>
                <li>
                  <CheckIcon aria-hidden />
                  <span>
                    <strong>Built-in AI and payments:</strong> not offered on the hosted service. ColdOutbox takes no
                    payment.
                  </span>
                </li>
              </ul>
              <p className="lp-price__fine">
                You provide Google Workspace or Microsoft 365 mailboxes and, if you host it yourself, a server. Email
                only people you have permission to email, and follow Google’s and Microsoft’s rules.
              </p>
            </div>
            <Planner />
          </div>
        </section>

        <section className="lp-cta" aria-labelledby="cta-title">
          <div className="lp-wrap lp-cta__inner">
            <h2 id="cta-title">Your contacts. Your mailboxes. Your approval.</h2>
            <Link to="/sign-in" className="btn btn--primary btn--large">
              Start free with Google <ArrowRightIcon aria-hidden />
            </Link>
          </div>
        </section>
      </main>

      <footer className="lp-foot">
        <div className="lp-wrap lp-foot__inner">
          <div className="lp-foot__brand">
            <Wordmark to="/" />
            <p>Open source and self-hostable. No tracking pixels, no rewritten links.</p>
          </div>
          <nav className="lp-foot__links" aria-label="Footer">
            <Link to="/sign-in">Sign in</Link>
            <Link to="/privacy">Privacy Policy</Link>
            <Link to="/terms">Terms of Service</Link>
            <a href="https://github.com/Abhishek8229/ColdOutbox" rel="noopener noreferrer">
              Source code
            </a>
            <a href="https://github.com/Abhishek8229/ColdOutbox/blob/main/SECURITY.md" rel="noopener noreferrer">
              Security
            </a>
          </nav>
        </div>
        <AsciiWordmark />
      </footer>
    </div>
  );
}
