import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { QueueRow } from '@coldoutbox/contracts';
import { APPROVAL_MODE_TEXT, STEP_LABELS, type SequenceStep } from '@coldoutbox/core';
import { approveBatch, approvePlan, getApprovalQueue, getApprovalsOverview, getPlan } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { AiBatchPanel } from '../components/campaign-writing.tsx';
import { DraftDrawer, Pager, StateBadge, campaignKey } from '../components/campaigns.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ApprovalsIcon, ArrowRightIcon, CheckIcon, CloseIcon } from '../components/icons.ts';
import { Badge, n, plural } from '../components/leads.tsx';

type Counts = {
  awaiting: number;
  needsAcknowledgment: number;
  approved: number;
  rejected: number;
  needsDetails: number;
  notAllowed: number;
};

const STATE_FILTERS: { value: string; label: string; count: (c: Counts) => number; alert?: boolean }[] = [
  { value: 'awaiting', label: 'Awaiting approval', count: (c) => c.awaiting },
  { value: 'needs_acknowledgment', label: 'Warnings to review', count: (c) => c.needsAcknowledgment },
  { value: 'rejected', label: 'Rejected', count: (c) => c.rejected },
  { value: 'approved', label: 'Approved', count: (c) => c.approved },
  { value: 'needs_details', label: 'Missing details', count: (c) => c.needsDetails, alert: true },
  { value: 'not_allowed', label: 'Not allowed', count: (c) => c.notAllowed, alert: true },
  {
    value: 'all',
    label: 'All drafts',
    count: (c) => c.awaiting + c.needsAcknowledgment + c.rejected + c.approved + c.needsDetails + c.notAllowed,
  },
];

/**
 * Approvals (1.45–1.48): the exact drafts of each campaign under its own
 * supervision. Individual review one by one, batch approval of selected
 * versions, or approval of the frozen plan. Approval never sends anything and
 * never overrides a block.
 */
