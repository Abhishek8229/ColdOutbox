import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { ConversationLabels } from '@coldoutbox/contracts';
import { REPLY_LABELS, REPLY_LABEL_TEXT, type ReplyLabel } from '@coldoutbox/core';
import { getAiTask, getConversationLabels, labelReply, newOperationKey, suggestLabel } from '../api.ts';
import { ErrorNotice, formatDateTime } from './common.tsx';
import { Badge } from './leads.tsx';

export const labelsKey = (workspaceId: string, conversationId: string) =>
  ['workspace', workspaceId, 'inbox', 'labels', conversationId] as const;

export function useConversationLabels(workspaceId: string, conversationId: string, enabled = true) {
  return useQuery({
    enabled,
    queryKey: labelsKey(workspaceId, conversationId),
    queryFn: () => getConversationLabels(workspaceId, conversationId),
  });
}

/**
 * A human reply's label (2.11): set or corrected by a person, with an
 * optional AI suggestion waiting for confirmation. Choosing a label sends
 * nothing and never restarts a stopped sequence.
 */
export function ReplyLabelControl({
  workspaceId,
  conversationId,
  messageId,
  labels,
}: {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  labels: ConversationLabels;
}) {
  const client = useQueryClient();
  const selectId = useId();
  const [taskId, setTaskId] = useState<string | null>(null);
  const current = labels.messages.find((m) => m.messageId === messageId);
  const set = useMutation({
    mutationFn: (label: ReplyLabel) => labelReply(workspaceId, messageId, label),
    onSuccess: (next) => {
      client.setQueryData(labelsKey(workspaceId, conversationId), next);
    },
  });
  const suggest = useMutation({
    mutationFn: () => suggestLabel(workspaceId, messageId, labels.suggestions.payer?.payer ?? '', newOperationKey()),
    onSuccess: (t) => {
      setTaskId(t.id);
    },
  });
  const task = useQuery({
    queryKey: ['workspace', workspaceId, 'ai-task', taskId],
    queryFn: async () => {
      const t = await getAiTask(workspaceId, taskId ?? '');
      if (t.status === 'succeeded') void client.invalidateQueries({ queryKey: labelsKey(workspaceId, conversationId) });
      return t;
    },
    enabled: taskId !== null,
    refetchInterval: (q) => {
      const st = q.state.data?.status;
      return st === 'queued' || st === 'running' || st === 'submitted' ? 1_500 : false;
    },
  });
  if (!current) return null;
  return (
    <div className="reply-label">
      <div className="form-row">
        <div className="field">
          <label htmlFor={selectId}>Label this reply</label>
          <select
            id={selectId}
            className="select"
            value={current.label ?? ''}
            disabled={!labels.canLabel || set.isPending}
            onChange={(e) => {
              if (e.target.value) set.mutate(e.target.value as ReplyLabel);
            }}
          >
            <option value="">Not labelled</option>
            {REPLY_LABELS.map((l) => (
              <option key={l} value={l}>
                {REPLY_LABEL_TEXT[l].label}
              </option>
            ))}
          </select>
        </div>
        {labels.suggestions.available && labels.canLabel ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            disabled={suggest.isPending || task.data?.status === 'queued' || task.data?.status === 'running'}
            onClick={() => {
              suggest.mutate();
            }}
          >
            Suggest a label ({labels.suggestions.payer?.label ?? 'AI'})
          </button>
        ) : null}
      </div>
      {current.label ? (
        <p className="faint">
          Labelled by {current.labelledBy ?? 'a member'}
          {current.labelledAt ? ` on ${formatDateTime(current.labelledAt)}` : ''}
          {current.corrections > 0 ? ` · ${String(current.corrections)} earlier label(s) kept in the history` : ''}.
        </p>
      ) : null}
      {current.suggestion && current.suggestion !== current.label ? (
        <p className="faint">
          AI suggestion: <Badge tone="info">{REPLY_LABEL_TEXT[current.suggestion].label}</Badge>{' '}
          {labels.canLabel ? (
            <button
              type="button"
              className="btn btn--secondary btn--small"
              disabled={set.isPending}
              onClick={() => {
                if (current.suggestion) set.mutate(current.suggestion);
              }}
            >
              Use this label
            </button>
          ) : null}{' '}
          Only a person’s label counts.
        </p>
      ) : null}
      {task.data && (task.data.status === 'failed' || task.data.status === 'unknown') ? (
        <p className="faint">{task.data.errorText ?? task.data.statusText}</p>
      ) : null}

      {set.isError ? <ErrorNotice error={set.error} /> : null}
      {suggest.isError ? <ErrorNotice error={suggest.error} /> : null}
    </div>
  );
}
