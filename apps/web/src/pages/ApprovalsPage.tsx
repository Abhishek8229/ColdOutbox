import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
import { Badge, n, plural } from '../components/leads.tsx';

const STATE_FILTERS = [
  { value: 'awaiting', label: 'Awaiting approval' },
  { value: 'needs_acknowledgment', label: 'Warnings to review' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'approved', label: 'Approved' },
  { value: 'needs_details', label: 'Missing details' },
  { value: 'not_allowed', label: 'Not allowed' },
  { value: 'all', label: 'All drafts' },
] as const;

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
    queryKey: [...workspaceKey(workspace.id), 'approvals'],
    queryFn: () => getApprovalsOverview(workspace.id),
  });
  const campaigns = overview.data?.campaigns ?? [];
  const current = campaigns.find((c) => c.id === selected) ?? null;
  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Approvals</h1>
        <p className="lead">
          Review the exact message each person would receive, with the facts it uses, its warnings and what changed
          since an earlier approval. Each campaign keeps its own supervision. Approving sends nothing: sending arrives
          in a later stage, and every safety check runs again then.
        </p>
      </header>
      {overview.isPending ? (
        <SkeletonRows rows={3} label="Loading approvals" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : campaigns.length === 0 ? (
        <section className="empty-state empty-state--inline">
          <p>
            No campaign drafts yet. <Link to={`/w/${workspace.id}/campaigns`}>Create a campaign</Link> first.
          </p>
        </section>
      ) : (
        <>
          <div className="table-scroll table-scroll--short">
            <table className="grid">
              <caption className="visually-hidden">Campaigns with drafts to review</caption>
              <thead>
                <tr>
                  <th scope="col">Campaign</th>
                  <th scope="col">Supervision</th>
                  <th scope="col" className="num">
                    Awaiting
                  </th>
                  <th scope="col" className="num">
                    Warnings to review
                  </th>
                  <th scope="col" className="num">
                    Approved drafts
                  </th>
                  <th scope="col">Plan</th>
                </tr>
              </thead>
              <tbody>
                {campaigns.map((c) => (
                  <tr key={c.id} data-selected={c.id === selected ? '' : undefined}>
                    <th scope="row">
                      <button
                        type="button"
                        className="link"
                        aria-current={c.id === selected ? 'true' : undefined}
                        onClick={() => {
                          setParams({ campaign: c.id });
                        }}
                      >
                        {c.name}
                      </button>
                      <span className="cell-sub">{plural(c.audienceCount, 'person', 'people')}</span>
                    </th>
                    <td>{APPROVAL_MODE_TEXT[c.approvalMode].label}</td>
                    <td className="num">{n(c.awaiting)}</td>
                    <td className="num">{n(c.needsAcknowledgment)}</td>
                    <td className="num">{n(c.approved)}</td>
                    <td>
                      {c.planApproved === null ? (
                        <span className="faint">Not used</span>
                      ) : c.planApproved ? (
                        <Badge tone="ok">Approved</Badge>
                      ) : (
                        <Badge tone="warn">Not approved</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
            <p className="faint">Choose a campaign to review its drafts.</p>
          )}
        </>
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
  return (
    <section className="card" aria-labelledby={`${id}-title`}>
      <div className="card__head">
        <h2 id={`${id}-title`} className="card__title">
          {name}
        </h2>
        <p className="readout">{APPROVAL_MODE_TEXT[mode].label}</p>
      </div>
      <p className="faint">
        {APPROVAL_MODE_TEXT[mode].explanation}{' '}
        <Link to={`/w/${workspaceId}/campaigns/${campaignId}?step=details`}>Change supervision</Link> (earlier approvals
        then stop counting).
      </p>
      {canAi ? <AiBatchPanel workspaceId={workspaceId} campaignId={campaignId} onQueued={refresh} /> : null}
      {mode === 'campaign' ? (
        <PlanApproval workspaceId={workspaceId} campaignId={campaignId} onChanged={refresh} />
      ) : null}
      {data ? (
        <dl className="tally" aria-label="Drafts by state">
          <div className="tally__item">
            <dt>Awaiting approval</dt>
            <dd>{n(data.counts.awaiting)}</dd>
          </div>
          <div className="tally__item">
            <dt>Warnings to review</dt>
            <dd>{n(data.counts.needsAcknowledgment)}</dd>
          </div>
          <div className="tally__item" data-tone="ok">
            <dt>Approved</dt>
            <dd>{n(data.counts.approved)}</dd>
          </div>
          <div className="tally__item">
            <dt>Rejected</dt>
            <dd>{n(data.counts.rejected)}</dd>
          </div>
          <div className="tally__item" data-tone={data.counts.needsDetails > 0 ? 'down' : undefined}>
            <dt>Missing details</dt>
            <dd>{n(data.counts.needsDetails)}</dd>
          </div>
          <div className="tally__item" data-tone={data.counts.notAllowed > 0 ? 'down' : undefined}>
            <dt>Not allowed</dt>
            <dd>{n(data.counts.notAllowed)}</dd>
          </div>
        </dl>
      ) : null}
      <div className="filters-row">
        <div className="field">
          <label htmlFor={`${id}-state`}>Show</label>
          <select
            id={`${id}-state`}
            className="select"
            value={state}
            onChange={(e) => {
              setState(e.target.value);
              setPage(1);
            }}
          >
            {STATE_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-step`}>Step</label>
          <select
            id={`${id}-step`}
            className="select"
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
        <div className="field">
          <label htmlFor={`${id}-q`}>Find a person</label>
          <input
            id={`${id}-q`}
            className="input"
            type="search"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>
      {mode === 'batch' ? (
        <div className="bulkbar" role="region" aria-label="Batch approval">
          <span className="bulkbar__count">
            {plural(picked.size, 'draft')} selected · {n(Math.max(0, awaitingTotal - picked.size))} awaiting left out
          </span>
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
          <button
            type="button"
            className="btn btn--secondary btn--small"
            disabled={picked.size === 0}
            onClick={() => {
              setPicked(new Map());
            }}
          >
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
          {picked.size > 500 ? <span className="faint">At most 500 at a time.</span> : null}
        </div>
      ) : null}
      {mode === 'individual' ? (
        <p className="faint">Individual approval: open each draft, read it and approve that exact version.</p>
      ) : null}
      {batch.isError ? <ErrorNotice error={batch.error} /> : null}
      {batch.isSuccess ? (
        <p className="notice notice--ok" role="status">
          {plural(batch.data.approved, 'exact version')} approved. {plural(batch.data.remaining, 'draft')} still
          awaiting approval.
        </p>
      ) : null}
      {queue.isPending ? (
        <SkeletonRows rows={5} label="Loading drafts" />
      ) : queue.isError ? (
        <ErrorNotice error={queue.error} onRetry={() => void queue.refetch()} />
      ) : data && data.rows.length === 0 ? (
        <p className="empty-state empty-state--inline">
          {state === 'awaiting' ? 'Nothing awaits approval with these filters.' : 'No drafts match.'}
        </p>
      ) : data ? (
        <>
          <div className="table-scroll">
            <table className="grid">
              <caption className="visually-hidden">Drafts</caption>
              <thead>
                <tr>
                  {mode === 'batch' ? (
                    <th scope="col" className="cell-check">
                      <span className="visually-hidden">Select</span>
                    </th>
                  ) : null}
                  <th scope="col">Person</th>
                  <th scope="col">Step</th>
                  <th scope="col">Subject and start of the message</th>
                  <th scope="col">From</th>
                  <th scope="col">State</th>
                  <th scope="col">Version</th>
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
                    <td className="cell-why">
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
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager page={data.page} pageCount={data.pageCount} onPage={setPage} label="Draft pages" />
        </>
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
        <ul className="plain-list batch-list">
          {[...picked.values()].slice(0, 50).map((r) => (
            <li key={keyOf(r)}>
              {r.email} · {STEP_LABELS[r.step]} · <span className="cell-mono">{r.fingerprint.slice(0, 8)}</span>
            </li>
          ))}
          {picked.size > 50 ? <li className="faint">and {n(picked.size - 50)} more</li> : null}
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
          audience, senders, messages, follow-ups, schedule or limits returns it for approval.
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
