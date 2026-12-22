import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { Permission } from '@coldoutbox/core';
import { useWorkspaceOutlet } from '../components/AppShell.tsx';
import { useDocumentTitle } from '../components/common.tsx';
import { ArrowRightIcon, InfoIcon, LockIcon, SendUpIcon, SparklesIcon } from '../components/icons.ts';

/**
 * AI Overview: ask questions about this workspace in plain language. The
 * answering service does not exist yet, so this screen is an honest preview:
 * a question stays in this browser tab, nothing is sent to a model and no
 * answer is made up. Each suggested question points to the screen that holds
 * the recorded answer today. When the service arrives it will be read-only:
 * it can never plan, launch or send, change who may be contacted, change a
 * setting or spend credits.
 */
interface Suggestion {
  question: string;
  where: string;
  path: string;
  permission: Permission;
}
const SUGGESTIONS: Suggestion[] = [
  {
    question: 'How many emails have I sent this week?',
    where: 'Mailbox activity in Results',
    path: 'results',
    permission: 'results.view',
  },
  {
    question: 'How many people replied?',
    where: 'Human replies in Results',
    path: 'results',
    permission: 'results.view',
  },
  {
    question: 'Which campaign received the most positive responses?',
    where: 'Positive responses per campaign in Results',
    path: 'results',
    permission: 'results.view',
  },
  {
    question: 'Which mailboxes require attention?',
    where: 'Mailboxes',
    path: 'mailboxes',
    permission: 'mailboxes.view',
  },
  {
    question: 'How many follow-ups are pending?',
    where: 'Each campaign’s sending page',
    path: 'campaigns',
    permission: 'campaigns.view',
  },
  { question: 'Who asked not to be contacted?', where: 'Protection', path: 'protection', permission: 'leads.view' },
];

interface Turn {
  id: number;
  question: string;
  match: Suggestion | undefined;
}

export function AiOverviewPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`AI Overview · ${workspace.name}`);
  const [text, setText] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const inputId = useId();
  const counter = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  const allowed = SUGGESTIONS.filter((s) => workspace.permissions.includes(s.permission));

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
        <span className="ai-overview__badge">
          <SparklesIcon aria-hidden /> Preview
        </span>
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
          maxLength={500}
          placeholder="For example: which campaign had the most replies last month?"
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
          <button type="submit" className="btn btn--primary btn--icon" aria-label="Ask" disabled={!text.trim()}>
            <SendUpIcon aria-hidden />
          </button>
        </div>
      </form>

      {turns.length > 0 ? (
        <section className="ai-thread" aria-label="Your questions" aria-live="polite">
          {turns.map((turn) => (
            <article key={turn.id} className="ai-turn">
              <p className="ai-turn__question">{turn.question}</p>
              <div className="ai-turn__answer">
                <p className="ai-turn__status">
                  <InfoIcon aria-hidden /> AI Overview is not connected yet
                </p>
                <p>
                  No answer was generated and your question was not sent anywhere. It stays in this tab until you leave.
                </p>
                {turn.match ? (
                  <Link className="btn btn--secondary btn--small" to={`/w/${workspace.id}/${turn.match.path}`}>
                    See it in {turn.match.where} <ArrowRightIcon aria-hidden />
                  </Link>
                ) : null}
              </div>
            </article>
          ))}
          <div ref={end} />
        </section>
      ) : null}

      <section className="ai-suggest" aria-labelledby={`${inputId}-try`}>
        <h2 id={`${inputId}-try`} className="ai-suggest__title">
          Try a question
        </h2>
        <ul className="ai-suggest__grid">
          {allowed.map((s) => (
            <li key={s.question}>
              <button
                type="button"
                className="ai-suggest__card"
                onClick={() => {
                  ask(s.question);
                }}
              >
                <span className="ai-suggest__q">{s.question}</span>
                <span className="ai-suggest__where">Today: {s.where}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
