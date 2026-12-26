import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { AudienceSourceInput, OutreachRowView } from '@coldoutbox/contracts';
import { OUTREACH_FLAG_TEXT, OUTREACH_TEXT, type OutreachCategory } from '@coldoutbox/core';
import { reviewAudience, updateAudience } from '../api.ts';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDate } from './common.tsx';
import { Badge, formatDay, n, plural } from './leads.tsx';

/**
 * The check before people join a campaign: everyone in the source gets one
 * category from their workspace-wide history (blocked, already here, existing
 * conversation, contacted before, in another active or draft campaign, in an
 * earlier campaign, new), so the counts add up. People who cannot be contacted
 * are never added, whatever is ticked; the server classifies everyone again
 * when the addition is confirmed, and checks them again before every send.
 */

const RUN_TEXT: Record<string, string> = {
  not_launched: 'Draft',
  running: 'Sending',
  paused: 'Paused',
  completed: 'Finished',
  cancelled: 'Cancelled',
};

export const campaignStateText = (c: { status: string; runState: string }) =>
  c.status === 'archived' ? 'Archived' : (RUN_TEXT[c.runState] ?? c.runState);

const TONE: Record<OutreachCategory, 'ok' | 'warn' | 'down' | 'muted' | 'info'> = {
  blocked: 'down',
  in_audience: 'muted',
  replied: 'warn',
  contacted: 'warn',
  active_campaign: 'warn',
  draft_campaign: 'info',
  past_campaign: 'muted',
  new: 'ok',
};

export const categoryTone = (c: OutreachCategory) => TONE[c];

/** One line of facts: other campaigns with their state, and the last email ColdOutbox handed over. */
export function historyText(
  h: Pick<OutreachRowView, 'campaigns' | 'lastContact'> & { priorLastContactOn?: string | null },
) {
  const parts: string[] = [];
  if (h.campaigns.length > 0)
    parts.push(
      `In ${h.campaigns
        .slice(0, 2)
        .map(
          (c) =>
            `${c.name} (${campaignStateText(c)}${c.sent > 0 ? `, ${plural(c.sent, 'email')} sent` : ', nothing sent'})`,
        )
        .join(', ')}${h.campaigns.length > 2 ? ` and ${String(h.campaigns.length - 2)} more` : ''}`,
    );
  if (h.lastContact)
    parts.push(
      `Last emailed ${formatDate(h.lastContact.at)} from ${h.lastContact.mailboxEmail}${h.lastContact.campaignName ? ` (${h.lastContact.campaignName})` : ''}${h.lastContact.status === 'unknown' ? ', outcome unclear' : ''}`,
    );
  if (h.priorLastContactOn) parts.push(`Imported history: last contact ${formatDay(h.priorLastContactOn)}`);
  return parts.join(' · ');
}

