import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { WarmupOverview } from '@coldoutbox/contracts';
import { workspaceKey } from '../AppShell.tsx';

export type WarmupMailbox = WarmupOverview['mailboxes'][number];
export type WarmupRecipient = WarmupOverview['recipients'][number];
export type WarmupSchedule = NonNullable<WarmupOverview['schedule']>;

export const warmupKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'warmup'] as const;

/** A warm-up change: the server answers with the new overview, which replaces the one on screen. */
export function useWarmupMutation<V>(
  workspaceId: string,
  mutationFn: (input: V) => Promise<WarmupOverview>,
  done?: () => void,
) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (data) => {
      client.setQueryData(warmupKey(workspaceId), data);
      done?.();
    },
  });
}
