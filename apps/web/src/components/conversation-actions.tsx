import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { getConversationOutbound, markInterested, newOperationKey, sendReply } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { SkeletonRows, errorText, formatDateTime } from './common.tsx';
import { LockIcon } from './icons.ts';
import { Badge, plural } from './leads.tsx';

/**
 * Under a conversation: a manually written reply that a person reviews and
 * confirms (1.52), and the interested handoff (1.53), which opens this one
 * conversation in the provider's own interface for the person to forward by
 * hand. ColdOutbox never forwards, exports or creates a forwarding rule, and
 * never asks for the personal address.
 */
export function ConversationActions({
  workspaceId,
  conversationId,
  warmup = false,
}: {
  workspaceId: string;
  conversationId: string;
  /** A reply to a warm-up test: there is no lead, so no follow-ups and no interested handoff. */
  warmup?: boolean;
}) {
  const client = useQueryClient();
  const key = [...workspaceKey(workspaceId), 'outbound', conversationId] as const;
  const view = useQuery({
    queryKey: key,
    queryFn: () => getConversationOutbound(workspaceId, conversationId),
    refetchInterval: (q) =>
      q.state.data?.replies.some((r) => ['scheduled', 'submitting', 'accepted'].includes(r.status)) ? 5_000 : false,
  });
  const id = useId();
  const [text, setText] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [handoff, setHandoff] = useState(false);
  const [opKey, setOpKey] = useState(newOperationKey);
  const reply = useMutation({
    mutationFn: () => sendReply(workspaceId, conversationId, opKey, text),
    onSuccess: async () => {
      setConfirming(false);
      setText('');
      setOpKey(newOperationKey());
      await client.invalidateQueries({ queryKey: key });
    },
  });
  const interested = useMutation({
    mutationFn: () => markInterested(workspaceId, conversationId),
    onSuccess: (data) => {
      client.setQueryData(key, data);
    },
  });

  if (view.isPending) return <SkeletonRows rows={1} label="Loading reply options" />;
  if (view.isError) return <p className="notice notice--error">{errorText(view.error)}</p>;
  const v = view.data;

  return (
    <section className="thread__actions stack" aria-labelledby={`${id}-reply`}>
      <h3 id={`${id}-reply`} className="subhead">
        Reply
      </h3>
      {v.replies.length > 0 ? (
        <ul className="plain-list">
          {v.replies.map((r) => (
            <li key={r.id}>
              <Badge
                tone={r.status === 'sent' ? 'ok' : r.status === 'unknown' || r.status === 'failed' ? 'down' : 'info'}
              >
                {r.statusLabel}
              </Badge>{' '}
              <span className="faint">
                {formatDateTime(r.sentAt ?? r.createdAt)} · {r.preview}
              </span>
              {r.reasonText ? <span className="cell-sub">{r.reasonText}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {v.canReply ? (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) setConfirming(true);
          }}
        >
          <div className="composer__head">
            <p>
              <span className="faint">From</span> <span className="cell-mono">{v.sender}</span>
            </p>
            <p>
              <span className="faint">To</span> <span className="cell-mono">{v.recipient}</span>
            </p>
            <p className="composer__subject">
              <span className="faint">Subject</span> {v.subject}
            </p>
          </div>
          <div className="field composer__field">
            <label htmlFor={`${id}-text`} className="visually-hidden">
              Your reply
            </label>
            <textarea
              id={`${id}-text`}
              className="composer__text"
              rows={5}
              maxLength={10_000}
              placeholder="Write your reply"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
              }}
            />
          </div>
          <div className="composer__foot">
            <p className="faint">Plain text. The worker sends it after the same checks as every other message.</p>
            <button type="submit" className="btn btn--primary btn--small" disabled={!text.trim()}>
              Review reply
            </button>
          </div>
        </form>
      ) : (
        <ul className="reply-blockers" aria-label="Why a reply cannot be sent">
          {v.blockers.map((b) => (
            <li key={b}>
              <LockIcon aria-hidden />
              <span>{b}</span>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={confirming}
        title="Send this reply?"
        confirmLabel="Send reply"
        tone="primary"
        busy={reply.isPending}
        error={reply.isError ? errorText(reply.error) : null}
        onConfirm={() => {
          reply.mutate();
        }}
        onClose={() => {
          setConfirming(false);
        }}
      >
        <dl className="facts">
          <div>
            <dt>From</dt>
            <dd>{v.sender}</dd>
          </div>
          <div>
            <dt>To</dt>
            <dd>{v.recipient}</dd>
          </div>
          <div>
            <dt>Subject</dt>
            <dd>{v.subject}</dd>
          </div>
        </dl>
        <pre className="mail-body">{text}</pre>
        <p className="faint">
          It goes once, in this conversation.
          {warmup
            ? ''
            : ' Any automatic follow-ups still planned for this person are cancelled, because a person is handling the conversation now.'}
        </p>
      </ConfirmDialog>

      {warmup ? null : (
        <div className="handoff">
          <div className="handoff__text">
            <h3 className="subhead">Interested</h3>
            {v.handoff ? (
              <p className="notice notice--ok">
                Marked interested {formatDateTime(v.handoff.markedAt)}
                {v.handoff.markedBy ? ` by ${v.handoff.markedBy}` : ''}. {plural(v.handoff.messageCount, 'message')} in
                this conversation.
              </p>
            ) : (
              <p className="faint">
                Mark the person as interested to stop any automatic follow-ups and move this one conversation to your
                own mail by hand.
              </p>
            )}
          </div>
          {v.canHandoff ? (
            <div className="actions handoff__action">
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => {
                  setHandoff(true);
                }}
              >
                {v.handoff ? 'Open handoff steps' : 'Mark interested and hand off'}
              </button>
            </div>
          ) : null}
        </div>
      )}
      <ConfirmDialog
        open={handoff}
        title="Hand off this conversation"
        confirmLabel={v.handoff ? 'Done' : 'Mark interested'}
        tone="primary"
        busy={interested.isPending}
        error={interested.isError ? errorText(interested.error) : null}
        onConfirm={() => {
          if (v.handoff) setHandoff(false);
          else interested.mutate();
        }}
        onClose={() => {
          setHandoff(false);
        }}
      >
        <p>
          Exactly this conversation, {plural(v.messageCount, 'message')}, moves to your personal mail, and only when you
          forward it yourself. ColdOutbox does not forward anything, export the mailbox, create a forwarding rule or ask
          for your personal address.
        </p>
        <ol className="plain-list">
          <li>Confirm below. Automatic follow-ups to this person stop.</li>
          <li>
            {v.providerLink ? (
              <>
                Open the conversation in{' '}
                <a href={v.providerLink} target="_blank" rel="noreferrer noopener">
                  {v.provider === 'google' ? 'Gmail' : 'Outlook'}
                </a>{' '}
                (signed in as {v.sender}).
              </>
            ) : (
              <>
                This mailbox is simulated, so there is no provider page to open. With a real mailbox, a link appears
                here.
              </>
            )}
          </li>
          <li>Use Forward there, and check the recipient before you send it.</li>
        </ol>
      </ConfirmDialog>
    </section>
  );
}