export function AudienceReviewDialog({
  open,
  workspaceId,
  campaignId,
  revision,
  source,
  title,
  listUpdate,
  onClose,
  onApplied,
}: {
  open: boolean;
  workspaceId: string;
  campaignId: string;
  revision: number;
  source: AudienceSourceInput | null;
  title: string;
  /** Lists mode: the audience follows the ticked lists; individual people cannot be left out here. */
  listUpdate?: { listIds: string[]; removing: boolean } | undefined;
  onClose: () => void;
  onApplied: (result: { added: number; removed: number; total: number }) => void;
}) {
  const review = useQuery({
    queryKey: ['workspace', workspaceId, 'campaigns', campaignId, 'audience-review', source],
    queryFn: () => reviewAudience(workspaceId, campaignId, source ?? {}),
    enabled: open && source !== null,
    staleTime: 0,
    gcTime: 0,
  });
  const r = review.data;
  const [include, setInclude] = useState<Set<OutreachCategory> | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
  const [showing, setShowing] = useState<OutreachCategory | 'all'>('all');
  const chosen = include ?? new Set(r?.defaultInclude ?? []);
  const never = new Set(r?.neverAdded ?? []);

  const counts = useMemo(() => new Map((r?.categories ?? []).map((c) => [c.category, c.count])), [r]);
  const listed = r?.rows ?? [];
  const complete = r ? listed.length >= r.total : false;
  const adding = listUpdate
    ? [...counts].filter(([c]) => !never.has(c)).reduce((s, [, v]) => s + v, 0)
    : [...counts].filter(([c]) => chosen.has(c) && !never.has(c)).reduce((s, [, v]) => s + v, 0) -
      listed.filter((x) => chosen.has(x.category) && excluded.has(x.leadId)).length;

  const apply = useMutation({
    mutationFn: () =>
      updateAudience(
        workspaceId,
        campaignId,
        listUpdate
          ? { expectedRevision: revision, listIds: listUpdate.listIds, refreshLists: true }
          : {
              expectedRevision: revision,
              addFrom: {
                source: source ?? {},
                include: [...chosen].filter((c) => !never.has(c)),
                ...(excluded.size > 0 ? { excludeLeadIds: [...excluded].slice(0, 5000) } : {}),
              },
            },
      ),
    onSuccess: (result) => {
      reset();
      onApplied(result);
    },
  });

  const reset = () => {
    setInclude(null);
    setExcluded(new Set());
    setShowing('all');
  };
  const visible = showing === 'all' ? listed : listed.filter((x) => x.category === showing);

  return (
    <ConfirmDialog
      open={open}
      wide
      title={title}
      tone="primary"
      confirmLabel={
        listUpdate ? 'Update the audience' : adding > 0 ? `Add ${plural(adding, 'person', 'people')}` : 'Add people'
      }
      confirmDisabled={!r || (!listUpdate && adding <= 0)}
      busy={apply.isPending}
      error={apply.isError ? errorText(apply.error) : null}
      onConfirm={() => {
        apply.mutate();
      }}
      onClose={() => {
        reset();
        apply.reset();
        onClose();
      }}
    >
      {review.isPending ? (
        <SkeletonRows rows={5} label="Checking everyone's history" />
      ) : review.isError ? (
        <ErrorNotice error={review.error} onRetry={() => void review.refetch()} />
      ) : r && r.total === 0 ? (
        <p className="faint">Nobody to add: the source has no leads.</p>
      ) : r ? (
        <div className="review">
          <p>
            <strong>{plural(r.total, 'person', 'people')}</strong> checked against every campaign, conversation and
            email in this workspace. Each person counts once, under their most important fact.
          </p>
          <ul className="review__cats" aria-label="What their history shows">
            {r.categories.map(({ category, count }) => {
              const blocked = never.has(category);
              return (
                <li
                  key={category}
                  className="review__cat"
                  data-tone={TONE[category]}
                  data-active={showing === category || undefined}
                >
                  {listUpdate || blocked ? (
                    <span className="review__check" aria-hidden="true" />
                  ) : (
                    <input
                      type="checkbox"
                      aria-label={`Add people: ${OUTREACH_TEXT[category].label}`}
                      checked={chosen.has(category)}
                      onChange={() => {
                        const next = new Set(chosen);
                        if (next.has(category)) next.delete(category);
                        else next.add(category);
                        setInclude(next);
                      }}
                    />
                  )}
                  <button
                    type="button"
                    className="review__cat-body"
                    aria-pressed={showing === category}
                    onClick={() => {
                      setShowing(showing === category ? 'all' : category);
                    }}
                  >
                    <span className="review__cat-count num">{n(count)}</span>
                    <span className="review__cat-label">{OUTREACH_TEXT[category].label}</span>
                    <span className="review__cat-text">
                      {blocked
                        ? category === 'in_audience'
                          ? 'Already here; not added again.'
                          : 'Never added. No acknowledgment changes that.'
                        : OUTREACH_TEXT[category].explanation}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {listUpdate ? (
            <p className="notice" role="note">
              The audience follows the ticked lists. People who cannot be contacted stay blocked and are never sent
              anything; others with history are held by the pre-launch checks until handled.
              {listUpdate.removing ? ' People who came only from unticked lists leave the audience.' : ''}
            </p>
          ) : null}
          <div className="review__people">
            <p className="review__people-head">
              {showing === 'all' ? 'Everyone' : OUTREACH_TEXT[showing].label}
              {!complete ? ` (first ${n(listed.length)} of ${n(r.total)})` : ''}
              {showing !== 'all' ? (
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setShowing('all');
                  }}
                >
                  Show everyone
                </button>
              ) : null}
            </p>
            <ul className="review__list">
              {visible.slice(0, 300).map((x) => {
                const addable = !listUpdate && !never.has(x.category) && chosen.has(x.category);
                const facts = historyText(x);
                return (
                  <li
                    key={x.leadId}
                    className="review__row"
                    data-out={(addable && excluded.has(x.leadId)) || undefined}
                  >
                    <span className="cell-stack">
                      <span className="cell-name">{x.name ?? x.email}</span>
                      <span className="cell-sub cell-mono">{x.email}</span>
                      {facts ? <span className="cell-sub">{facts}</span> : null}
                    </span>
                    <span className="badges">
                      <Badge tone={TONE[x.category]}>{OUTREACH_TEXT[x.category].label}</Badge>
                      {x.flags
                        .filter((f) => f !== 'in_audience')
                        .slice(0, 2)
                        .map((f) => (
                          <span key={f} className="faint review__flag">
                            {OUTREACH_FLAG_TEXT[f]}
                          </span>
                        ))}
                    </span>
                    {addable ? (
                      <label className="check review__leave">
                        <input
                          type="checkbox"
                          checked={excluded.has(x.leadId)}
                          onChange={() => {
                            const next = new Set(excluded);
                            if (next.has(x.leadId)) next.delete(x.leadId);
                            else next.add(x.leadId);
                            setExcluded(next);
                          }}
                        />
                        Leave out
                      </label>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {visible.length > 300 ? (
              <p className="faint">{n(visible.length - 300)} more not shown. Pick a category above to look closer.</p>
            ) : null}
          </div>
          <p className="faint">
            Nothing is approved, scheduled or sent. New people need their own approval, and every send is checked again.
          </p>
        </div>
      ) : null}
    </ConfirmDialog>
  );
}
