import { useOutletContext } from 'react-router';
import type { Session, WorkspaceDetail } from '@coldoutbox/contracts';

/** Every cached query for a workspace starts with this key, so switching drops them together. */
export const workspaceKey = (workspaceId: string) => ['workspace', workspaceId] as const;

export interface WorkspaceOutlet {
  workspace: WorkspaceDetail;
  session: Session;
}

export function useWorkspaceOutlet(): WorkspaceOutlet {
  return useOutletContext<WorkspaceOutlet>();
}