export function ApprovalsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Approvals · ${workspace.name}`);
  const [params, setParams] = useSearchParams();
  const selected = params.get('campaign');
  const overview = useQuery({
    queryKey: [...workspaceKey(workspace.id), 'approvals', selected],
    queryFn: () => getApprovalsOverview(workspace.id, selected),
    placeholderData: keepPreviousData,
  });
  const campaigns = overview.data?.campaigns ?? [];
  const current = campaigns.find((c) => c.id === selected) ?? null;
  return (
    <div className="stack approvals-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Approvals</h1>
          <p className="tool-head__lead">Review the exact message each person would receive. Approving never sends.</p>
        </div>
      </header>
      <details className="approvals-about">
        <summary>How approval works</summary>
        <p>
          Each draft shows its facts, warnings and changes since an earlier approval. A campaign sends only after you
          launch it, and every safety check runs again just before each message leaves.
        </p>
      </details>
      {overview.isPending ? (
        <SkeletonRows rows={3} label="Loading approvals" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : campaigns.length === 0 ? (
        <section className="empty-state approvals-empty" aria-labelledby="no-approvals">
          <span className="campaigns-empty__icon" aria-hidden="true">
            <ApprovalsIcon />
          </span>
          <h2 id="no-approvals">Nothing to approve yet</h2>
          <p>Drafts appear here once a campaign has an audience and messages.</p>
          <Link className="btn btn--primary" to={`/w/${workspace.id}/campaigns`}>
            Go to Campaigns
          </Link>
        </section>
      ) : (
        <div className="approvals">
          <nav className="approvals__campaigns" aria-label="Campaigns with drafts to review">
            <ul className="approval-campaigns">
              {campaigns.map((c) => {
                const open = c.awaiting + c.needsAcknowledgment;
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      className="approval-campaign"
                      aria-current={c.id === selected ? 'true' : undefined}
                      onClick={() => {
                        setParams({ campaign: c.id });
                      }}
                    >
                      <span className="approval-campaign__top">
                        <span className="approval-campaign__name">{c.name}</span>
                        <span className="approval-campaign__count" data-open={open > 0 ? '' : undefined}>
                          {n(open)}
                          <span className="visually-hidden"> to review</span>
                        </span>
                      </span>
                      <span className="approval-campaign__meta">
                        {APPROVAL_MODE_TEXT[c.approvalMode].label}, {plural(c.audienceCount, 'person', 'people')}
                      </span>
                      <span className="approval-campaign__facts">
                        <span>{n(c.awaiting)} awaiting</span>
                        <span>{n(c.needsAcknowledgment)} with warnings</span>
                        <span>{n(c.approved)} approved</span>
                        {c.planApproved === null ? null : c.planApproved ? (
                          <Badge tone="ok">Plan approved</Badge>
                        ) : (
                          <Badge tone="warn">Plan not approved</Badge>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
          {current ? (
            <CampaignReview
              key={`${current.id}-${current.approvalMode}`}
              workspaceId={workspace.id}
              campaignId={current.id}
              name={current.name}
              mode={current.approvalMode}
              onChanged={() => void overview.refetch()}
            />
          ) : (
            <section className="approvals__idle" aria-label="No campaign chosen">
              <span className="campaigns-empty__icon" aria-hidden="true">
                <ApprovalsIcon />
              </span>
              <p className="approvals__idle-title">
                {selected && !overview.isFetching
                  ? 'This campaign is not available for approvals'
                  : 'Choose a campaign'}
              </p>
              <p className="faint">Its drafts open here, one exact version at a time.</p>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

function CampaignReview({
  workspaceId,
  campaignId,
  name,
  mode,
  onChanged,
}: {
  workspaceId: string;
  campaignId: string;
  name: string;
  mode: 'individual' | 'batch' | 'campaign';
  onChanged: () => void;
}) {
  const client = useQueryClient();
  const { workspace } = useWorkspaceOutlet();
  const canAi = workspace.permissions.includes('ai.generate');
  const base = campaignKey(workspaceId, campaignId);
  const [state, setState] = useState<string>(mode === 'campaign' ? 'all' : 'awaiting');
  const [step, setStep] = useState<string>('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<{ leadId: string; step: SequenceStep } | null>(null);
  const [picked, setPicked] = useState<Map<string, QueueRow>>(new Map());
  const [confirming, setConfirming] = useState(false);
  const id = useId();
  const queue = useQuery({
    queryKey: [...base, 'queue', state, step, q, page],
    queryFn: () => getApprovalQueue(workspaceId, campaignId, { state, step, q, page }),
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: base });
    onChanged();
  };
  const batch = useMutation({
    mutationFn: () =>
      approveBatch(
        workspaceId,
        campaignId,
        [...picked.values()].map((r) => ({ leadId: r.leadId, step: r.step, fingerprint: r.fingerprint })),
      ),
    onSuccess: () => {
      setPicked(new Map());
      setConfirming(false);
      refresh();
    },
  });
  const data = queue.data;
  const keyOf = (r: QueueRow) => `${r.leadId}|${r.step}`;
  const selectable = (r: QueueRow) => mode === 'batch' && (r.state === 'awaiting' || r.state === 'rejected');
  const pageSelectable = data?.rows.filter(selectable) ?? [];
  const awaitingTotal = (data?.counts.awaiting ?? 0) + (data?.counts.rejected ?? 0);
  const allPicked = pageSelectable.length > 0 && pageSelectable.every((r) => picked.has(keyOf(r)));
  const barOpen = mode === 'batch' && picked.size > 0;
  return (
    <section className="approval-review" aria-labelledby={`${id}-title`}>
      <header className="approval-review__head">
        <div>
          <h2 id={`${id}-title`} className="approval-review__title">
            {name}
          </h2>
          <p className="approval-review__mode">
            <Badge tone="info">{APPROVAL_MODE_TEXT[mode].label}</Badge>{' '}
            <Link to={`/w/${workspaceId}/campaigns/${campaignId}?step=details`}>Change supervision</Link>
          </p>
        </div>
        <details className="approval-review__about">
          <summary>About this supervision</summary>
          <p className="faint">
            {APPROVAL_MODE_TEXT[mode].explanation} Changing supervision means earlier approvals stop counting.
          </p>
        </details>
      </header>
      {canAi ? <AiBatchPanel workspaceId={workspaceId} campaignId={campaignId} onQueued={refresh} /> : null}
      {mode === 'campaign' ? (
        <PlanApproval workspaceId={workspaceId} campaignId={campaignId} onChanged={refresh} />
      ) : null}
      <div className="subtabs approval-states" role="group" aria-label="Show drafts">
        {STATE_FILTERS.map((f) => {
          const count = data ? f.count(data.counts) : null;
          return (
            <button
              key={f.value}
              type="button"
              className="subtab"
              aria-pressed={state === f.value}
              data-alert={f.alert && count ? '' : undefined}
              onClick={() => {
                setState(f.value);
                setPage(1);
              }}
            >
              {f.label}
              <span className="tab__count">{count === null ? '' : n(count)}</span>
            </button>
          );
        })}
      </div>
      <div className="toolbar approval-tools">
        <div className="field field--inline">
          <label htmlFor={`${id}-step`}>Step</label>
          <select
            id={`${id}-step`}
            className="select select--compact"
            value={step}
            onChange={(e) => {
              setStep(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All steps</option>
            {(['initial', 'follow_up_1', 'follow_up_2'] as const).map((s) => (
              <option key={s} value={s}>
                {STEP_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        <div className="toolbar__search">
          <label htmlFor={`${id}-q`} className="visually-hidden">
            Find a person
          </label>
          <input
            id={`${id}-q`}
            className="input"
            type="search"
            placeholder="Find a person"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
        </div>
        {mode === 'batch' ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            disabled={pageSelectable.length === 0}
            onClick={() => {
              setPicked((cur) => {
                const next = new Map(cur);
                for (const r of pageSelectable) next.set(keyOf(r), r);
                return next;
              });
            }}
          >
            Select this page ({n(pageSelectable.length)})
          </button>
        ) : null}
        {mode === 'individual' ? (
          <p className="faint approval-tools__hint">Open each draft, read it and approve that exact version.</p>
        ) : null}
      </div>
      {batch.isError ? <ErrorNotice error={batch.error} /> : null}
      {batch.isSuccess ? (
        <p className="notice notice--ok approval-done" role="status">
          <CheckIcon aria-hidden />
          {plural(batch.data.approved, 'exact version')} approved. {plural(batch.data.remaining, 'draft')} still
          awaiting approval.
        </p>
      ) : null}
      {queue.isPending ? (
        <SkeletonRows rows={5} label="Loading drafts" />
      ) : queue.isError ? (
        <ErrorNotice error={queue.error} onRetry={() => void queue.refetch()} />
      ) : data && data.rows.length === 0 ? (
        <div className="approval-none">
          <p className="approval-none__title">
            {state === 'awaiting' ? 'Nothing awaits approval with these filters.' : 'No drafts match.'}
          </p>
          <p className="faint">
            {state === 'awaiting' && !q && !step
              ? 'New drafts appear here when the audience or messages change.'
              : 'Try another state, step or name.'}
          </p>
        </div>
      ) : data ? (
        <>
          <div className="table-scroll approval-table">
            <table className="grid">
              <caption className="visually-hidden">Drafts</caption>
              <thead>
                <tr>
                  {mode === 'batch' ? (
                    <th scope="col" className="cell-check">
                      <input
                        type="checkbox"
                        aria-label="Select every draft on this page that can be approved"
                        checked={allPicked}
                        disabled={pageSelectable.length === 0}
                        onChange={(e) => {
                          const on = e.target.checked;
                          setPicked((cur) => {
                            const next = new Map(cur);
                            for (const r of pageSelectable) {
                              if (on) next.set(keyOf(r), r);
                              else next.delete(keyOf(r));
                            }
                            return next;
                          });
                        }}
                      />
                    </th>
                  ) : null}
                  <th scope="col">Person</th>
                  <th scope="col">Step</th>
                  <th scope="col">Subject and start of the message</th>
                  <th scope="col">From</th>
                  <th scope="col">State</th>
                  <th scope="col">Version</th>
                  <th scope="col" className="cell-actions">
                    <span className="visually-hidden">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={keyOf(r)} data-selected={picked.has(keyOf(r)) ? '' : undefined}>
                    {mode === 'batch' ? (
                      <td className="cell-check">
                        <input
                          type="checkbox"
                          aria-label={`Select the ${STEP_LABELS[r.step]} for ${r.email}`}
                          checked={picked.has(keyOf(r))}
                          disabled={!selectable(r)}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setPicked((cur) => {
                              const next = new Map(cur);
                              if (on) next.set(keyOf(r), r);
                              else next.delete(keyOf(r));
                              return next;
                            });
                          }}
                        />
                      </td>
                    ) : null}
                    <th scope="row">
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          setOpen({ leadId: r.leadId, step: r.step });
                        }}
                      >
                        {r.name ?? r.email}
                      </button>
                      <span className="cell-sub cell-mono">{r.email}</span>
                    </th>
                    <td>
                      {STEP_LABELS[r.step]}
                      {r.edited ? <span className="cell-sub">Edited by hand</span> : null}
                    </td>
                    <td className="cell-why approval-table__message">
                      <strong>{r.subject || '(no subject)'}</strong>
                      <span className="cell-sub">{r.preview}</span>
                    </td>
                    <td className="cell-mono">{r.senderEmail ?? '—'}</td>
                    <td>
                      <StateBadge state={r.state} />
                    </td>
                    <td className="cell-mono" title="The fingerprint of this exact version">
                      {r.fingerprint.slice(0, 8)}
                    </td>
                    <td className="cell-actions">
                      <button
                        type="button"
                        className="btn btn--ghost btn--small"
                        aria-label={`Review the ${STEP_LABELS[r.step]} for ${r.email}`}
                        onClick={() => {
                          setOpen({ leadId: r.leadId, step: r.step });
                        }}
                      >
                        Review
                        <ArrowRightIcon aria-hidden />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={data.page} pageCount={data.pageCount} onPage={setPage} label="Draft pages" />
        </>
      ) : null}
      {mode === 'batch' ? (
        <div
          className="approve-bar"
          role="region"
          aria-label="Batch approval"
          data-open={barOpen ? '' : undefined}
          inert={!barOpen}
        >
          <span className="approve-bar__count">
            <strong>{plural(picked.size, 'draft')} selected</strong>
            <span className="faint">{n(Math.max(0, awaitingTotal - picked.size))} awaiting left out</span>
          </span>
          {picked.size > 500 ? <span className="approve-bar__limit">At most 500 at a time.</span> : null}
          <button
            type="button"
            className="btn btn--ghost btn--small"
            disabled={picked.size === 0}
            onClick={() => {
              setPicked(new Map());
            }}
          >
            <CloseIcon aria-hidden />
            Clear selection
          </button>
          <button
            type="button"
            className="btn btn--primary btn--small"
            disabled={picked.size === 0 || picked.size > 500}
            onClick={() => {
              setConfirming(true);
            }}
          >
            Approve {plural(picked.size, 'selected version')}
          </button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Approve the selected versions"
        confirmLabel={`Approve ${n(picked.size)}`}
        tone="primary"
        busy={batch.isPending}
        error={batch.error ? errorText(batch.error) : null}
        onConfirm={() => {
          batch.mutate();
        }}
        onClose={() => {
          setConfirming(false);
        }}
      >
        <p>
          You approve exactly these {plural(picked.size, 'version')}.{' '}
          {plural(Math.max(0, awaitingTotal - picked.size), 'draft')} awaiting approval stay unapproved, and anyone
          added later needs their own approval. If any selected draft changed in the meantime, nothing is approved.
        </p>
        {/* Every selected version, scrollable and reachable by keyboard. */}
        <ul className="plain-list batch-list" tabIndex={0} aria-label="Selected versions">
          {[...picked.values()].map((r) => (
            <li key={keyOf(r)}>
              {r.email} · {STEP_LABELS[r.step]} · <span className="cell-mono">{r.fingerprint.slice(0, 8)}</span>
            </li>
          ))}
        </ul>
      </ConfirmDialog>
      <DraftDrawer
        workspaceId={workspaceId}
        campaignId={campaignId}
        leadId={open?.leadId ?? null}
        {...(open ? { initialStep: open.step } : {})}
        onClose={() => {
          setOpen(null);
        }}
        onChanged={refresh}
      />
    </section>
  );
}

function PlanApproval({
  workspaceId,
  campaignId,
  onChanged,
}: {
  workspaceId: string;
  campaignId: string;
  onChanged: () => void;
}) {
  const plan = useQuery({
    queryKey: [...campaignKey(workspaceId, campaignId), 'plan'],
    queryFn: () => getPlan(workspaceId, campaignId),
  });
  const [confirming, setConfirming] = useState(false);
  const approve = useMutation({
    mutationFn: () => approvePlan(workspaceId, campaignId, plan.data?.fingerprint ?? '', plan.data?.revision ?? 0),
    onSuccess: () => {
      setConfirming(false);
      void plan.refetch();
      onChanged();
    },
  });
  if (plan.isPending) return <SkeletonRows rows={2} label="Loading the plan" />;
  if (plan.isError) return <ErrorNotice error={plan.error} onRetry={() => void plan.refetch()} />;
  const p = plan.data;
  return (
    <div className="well">
      <h3 className="subhead">The frozen plan, revision {n(p.revision)}</h3>
      <dl className="facts">
        <div>
          <dt>Audience</dt>
          <dd>
            {plural(p.summary.audience, 'person', 'people')}, {n(p.summary.eligible)} eligible now
          </dd>
        </div>
        <div>
          <dt>Senders</dt>
          <dd>{plural(p.summary.senders, 'mailbox', 'mailboxes')}</dd>
        </div>
        <div>
          <dt>Follow-ups</dt>
          <dd>{p.summary.followUps === 0 ? 'None' : n(p.summary.followUps)}</dd>
        </div>
        <div>
          <dt>Schedule</dt>
          <dd>{p.summary.schedule}</dd>
        </div>
        <div>
          <dt>Edited drafts outside the plan</dt>
          <dd>{n(p.summary.editedDrafts)} (each needs its own approval)</dd>
        </div>
      </dl>
      {p.approved ? (
        <p className="notice notice--ok">
          Approved by {p.approved.decidedBy ?? 'a member'} on {formatDateTime(p.approved.decidedAt)}. Any change to the
          audience, senders, messages, follow-ups, schedule or limits returns it for approval. A change to one person's
          details or a mailbox's link returns that person's message for review.
        </p>
      ) : null}
      {p.approved && p.summary.changedSinceApproval > 0 ? (
        <p className="notice notice--warn">
          {plural(p.summary.changedSinceApproval, 'message', 'messages')} changed since this approval and will not be
          sent. Review them below, or approve the plan again.
        </p>
      ) : p.staleApproval ? (
        <p className="notice notice--warn">
          An earlier approval of this plan no longer counts because the plan changed since. Review and approve it again.
        </p>
      ) : null}
      {p.blockers.length > 0 ? (
        <ul className="notice notice--warn plain-list" aria-label="Before the plan can be approved">
          {p.blockers.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        className="btn btn--primary"
        disabled={!p.approvable || approve.isPending}
        onClick={() => {
          setConfirming(true);
        }}
      >
        Approve this plan
      </button>
      {!p.approvable && !p.approved ? <p className="faint">Resolve the points above first.</p> : null}
      <ConfirmDialog
        open={confirming}
        title="Approve the campaign plan"
        confirmLabel="Approve the plan"
        tone="primary"
        busy={approve.isPending}
        error={approve.error ? errorText(approve.error) : null}
        onConfirm={() => {
          approve.mutate();
        }}
        onClose={() => {
          setConfirming(false);
        }}
      >
        <p>
          You approve revision {n(p.revision)}: its audience of {plural(p.summary.audience, 'person', 'people')},
          senders, messages, follow-ups, schedule and limits. Drafts made from these templates count as approved;
          hand-edited drafts do not. People who are held or blocked stay held or blocked, and nothing is sent.
        </p>
      </ConfirmDialog>
    </div>
  );
}
