import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate } from 'react-router';
import type { Permission } from '@coldoutbox/core';
import { useAiOffered } from '../components/ai-offered.ts';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { SkeletonRows, useDocumentTitle } from '../components/common.tsx';
import {
  ArrowRightIcon,
  BanIcon,
  ClockIcon,
  InfoIcon,
  LockIcon,
  MailCheckIcon,
  MailboxIcon,
  ReplyIcon,
  SendUpIcon,
  ThumbsUpIcon,
} from '../components/icons.ts';

/**
 * AI Overview: ask questions about this workspace in plain language. The
 * answering service does not exist yet, so this screen is an honest preview:
 * a question stays in this browser tab, nothing is sent to a model and no
 * answer is made up. Each suggested question points to the screen that holds
 * the recorded answer today. When the service arrives it will be read-only:
 * it can never plan, launch or send, change who may be contacted, change a
 * setting or spend credits.
 */
const MAX_LENGTH = 500;

interface Suggestion {
  question: string;
  where: string;
  path: string;
  permission: Permission;
  icon: ReactNode;
  /** The metric tone the answer belongs to, so the card matches Results. */
  tone: 'accepted' | 'replied' | 'positive' | 'optout' | 'neutral';
}
const SUGGESTIONS: Suggestion[] = [
  {
    question: 'How many emails have I sent this week?',
    where: 'Mailbox activity in Results',
    path: 'results',
    permission: 'results.view',
    icon: <MailCheckIcon aria-hidden />,
    tone: 'accepted',
  },
  {
    question: 'How many people replied?',
    where: 'Human replies in Results',
    path: 'results',
    permission: 'results.view',
    icon: <ReplyIcon aria-hidden />,
    tone: 'replied',
  },
  {
    question: 'Which campaign received the most positive responses?',
    where: 'Positive responses per campaign in Results',
    path: 'results',
    permission: 'results.view',
    icon: <ThumbsUpIcon aria-hidden />,
    tone: 'positive',
  },
  {
    question: 'Which mailboxes require attention?',
    where: 'Mailboxes',
    path: 'mailboxes',
    permission: 'mailboxes.view',
    icon: <MailboxIcon aria-hidden />,
    tone: 'neutral',
  },
  {
    question: 'How many follow-ups are pending?',
    where: 'Each campaign’s sending page',
    path: 'campaigns',
    permission: 'campaigns.view',
    icon: <ClockIcon aria-hidden />,
    tone: 'neutral',
  },
  {
    question: 'Who asked not to be contacted?',
    where: 'Protection',
    path: 'protection',
    permission: 'leads.view',
    icon: <BanIcon aria-hidden />,
    tone: 'optout',
  },
];

interface Turn {
  id: number;
  question: string;
  match: Suggestion | undefined;
}

/** Reachable only while the server offers built-in AI; otherwise it leads to the workspace home. */
export function AiOverviewPage() {
  const { workspace } = useWorkspaceOutlet();
  const offered = useAiOffered(workspace);
  if (offered === null) return <SkeletonRows rows={4} label="Loading" />;
  return offered ? <Overview /> : <Navigate to={`/w/${workspace.id}`} replace />;
}

function Overview() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`AI Overview · ${workspace.name}`);
  const [text, setText] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const inputId = useId();
  const counter = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  const allowed = SUGGESTIONS.filter((s) => workspace.permissions.includes(s.permission));
  const base = `/w/${workspace.id}`;

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest' });
  }, [turns.length]);

  const ask = (question: string) => {
    const q = question.trim();
    if (!q) return;
    counter.current += 1;
    const match = allowed.find((s) => s.question.toLowerCase() === q.toLowerCase());
    setTurns((t) => [...t, { id: counter.current, question: q, match }].slice(-6));
    setText('');
  };

  return (
    <div className="ai-overview">
      <header className="ai-overview__head">
        <p className="ai-overview__status">
          <span className="ai-overview__dot" aria-hidden="true" />
          Answers are not available. Each question links to the screen with the recorded figure.
        </p>
        <h1>What do you want to know?</h1>
        <p className="ai-overview__lead">
          Ask about your campaigns, replies and mailboxes. Answers will come only from what ColdOutbox recorded.
        </p>
      </header>

      <form
        className="ask"
        onSubmit={(e) => {
          e.preventDefault();
          ask(text);
        }}
      >
        <label htmlFor={inputId} className="visually-hidden">
          Your question
        </label>
        <textarea
          id={inputId}
          className="ask__input"
          rows={3}
          maxLength={MAX_LENGTH}
          placeholder="For example: which campaign had the most replies last month?"
          aria-describedby={`${inputId}-hint`}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            // Enter while composing text (Chinese, Japanese, Korean input) confirms the characters, not the question.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              ask(text);
            }
          }}
        />
        <div className="ask__bar">
          <span className="ask__note">
            <LockIcon aria-hidden /> Read-only. It never plans, launches, sends, changes settings or spends credits.
          </span>
          <span className="ask__meta">
            <span id={`${inputId}-hint`} className="ask__hint">
              <kbd>Enter</kbd> to ask, <kbd>Shift</kbd> + <kbd>Enter</kbd> for a new line
            </span>
            <span className="ask__count num" data-near={text.length >= MAX_LENGTH - 50 || undefined} aria-hidden="true">
              {text.length}/{MAX_LENGTH}
            </span>
            <button
              type="submit"
              className="btn btn--primary btn--icon ask__send"
              aria-label="Ask"
              disabled={!text.trim()}
            >
              <SendUpIcon aria-hidden />
            </button>
          </span>
        </div>
      </form>

      {turns.length > 0 ? (
        <section className="ai-thread" aria-label="Your questions" aria-live="polite">
          {turns.map((turn) => (
            <article key={turn.id} className="ai-turn">
              <p className="ai-turn__question">{turn.question}</p>
              <div className="ai-turn__answer">
                <p className="ai-turn__status">
                  <InfoIcon aria-hidden /> AI Overview cannot answer questions
                </p>
                <p>
                  No answer was generated and your question was not sent anywhere. It stays in this tab until you leave.
                </p>
                {turn.match ? (
                  <Link className="btn btn--secondary btn--small" to={`${base}/${turn.match.path}`}>
                    See it in {turn.match.where} <ArrowRightIcon aria-hidden />
                  </Link>
                ) : null}
              </div>
            </article>
          ))}
          <div ref={end} />
        </section>
      ) : null}

      {allowed.length > 0 ? (
        <section className="ai-suggest" aria-labelledby={`${inputId}-try`}>
          <h2 id={`${inputId}-try`} className="ai-suggest__title">
            or try a question
          </h2>
          <ul className="ai-suggest__grid">
            {allowed.map((s) => (
              <li key={s.question} className="ai-suggest__card" data-tone={s.tone}>
                <button
                  type="button"
                  className="ai-suggest__ask"
                  onClick={() => {
                    ask(s.question);
                  }}
                >
                  <span className="ai-suggest__icon" aria-hidden="true">
                    {s.icon}
                  </span>
                  <span className="ai-suggest__q">{s.question}</span>
                </button>
                <Link className="ai-suggest__where" to={`${base}/${s.path}`}>
                  Today: {s.where}
                  <ArrowRightIcon aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
