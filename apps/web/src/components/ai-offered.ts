import { useQuery } from '@tanstack/react-query';
import type { WorkspaceDetail } from '@coldoutbox/contracts';
import { getAiOverview, getCredits } from '../api.ts';

/**
 * Whether this server offers any built-in AI: the workspace's own provider key (AI_DRAFTS) or hosted drafting
 * (HOSTED_AI). Screens show AI entry points only for `true`; `null` means the answer has not arrived yet.
 * Hosted drafting is read from the credits view, which everyone who may use it can see.
 */
export function useAiOffered(workspace: Pick<WorkspaceDetail, 'id' | 'permissions'> | undefined): boolean | null {
  const id = workspace?.id ?? '';
  const seesCredits = workspace?.permissions.includes('credits.view') === true;
  const ai = useQuery({
    queryKey: ['workspace', id, 'ai'],
    queryFn: () => getAiOverview(id),
    enabled: id !== '',
    staleTime: 60_000,
  });
  const credits = useQuery({
    queryKey: ['workspace', id, 'credits'],
    queryFn: () => getCredits(id),
    enabled: id !== '' && seesCredits,
    staleTime: 30_000,
  });
  if (ai.data && ai.data.mode !== 'off') return true;
  if (credits.data && credits.data.hosted.mode !== 'off') return true;
  if (ai.isPending || (seesCredits && credits.isPending)) return null;
  return false;
}
