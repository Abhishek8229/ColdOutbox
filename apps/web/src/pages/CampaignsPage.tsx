import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { CampaignSummary } from '@coldoutbox/contracts';
import { APPROVAL_MODE_TEXT } from '@coldoutbox/core';
import { createCampaign, listCampaigns } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ErrorNotice, SkeletonRows, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import { Badge, formatDay, n, plural } from '../components/leads.tsx';

const RUN_LABELS: Record<CampaignSummary['runState'], string> = {
  not_launched: 'Not launched',
  running: 'Sending',
  paused: 'Paused',
  cancelled: 'Cancelled',
  completed: 'Finished',
};

export const campaignsKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'campaigns'] as const;

/** Campaign screens for roles that may see campaigns; others get an explanation, never a raw refusal. */
export function CampaignGate({ children }: { children: ReactNode }) {
  const { workspace } = useWorkspaceOutlet();
  if (workspace.permissions.includes('campaigns.view')) return children;
  return (
    <section className="empty-state" aria-labelledby="no-campaign-access">
      <h1 id="no-campaign-access">Your role does not include campaigns.</h1>
      <p>Owners, operators and reviewers can see campaigns. Ask an owner if you need access.</p>
    </section>
  );
}

/**
 * Campaigns (1.38): drafts with their own audience, senders, messages,
 * follow-ups, schedule and supervision. Prepared, reviewed and simulated here;
 * nothing is scheduled or sent until sending arrives in a later stage.
 */
export function CampaignsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Campaigns · ${workspace.name}`);
  const list = useQuery({ queryKey: campaignsKey(workspace.id), queryFn: () => listCampaigns(workspace.id) });
  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Campaigns</h1>
        <p className="lead">
          Build a campaign step by step: audience, sending mailboxes, messages and follow-ups, schedule and limits, then
          review and approve the exact drafts and simulate the workload. Launching sends only to people who are eligible
          and approved, after you confirm, and every message is checked again just before it goes out.
        </p>
      </header>
      {list.isPending ? (
        <SkeletonRows rows={4} label="Loading campaigns" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <>
          {list.data.canCreate ? <NewCampaign workspaceId={workspace.id} /> : null}
          <CampaignTable
            workspaceId={workspace.id}
            rows={list.data.campaigns}
            title="Drafts"
            empty={
              list.data.canCreate
                ? 'No campaigns yet. Name one above to start; you can save it half-done and come back later.'
                : 'No campaigns yet. Owners and operators create them; you can review and approve their drafts.'
            }
          />
          {list.data.archived.length > 0 ? (
            <details>
              <summary>Archived ({n(list.data.archived.length)})</summary>
              <CampaignTable workspaceId={workspace.id} rows={list.data.archived} title="Archived campaigns" empty="" />
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}

function NewCampaign({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const nameId = useId();
  const errorId = useId();
  const [name, setName] = useState('');
  const [touched, setTouched] = useState(false);
  const missing = touched && !isFilled(name);
  const create = useMutation({
    mutationFn: () =>
      createCampaign(workspaceId, name.trim(), Intl.DateTimeFormat().resolvedOptions().timeZone || undefined),
    onSuccess: (c) => {
      void navigate(`/w/${workspaceId}/campaigns/${c.id}?step=audience`);
    },
  });
  return (
    <section className="card" aria-labelledby={`${nameId}-title`}>
      <div className="card__head">
        <h2 id={`${nameId}-title`} className="card__title">
          New campaign
        </h2>
      </div>
      <form
        className="form form--inline"
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (isFilled(name) && !create.isPending) create.mutate();
        }}
      >
        <div className="field">
          <RequiredLabel htmlFor={nameId}>Campaign name</RequiredLabel>
          <input
            id={nameId}
            className="input"
            value={name}
            maxLength={120}
            placeholder="For example: Platform roles, January"
            onChange={(e) => {
              setName(e.target.value);
            }}
            onBlur={() => {
              setTouched(true);
            }}
            {...requiredInputProps({ invalid: missing, errorId })}
          />
          <FieldError id={errorId} message={missing ? 'Give the campaign a name.' : null} />
        </div>
        <button type="submit" className="btn btn--primary" disabled={!isFilled(name) || create.isPending}>
          {create.isPending ? 'Creating…' : 'Create draft'}
        </button>
      </form>
      <p className="faint">
        A new campaign starts with individual approval, no audience and no sending mailbox. Nothing is chosen for you.
      </p>
      {create.isError ? <ErrorNotice error={create.error} /> : null}
    </section>
  );
}

function CampaignTable({
  workspaceId,
  rows,
  title,
  empty,
}: {
  workspaceId: string;
  rows: CampaignSummary[];
  title: string;
  empty: string;
}) {
  if (rows.length === 0) {
    return empty ? (
      <section className="empty-state empty-state--inline" aria-label={title}>
        <p>{empty}</p>
      </section>
    ) : null;
  }
  return (
    <section className="card" aria-label={title}>
      <div className="card__head">
        <h2 className="card__title">{title}</h2>
        <p className="readout">{plural(rows.length, 'campaign')}</p>
      </div>
      <div className="table-scroll">
        <table className="grid">
          <thead>
            <tr>
              <th scope="col">Campaign</th>
              <th scope="col">Supervision</th>
              <th scope="col" className="num">
                People
              </th>
              <th scope="col">Follow-ups</th>
              <th scope="col" className="num">
                Mailboxes
              </th>
              <th scope="col">Starts</th>
              <th scope="col">Setup</th>
              <th scope="col">Last change</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <th scope="row">
                  <Link className="cell-link" to={`/w/${workspaceId}/campaigns/${c.id}`}>
                    {c.name}
                  </Link>
                  <span className="cell-sub">Revision {n(c.revision)}</span>
                </th>
                <td>{APPROVAL_MODE_TEXT[c.approvalMode].label}</td>
                <td className="num">{n(c.audienceCount)}</td>
                <td>{c.followUps === 0 ? 'None' : c.followUps === 1 ? 'One' : 'Two'}</td>
                <td className="num">{n(c.senders)}</td>
                <td>{c.startDate ? formatDay(c.startDate) : <span className="faint">Not set</span>}</td>
                <td>
                  {c.runState !== 'not_launched' ? (
                    <Link className="cell-link" to={`/w/${workspaceId}/campaigns/${c.id}/sending`}>
                      <Badge tone={c.runState === 'running' ? 'ok' : c.runState === 'paused' ? 'warn' : 'muted'}>
                        {RUN_LABELS[c.runState]}
                      </Badge>
                    </Link>
                  ) : null}{' '}
                  {c.problems === 0 ? (
                    <Badge tone="ok">Complete</Badge>
                  ) : (
                    <Badge tone="warn">{plural(c.problems, 'item')} to finish</Badge>
                  )}
                </td>
                <td>
                  {formatDateTime(c.updatedAt)}
                  {c.updatedBy ? <span className="cell-sub">{c.updatedBy}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
