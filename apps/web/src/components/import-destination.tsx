import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { getCampaign } from '../api.ts';
import { campaignKey } from './campaigns.tsx';
import { CampaignIcon, ChevronLeftIcon, ListIcon } from './icons.ts';
import { useLeadSettings } from './tracker.tsx';

/**
 * Where an import was started from, carried in the address (?list= or
 * ?campaign=) through upload, matching and review, so the person returns to
 * the same list or campaign audience. Every lead still lands in the one
 * workspace lead table; a campaign's audience changes only after a separate,
 * explicit review.
 */
export interface ImportDestination {
  listId: string | null;
  campaignId: string | null;
  /** "?list=…" or "?campaign=…", or "" without a destination. */
  query: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function useImportDestination(): ImportDestination {
  const [params] = useSearchParams();
  const list = params.get('list');
  const campaign = params.get('campaign');
  const listId = list && UUID.test(list) ? list : null;
  const campaignId = campaign && UUID.test(campaign) ? campaign : null;
  const query = campaignId ? `?campaign=${campaignId}` : listId ? `?list=${listId}` : '';
  return { listId, campaignId, query };
}

/** The place to return to: the list, the campaign's audience step, or all imports. */
export function destinationBack(workspaceId: string, d: { listId: string | null; campaignId: string | null }) {
  if (d.campaignId)
    return { to: `/w/${workspaceId}/campaigns/${d.campaignId}?step=audience`, label: 'Back to the campaign' };
  if (d.listId) return { to: `/w/${workspaceId}/lists/${d.listId}`, label: 'Back to the list' };
  return { to: `/w/${workspaceId}/imports`, label: 'Back to imports' };
}

export function useDestinationNames(workspaceId: string, d: { listId: string | null; campaignId: string | null }) {
  const settings = useLeadSettings(workspaceId);
  const campaign = useQuery({
    queryKey: campaignKey(workspaceId, d.campaignId ?? 'none'),
    queryFn: () => getCampaign(workspaceId, d.campaignId ?? ''),
    enabled: d.campaignId !== null,
  });
  return {
    listName: d.listId ? (settings.data?.lists.find((l) => l.id === d.listId)?.name ?? null) : null,
    campaignName: campaign.data?.name ?? null,
  };
}

/** A quiet line above the import steps saying where the leads go. */
export function DestinationNote({ workspaceId, destination }: { workspaceId: string; destination: ImportDestination }) {
  const names = useDestinationNames(workspaceId, destination);
  if (!destination.listId && !destination.campaignId) return null;
  const back = destinationBack(workspaceId, destination);
  return (
    <div className="import-destination" role="note">
      <span className="import-destination__icon" aria-hidden="true">
        {destination.campaignId ? <CampaignIcon /> : <ListIcon />}
      </span>
      <p>
        {destination.campaignId ? (
          <>
            Importing for the audience of <strong>{names.campaignName ?? 'this campaign'}</strong>. Leads are saved to
            your workspace first; you then review who joins the campaign.
          </>
        ) : (
          <>
            Importing into the list <strong>{names.listName ?? 'this list'}</strong>. Every imported lead is added to it
            once.
          </>
        )}
      </p>
      <Link className="btn btn--ghost btn--small" to={back.to}>
        <ChevronLeftIcon aria-hidden />
        {back.label}
      </Link>
    </div>
  );
}
