import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import type {
  ConversationDetail,
  ConversationMessage,
  ConversationPage,
  ConversationSummary,
  MatchReview,
} from '@coldoutbox/contracts';
import {
  getConversation,
  getConversations,
  getInboxSenders,
  getMatchReviews,
  resolveMatchReview,
  type InboxFilter,
} from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import {
  ErrorNotice,
  LeadAvatar,
  SkeletonRows,
  errorText,
  formatDateTime,
  useDocumentTitle,
} from '../components/common.tsx';
import { BackIcon, InboxIcon, LinkIcon, MailCheckIcon, UnplugIcon } from '../components/icons.ts';
import { AUTO_KIND_LABELS } from '@coldoutbox/core';
import { Badge, n, plural } from '../components/leads.tsx';
import { ConversationActions } from '../components/conversation-actions.tsx';
import { ReplyLabelControl, useConversationLabels } from '../components/reply-labels.tsx';
import { FOLDER_LABEL, STATUS_LABEL, ago, providerLabel } from '../mail-text.ts';

export const inboxKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'inbox'] as const;

function filterFrom(params: URLSearchParams): InboxFilter {
  return {
    ...(params.get('mailbox') ? { mailbox: params.get('mailbox') ?? '' } : {}),
    ...(params.get('sender') ? { sender: params.get('sender') ?? '' } : {}),
    ...(params.get('q') ? { q: params.get('q') ?? '' } : {}),
    ...(params.get('unread') === '1' ? { unread: true } : {}),
  };
}

/** The other side of a conversation: its leads by name, or the latest correspondent. */
function counterpartOf(c: ConversationSummary): string {
  const lead = c.leads[0];
  if (lead)
    return c.leads.length > 1
      ? `${lead.name ?? lead.email} and ${String(c.leads.length - 1)} more`
      : (lead.name ?? lead.email);
  return c.participants[0] ?? 'Unknown';
}

