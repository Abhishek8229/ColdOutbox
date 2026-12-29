import { useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import type { ConversationPage } from '@coldoutbox/contracts';
import { getConversations } from '../../api.ts';
import { ConversationList, Thread, inboxKey, useForgetRevokedMail } from '../../pages/InboxPage.tsx';
import { ErrorNotice, SkeletonRows } from '../common.tsx';

const FILTER = { warmup: true } as const;

/** Replies to warm-up tests, with the same thread view and manual reply as the main Inbox. */
export function WarmupInbox({ workspaceId }: { workspaceId: string }) {
  const [params, setParams] = useSearchParams();
  const selected = params.get('c');
  const threadRef = useRef<HTMLElement>(null);
  const close = () => {
    setParams({ tab: 'inbox' });
  };
  const list = useInfiniteQuery({
    queryKey: [...inboxKey(workspaceId), 'list', FILTER],
    queryFn: ({ pageParam }) => getConversations(workspaceId, FILTER, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ConversationPage) => last.nextCursor ?? undefined,
    refetchInterval: 30_000,
  });
  useForgetRevokedMail(
    workspaceId,
    list.data?.pages[0]?.readableMailboxes.map((m) => m.id),
    selected,
    close,
  );
  useEffect(() => {
    if (selected) threadRef.current?.focus();
  }, [selected]);
  const conversations = list.data?.pages.flatMap((p) => p.conversations) ?? [];
  return (
    <div className="stack stack--tight">
      <p className="faint">
        Replies to your test messages. They never appear in the main Inbox or in campaign results. Your provider’s own
        inbox is unchanged, and nothing is answered automatically.
      </p>
      {list.isPending ? (
        <SkeletonRows rows={4} label="Loading warm-up replies" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : conversations.length === 0 && !selected ? (
        <p className="notice">
          {list.data.pages[0]?.readableMailboxes.length === 0
            ? 'You cannot read any mailbox yet. Ask the person who connected it for access.'
            : 'No replies to test messages yet. They appear here after a sync finds one.'}
        </p>
      ) : (
        <div className={`warmup-inbox${selected ? ' warmup-inbox--reading' : ''}`}>
          <section className="warmup-inbox__list" aria-label="Warm-up conversations">
            <ConversationList
              conversations={conversations}
              selected={selected}
              hrefFor={(id) => `?${new URLSearchParams({ tab: 'inbox', c: id }).toString()}`}
            />
            {list.hasNextPage ? (
              <button
                type="button"
                className="btn btn--secondary btn--small mailroom__more"
                disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {list.isFetchingNextPage ? 'Loading…' : 'Show older conversations'}
              </button>
            ) : null}
          </section>
          <section ref={threadRef} tabIndex={-1} className="warmup-inbox__read" aria-label="Conversation">
            {selected ? (
              <Thread key={selected} workspaceId={workspaceId} conversationId={selected} onBack={close} warmup />
            ) : (
              <p className="warmup-inbox__idle faint">Select a conversation.</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