/** The conversations, newest first. Also the list of the Warm-up Inbox. */
export function ConversationList({
  conversations,
  selected,
  hrefFor,
}: {
  conversations: ConversationSummary[];
  selected: string | null;
  hrefFor: (conversationId: string) => string;
}) {
  return (
    <ul className="conversation-list" aria-label="Conversations">
      {conversations.map((c) => {
        const who = counterpartOf(c);
        return (
          <li key={c.id}>
            <Link
              className="conversation"
              aria-current={c.id === selected ? 'true' : undefined}
              data-unread={c.unreadCount > 0 || undefined}
              to={hrefFor(c.id)}
            >
              <LeadAvatar name={who} />
              <span className="conversation__text">
                <span className="conversation__top">
                  <span className="conversation__who">{who}</span>
                  <time
                    className="conversation__when"
                    dateTime={c.lastMessageAt}
                    title={formatDateTime(c.lastMessageAt)}
                  >
                    {ago(c.lastMessageAt)}
                  </time>
                </span>
                <span className="conversation__subject">
                  {c.unreadCount > 0 ? (
                    <span className="conversation__unread">
                      <span className="visually-hidden">{n(c.unreadCount)} unread: </span>
                    </span>
                  ) : null}
                  <span className="conversation__subject-text">{c.subject || '(no subject)'}</span>
                </span>
                {c.preview ? <span className="conversation__preview">{c.preview}</span> : null}
                <span className="conversation__meta">
                  {c.mailbox.email}, {plural(c.messageCount, 'message')}
                </span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The unified inbox (1.51): work conversations with leads from every mailbox
 * the person may read, newest first. Read-only. Message text arrives as
 * plain text and is shown as text; nothing in a message is ever loaded.
 */
function Folder({
  active,
  label,
  count,
  icon,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <li>
      <button type="button" className="folder" aria-pressed={active} onClick={onClick}>
        {icon}
        <span className="folder__label">{label}</span>
        {count > 0 ? <span className="folder__count">{n(count)}</span> : null}
      </button>
    </li>
  );
}

export function InboxPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Inbox · ${workspace.name}`);
  const [params, setParams] = useSearchParams();
  const filter = filterFrom(params);
  const selected = params.get('c');
  const showReviews = params.get('view') === 'reviews';
  const searchId = useId();
  const senderId = useId();
  const unreadId = useId();
  const [search, setSearch] = useState(filter.q ?? '');
  // Mirrors the URL at once; the router applies the new URL in a transition.
  const urlUnread = filter.unread ?? false;
  const [unread, setUnread] = useState({ url: urlUnread, value: urlUnread });
  if (unread.url !== urlUnread) setUnread({ url: urlUnread, value: urlUnread });
  const unreadOnly = unread.value;
  const setUnreadOnly = (value: boolean) => {
    setUnread({ url: urlUnread, value });
  };
  const threadRef = useRef<HTMLElement>(null);

  // The router applies a new URL in a transition, so several quick changes (clear, then pick a
  // sender) must build on the latest URL asked for, not on the one rendered last.
  const latest = useRef(params);
  useEffect(() => {
    latest.current = params;
  }, [params]);
  const navigateTo = (next: URLSearchParams) => {
    latest.current = next;
    setParams(next);
  };
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(latest.current);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'c') next.delete('c');
    navigateTo(next);
  };
  const list = useInfiniteQuery({
    queryKey: [...inboxKey(workspace.id), 'list', filter],
    queryFn: ({ pageParam }) => getConversations(workspace.id, filter, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ConversationPage) => last.nextCursor ?? undefined,
    // Keep the filters and the current list on screen while another filter loads.
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });
  const readableIds = list.data?.pages[0]?.readableMailboxes.map((m) => m.id);
  useForgetRevokedMail(workspace.id, readableIds, selected, () => {
    setParam('c', null);
  });
  const senders = useQuery({
    queryKey: [...inboxKey(workspace.id), 'senders'],
    queryFn: () => getInboxSenders(workspace.id),
  });

  useEffect(() => {
    if (selected) threadRef.current?.focus();
  }, [selected]);

  const first = list.data?.pages[0];
  const conversations = list.data?.pages.flatMap((p) => p.conversations) ?? [];
  const filtered = Boolean(filter.mailbox ?? filter.sender ?? filter.q ?? filter.unread);
  const attention = (first?.readableMailboxes ?? []).filter((m) => m.status !== 'connected');
  const partial = (first?.readableMailboxes ?? []).filter((m) => m.status === 'connected' && m.coverage !== 'complete');

  const submitSearch = (event: SyntheticEvent) => {
    event.preventDefault();
    setParam('q', search.trim() || null);
  };

  const readable = first?.readableMailboxes ?? [];
  const listTitle = showReviews
    ? 'Possible matches'
    : filter.q
      ? 'Search results'
      : filter.mailbox
        ? (readable.find((m) => m.id === filter.mailbox)?.email ?? 'Mailbox')
        : filter.sender
          ? filter.sender
          : unreadOnly
            ? 'Unread'
            : 'All conversations';
  if (list.isPending) return <SkeletonRows rows={6} label="Loading conversations" />;
  if (list.isError) return <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />;
  if (first && first.readableMailboxes.length === 0) {
    // Keep the inbox's shape so it is clear what appears here once a mailbox can be read.
    return (
      <div className="mailroom mailroom--empty">
        <h1 className="visually-hidden">Inbox</h1>
        <nav className="mailroom__folders" aria-label="Inbox folders">
          <p className="mailroom__heading">Inbox</p>
          <ul className="folder-list">
            <li>
              <span className="folder" aria-disabled="true">
                <InboxIcon aria-hidden />
                <span className="folder__label">All conversations</span>
              </span>
            </li>
          </ul>
          <p className="mailroom__heading">Mailboxes</p>
          <p className="mailroom__fine mailroom__fine--inline">None you can read</p>
        </nav>
        <section className="mailroom__list" aria-label="Conversations">
          <div className="mailroom__empty">
            <p>Conversations with your leads appear here.</p>
          </div>
        </section>
        <section className="mailroom__read" aria-labelledby="no-readable">
          <div className="mailroom__idle">
            <span className="mailroom__idle-icon" aria-hidden="true">
              <UnplugIcon />
            </span>
            <h2 id="no-readable" className="mailroom__idle-title">
              No mailbox you can read yet
            </h2>
            <p className="faint">
              {first.hiddenMailboxes > 0
                ? `This workspace has ${plural(first.hiddenMailboxes, 'mailbox', 'mailboxes')}, but nobody has given you access to read them. Ask the person who connected them.`
                : 'Connect a work mailbox first. Only conversations with your leads appear here.'}
            </p>
            <Link className="btn btn--primary" to={`/w/${workspace.id}/mailboxes`}>
              Go to Mailboxes
            </Link>
          </div>
        </section>
      </div>
    );
  }
  if (!first) return null;

  return (
    <div className={`mailroom${selected ? ' mailroom--reading' : ''}`}>
      <h1 className="visually-hidden">Inbox</h1>
      <nav className="mailroom__folders" aria-label="Inbox folders">
        <p className="mailroom__heading">Inbox</p>
        <ul className="folder-list">
          <Folder
            active={!filtered && !showReviews}
            label="All conversations"
            count={first.counts.conversations}
            icon={<InboxIcon aria-hidden />}
            onClick={() => {
              setSearch('');
              navigateTo(new URLSearchParams());
            }}
          />
          <Folder
            active={unreadOnly && !filter.mailbox && !filter.sender && !filter.q}
            label="Unread"
            count={first.counts.unread}
            icon={<MailCheckIcon aria-hidden />}
            onClick={() => {
              setUnreadOnly(true);
              const next = new URLSearchParams();
              next.set('unread', '1');
              navigateTo(next);
            }}
          />
          {first.counts.openReviews > 0 ? (
            <li>
              <button
                type="button"
                className="folder"
                aria-pressed={showReviews}
                onClick={() => {
                  setParam('view', showReviews ? null : 'reviews');
                }}
              >
                <LinkIcon aria-hidden />
                <span className="folder__label">Possible matches ({n(first.counts.openReviews)})</span>
              </button>
            </li>
          ) : null}
        </ul>
        <p className="mailroom__heading">Mailboxes</p>
        <ul className="folder-list">
          {readable.map((m) => (
            <li key={m.id}>
              <button
                type="button"
                className="folder"
                aria-pressed={filter.mailbox === m.id}
                data-tip={m.email}
                data-tip-sub={STATUS_LABEL[m.status]}
                data-tip-side="right"
                onClick={() => {
                  setParam('mailbox', filter.mailbox === m.id ? null : m.id);
                }}
              >
                <span className="folder__dot" data-status={m.status} aria-hidden="true" />
                <span className="folder__label">{m.email}</span>
                {m.status !== 'connected' ? <span className="visually-hidden"> ({STATUS_LABEL[m.status]})</span> : null}
              </button>
            </li>
          ))}
        </ul>
        <div className="field mailroom__sender">
          <label htmlFor={senderId}>Sender or recipient</label>
          <select
            id={senderId}
            className="select select--compact select--field"
            value={filter.sender ?? ''}
            onChange={(e) => {
              setParam('sender', e.target.value || null);
            }}
          >
            <option value="">Everyone</option>
            {(senders.data?.senders ?? []).map((s) => (
              <option key={s.address} value={s.address}>
                {s.address} ({n(s.conversations)})
              </option>
            ))}
          </select>
        </div>
        <p className="mailroom__summary" aria-label="Inbox summary">
          {plural(first.counts.conversations, 'conversation')}, {n(first.counts.unread)} unread
          {first.counts.openReviews > 0
            ? `, ${plural(first.counts.openReviews, 'possible match', 'possible matches')}`
            : ''}
        </p>
        {first.hiddenMailboxes > 0 ? (
          <p className="mailroom__fine">
            {plural(first.hiddenMailboxes, 'mailbox', 'mailboxes')} not shown: you have no message access.
          </p>
        ) : null}
      </nav>

      <section className="mailroom__list" aria-labelledby="conversations-title">
        <h2 id="conversations-title" className="visually-hidden">
          Conversations
        </h2>
        <form className="mailroom__search" onSubmit={submitSearch} role="search" aria-label="Filter conversations">
          <div className="toolbar__search">
            <label htmlFor={searchId} className="visually-hidden">
              Search subject, address or lead
            </label>
            <input
              id={searchId}
              className="input"
              type="search"
              placeholder="Search subject, address or lead"
              value={search}
              maxLength={200}
              onChange={(e) => {
                setSearch(e.target.value);
              }}
            />
          </div>
          <button type="submit" className="btn btn--secondary btn--small">
            Search
          </button>
        </form>
        <div className="mailroom__filters">
          <p className="mailroom__listtitle">
            {listTitle}
            <span className="mailroom__listcount">
              {n(conversations.length)}
              {list.hasNextPage ? '+' : ''}
            </span>
          </p>
          <label className="check" htmlFor={unreadId}>
            <input
              id={unreadId}
              type="checkbox"
              checked={unreadOnly}
              onChange={(e) => {
                setUnreadOnly(e.target.checked);
                setParam('unread', e.target.checked ? '1' : null);
              }}
            />
            Unread only
          </label>
          {filtered ? (
            <button
              type="button"
              className="btn btn--ghost btn--small"
              onClick={() => {
                setSearch('');
                navigateTo(new URLSearchParams());
              }}
            >
              Clear filters
            </button>
          ) : null}
        </div>
        {attention.length > 0 ? (
          <div className="notice notice--warn" role="status">
            <p>
              {attention.map((m) => `${m.email} (${STATUS_LABEL[m.status].toLowerCase()})`).join(', ')}: newer mail is
              not shown until {attention.length === 1 ? 'it is' : 'they are'} reconnected.{' '}
              <Link to={`/w/${workspace.id}/mailboxes`}>Open Mailboxes</Link>
            </p>
          </div>
        ) : null}
        {partial.length > 0 ? (
          <div className="notice" role="status">
            <p>Still checking {partial.map((m) => m.email).join(', ')}. More conversations may appear.</p>
          </div>
        ) : null}
        {showReviews ? <ReviewList workspaceId={workspace.id} /> : null}
        {conversations.length === 0 ? (
          <div className="mailroom__empty">
            <p>
              {filtered
                ? 'No conversation matches these filters.'
                : 'No conversations with leads yet. They appear here after the next sync finds one.'}
            </p>
          </div>
        ) : (
          <ConversationList
            conversations={conversations}
            selected={selected}
            hrefFor={(id) => {
              const next = new URLSearchParams(params);
              next.set('c', id);
              return `?${next.toString()}`;
            }}
          />
        )}
        {list.hasNextPage ? (
          <button
            type="button"
            className="btn btn--secondary btn--small mailroom__more"
            aria-busy={list.isFetchingNextPage}
            onClick={() => {
              if (!list.isFetchingNextPage) void list.fetchNextPage();
            }}
          >
            {list.isFetchingNextPage ? 'Loading…' : 'Show older conversations'}
          </button>
        ) : null}
      </section>

      <section ref={threadRef} tabIndex={-1} className="mailroom__read" aria-label="Conversation">
        {selected ? (
          <Thread
            workspaceId={workspace.id}
            conversationId={selected}
            onBack={() => {
              setParam('c', null);
            }}
          />
        ) : (
          <div className="mailroom__idle">
            <pre className="mailroom__art" aria-hidden="true">
              {IDLE_ART}
            </pre>
            <p className="mailroom__idle-title">Select a conversation</p>
            <p className="faint">
              Replies cancel the follow-ups still waiting for that person. You write and send every answer yourself.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * When a mailbox can no longer be read (access removed or disconnected), everything already fetched from it is
 * dropped at once: the open conversation, its reply details and labels, and the sender list. The server already
 * refuses new reads; this stops the screen from keeping what it read before.
 */
export function useForgetRevokedMail(
  workspaceId: string,
  readableIds: string[] | undefined,
  selected: string | null,
  close: () => void,
) {
  const client = useQueryClient();
  const seen = useRef(new Set<string>());
  const state = useRef({ selected, close });
  useEffect(() => {
    state.current = { selected, close };
  });
  const key = readableIds?.slice().sort().join(',');
  useEffect(() => {
    if (key === undefined) return;
    const now = new Set(key.split(',').filter(Boolean));
    const lost = [...seen.current].some((id) => !now.has(id));
    seen.current = now;
    if (!lost) return;
    const open = state.current.selected;
    const mailbox = open
      ? client.getQueryData<ConversationDetail>([...inboxKey(workspaceId), 'conversation', open])?.conversation.mailbox
      : undefined;
    // The open conversation is closed unless it is known to belong to a mailbox that is still readable.
    if (open && !(mailbox && now.has(mailbox.id))) state.current.close();
    for (const prefix of [
      [...inboxKey(workspaceId), 'conversation'],
      [...inboxKey(workspaceId), 'reviews'],
      [...workspaceKey(workspaceId), 'outbound'],
      [...inboxKey(workspaceId), 'labels'],
    ])
      client.removeQueries({ queryKey: prefix, type: 'inactive' });
    void client.resetQueries({ queryKey: [...inboxKey(workspaceId), 'conversation'] });
    void client.resetQueries({ queryKey: [...workspaceKey(workspaceId), 'outbound'] });
    void client.invalidateQueries({ queryKey: [...inboxKey(workspaceId), 'senders'] });
  }, [key, client, workspaceId]);
}

const IDLE_ART = String.raw`  .-----------------------.
  |\                     /|
  | \     . : = + :     / |
  |  \  :=+*#%@%#*+=:  /  |
  |   '-------::------'   |
  '-----------------------'`;
export function Thread({
  workspaceId,
  conversationId,
  onBack,
  warmup = false,
}: {
  workspaceId: string;
  conversationId: string;
  onBack: () => void;
  /** A reply to a warm-up test: no reply labels, AI suggestions or interested handoff. */
  warmup?: boolean;
}) {
  const detail = useQuery({
    queryKey: [...inboxKey(workspaceId), 'conversation', conversationId],
    queryFn: () => getConversation(workspaceId, conversationId),
  });
  const titleId = useId();
  const labels = useConversationLabels(workspaceId, conversationId, !warmup);
  return (
    <article className="thread" aria-labelledby={titleId}>
      <button type="button" className="btn btn--ghost btn--small thread__back" onClick={onBack}>
        <BackIcon aria-hidden />
        Back to conversations
      </button>
      {detail.isPending ? (
        <SkeletonRows rows={4} label="Loading the conversation" />
      ) : detail.isError ? (
        <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />
      ) : (
        <>
          <header className="thread__head">
            <h2 id={titleId} className="thread__title">
              {detail.data.conversation.subject || '(no subject)'}
            </h2>
            <p className="faint">
              In mailbox <span className="cell-mono">{detail.data.conversation.mailbox.email}</span> (
              {providerLabel(detail.data.conversation.mailbox.provider)}),{' '}
              {plural(detail.data.conversation.messageCount, 'message')}
            </p>
            {detail.data.conversation.leads.length > 0 ? (
              <p className="badges">
                {detail.data.conversation.leads.map((l) => (
                  <Link key={l.id} className="tag tag--list" to={`/w/${workspaceId}/leads?lead=${l.id}`}>
                    Lead: {l.name ?? l.email}
                  </Link>
                ))}
              </p>
            ) : null}
          </header>
          {detail.data.olderHidden > 0 ? (
            <p className="notice">
              {plural(detail.data.olderHidden, 'older message')} of this long conversation{' '}
              {detail.data.olderHidden === 1 ? 'is' : 'are'} not shown here. Open the mailbox to read the beginning.
            </p>
          ) : null}
          <ol className="thread__messages" aria-label="Messages, oldest first">
            {detail.data.messages.map((m) => (
              <MessageItem key={m.id} message={m}>
                {labels.data && m.direction === 'inbound' && !m.autoKind ? (
                  <ReplyLabelControl
                    workspaceId={workspaceId}
                    conversationId={conversationId}
                    messageId={m.id}
                    labels={labels.data}
                  />
                ) : null}
              </MessageItem>
            ))}
          </ol>
          {labels.data && labels.data.messages.length > 0 && labels.data.suggestions.reason ? (
            <p className="faint">{labels.data.suggestions.reason}</p>
          ) : null}
          <ConversationActions workspaceId={workspaceId} conversationId={conversationId} warmup={warmup} />
        </>
      )}
    </article>
  );
}

function MessageItem({ message: m, children }: { message: ConversationMessage; children?: ReactNode }) {
  return (
    <li className="message" data-direction={m.direction}>
      <div className="message__head">
        <LeadAvatar name={m.from?.name ?? m.from?.address ?? '?'} size="sm" />
        <p className="message__from">
          {m.from ? (
            <>
              <strong>{m.from.name ?? m.from.address}</strong>{' '}
              {m.from.name ? <span className="faint">{m.from.address}</span> : null}
            </>
          ) : (
            <strong>Unknown sender</strong>
          )}
          {m.direction === 'outbound' ? <span className="visually-hidden"> (sent from this mailbox)</span> : null}
        </p>
        <time className="faint" dateTime={m.receivedAt}>
          {formatDateTime(m.receivedAt)}
        </time>
      </div>
      <p className="faint message__to">
        To {m.to.join(', ') || 'nobody listed'}
        {m.cc.length > 0 ? `, Cc ${m.cc.join(', ')}` : ''}
      </p>
      <p className="badges">
        {m.direction === 'outbound' ? <Badge tone="info">Sent</Badge> : null}
        {m.unread ? <Badge tone="warn">Unread</Badge> : null}
        {m.folder !== 'inbox' && m.folder !== 'sent' ? (
          <Badge tone="muted">{FOLDER_LABEL[m.folder] ?? m.folder}</Badge>
        ) : null}
        {m.removed ? <Badge tone="muted">No longer in the mailbox</Badge> : null}
        {m.autoKind ? (
          <Badge
            tone={m.autoKind === 'delivery_report' ? 'down' : 'info'}
            title="Automated. Not counted as a human reply."
          >
            {AUTO_KIND_LABELS[m.autoKind]}
          </Badge>
        ) : null}
      </p>
      {m.body !== null ? (
        // Plain text only: React escapes it, and nothing in it is a link, image or markup.
        <div className="message__body">{m.body}</div>
      ) : (
        <p className="faint">
          {m.bodyState === 'pending'
            ? 'The text arrives with the next sync.'
            : m.bodyState === 'unreadable'
              ? 'The text cannot be read with this server’s keys. Reconnecting the mailbox fetches it again.'
              : 'No text was kept for this message.'}
        </p>
      )}
      {m.bodyTruncated ? <p className="faint">Long message: only the beginning was kept.</p> : null}
      {children}
    </li>
  );
}

/** Messages linked only by subject, held for a person to decide. Never matched automatically. */
function ReviewList({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const reviews = useQuery({
    queryKey: [...inboxKey(workspaceId), 'reviews'],
    queryFn: () => getMatchReviews(workspaceId),
  });
  const resolve = useMutation({
    mutationFn: ({ review, decision }: { review: MatchReview; decision: 'link' | 'dismiss' }) =>
      resolveMatchReview(workspaceId, review.id, decision),
    onSuccess: () => client.invalidateQueries({ queryKey: inboxKey(workspaceId) }),
  });
  return (
    <section className="card" aria-labelledby="reviews-title">
      <h2 id="reviews-title" className="card__title">
        Possible matches
      </h2>
      <p className="faint">
        These messages share a subject with a lead conversation and come from the lead’s domain, but nothing else links
        them. ColdOutbox kept only the sender, subject and date. Link one to show it with the lead, or say it is not
        related to delete those details.
      </p>
      {reviews.isPending ? (
        <SkeletonRows rows={2} label="Loading possible matches" />
      ) : reviews.isError ? (
        <ErrorNotice error={reviews.error} onRetry={() => void reviews.refetch()} />
      ) : reviews.data.reviews.length === 0 ? (
        <p>Nothing to review.</p>
      ) : (
        <ul className="plain-list review-list" aria-label="Possible matches">
          {reviews.data.reviews.map((r) => (
            <li key={r.id} className="review">
              <p>
                <strong>{r.subject || '(no subject)'}</strong> from{' '}
                <span className="cell-mono">{r.from?.address ?? 'unknown sender'}</span>{' '}
                <span className="faint">
                  · {formatDateTime(r.receivedAt)} · {r.mailbox.email}
                </span>
              </p>
              <p className="faint">
                Might belong with “{r.candidate.subject}” with{' '}
                {r.candidate.leads.map((l) => l.name ?? l.email).join(', ') || 'a lead'}.
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  aria-busy={resolve.isPending}
                  onClick={() => {
                    if (!resolve.isPending) resolve.mutate({ review: r, decision: 'link' });
                  }}
                >
                  Link to the lead
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--small"
                  aria-busy={resolve.isPending}
                  onClick={() => {
                    if (!resolve.isPending) resolve.mutate({ review: r, decision: 'dismiss' });
                  }}
                >
                  Not related
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {resolve.isError ? (
        <p className="mailbox__problem" role="alert">
          {errorText(resolve.error)}
        </p>
      ) : null}
    </section>
  );
}
