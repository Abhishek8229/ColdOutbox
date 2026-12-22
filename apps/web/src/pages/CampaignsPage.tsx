import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { CampaignSummary } from '@coldoutbox/contracts';
import { APPROVAL_MODE_TEXT } from '@coldoutbox/core';
import { createCampaign, getResults, listCampaigns } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import { PlusIcon } from '../components/icons.ts';
import { formatDay, n, plural } from '../components/leads.tsx';

const RUN_LABELS: Record<CampaignSummary['runState'], string> = {
  not_launched: 'Not launched',
  running: 'Sending',
  paused: 'Paused',
  cancelled: 'Cancelled',
  completed: 'Finished',
};
const RUN_TONE: Record<CampaignSummary['runState'], 'ok' | 'warn' | 'muted' | 'info'> = {
  not_launched: 'info',
  running: 'ok',
  paused: 'warn',
  cancelled: 'muted',
  completed: 'muted',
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

type Tab = 'all' | 'sending' | 'paused' | 'drafts' | 'finished' | 'archived';
const TABS: { id: Tab; label: string }[] = [
  { id: 'all', label: 'All campaigns' },
  { id: 'sending', label: 'Sending' },
  { id: 'paused', label: 'Paused' },
  { id: 'drafts', label: 'Not launched' },
  { id: 'finished', label: 'Finished' },
  { id: 'archived', label: 'Archived' },
];
function inTab(c: CampaignSummary, tab: Tab): boolean {
  if (tab === 'sending') return c.runState === 'running';
  if (tab === 'paused') return c.runState === 'paused';
  if (tab === 'drafts') return c.runState === 'not_launched';
  if (tab === 'finished') return c.runState === 'completed' || c.runState === 'cancelled';
  return true;
}

/**
 * Campaigns (1.38): each with its own audience, senders, messages, follow-ups,
 * schedule and supervision. Status tabs with counts, a search and the table,
 * with recorded results for campaigns that have sent. No opens or clicks: ColdOutbox never tracks them.
 */
export function CampaignsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Campaigns · ${workspace.name}`);
  const [params, setParams] = useSearchParams();
  const tab = (TABS.some((t) => t.id === params.get('tab')) ? params.get('tab') : 'all') as Tab;
  const [q, setQ] = useState('');
  const [mode, setMode] = useState('');
  const [creating, setCreating] = useState(params.get('new') === '1');
  const searchId = useId();
  const list = useQuery({ queryKey: campaignsKey(workspace.id), queryFn: () => listCampaigns(workspace.id) });

  const rows = useMemo(() => {
    if (!list.data) return [];
    const source = tab === 'archived' ? list.data.archived : list.data.campaigns;
    const term = q.trim().toLowerCase();
    return source
      .filter((c) => inTab(c, tab))
      .filter((c) => !term || c.name.toLowerCase().includes(term))
      .filter((c) => !mode || c.approvalMode === mode);
  }, [list.data, tab, q, mode]);

  const count = (t: Tab) =>
    list.data ? (t === 'archived' ? list.data.archived : list.data.campaigns).filter((c) => inTab(c, t)).length : 0;

  const setTab = (t: Tab) => {
    const next = new URLSearchParams(params);
    if (t === 'all') next.delete('tab');
    else next.set('tab', t);
    next.delete('new');
    setParams(next, { replace: true });
  };

  return (
    <div className="stack">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Campaigns</h1>
          <p className="tool-head__lead">Plan, approve and launch. Nothing sends until you confirm.</p>
        </div>
        {list.data?.canCreate ? (
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setCreating(true);
              }}
            >
              <PlusIcon aria-hidden />
              Create campaign
            </button>
          </div>
        ) : null}
      </header>

      <div className="tabs-bar">
        <div className="view-tabs" role="group" aria-label="Campaign status">
          {TABS.map((t) =>
            t.id === 'archived' && count('archived') === 0 ? null : (
              <button
                key={t.id}
                type="button"
                className="tab"
                aria-pressed={tab === t.id}
                onClick={() => {
                  setTab(t.id);
                }}
              >
                {t.label}
                <span className="tab__count">{list.data ? n(count(t.id)) : ''}</span>
              </button>
            ),
          )}
        </div>
        <div className="toolbar">
          <label className="visually-hidden" htmlFor={`${searchId}-mode`}>
            Supervision
          </label>
          <select
            id={`${searchId}-mode`}
            className="select select--compact"
            value={mode}
            onChange={(e) => {
              setMode(e.target.value);
            }}
          >
            <option value="">Any supervision</option>
            {Object.entries(APPROVAL_MODE_TEXT).map(([key, value]) => (
              <option key={key} value={key}>
                {value.label}
              </option>
            ))}
          </select>
          <div className="toolbar__search">
            <label htmlFor={searchId} className="visually-hidden">
              Search campaigns
            </label>
            <input
              id={searchId}
              type="search"
              className="input"
              placeholder="Search for a campaign"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
              }}
            />
          </div>
        </div>
      </div>

      {list.isPending ? (
        <SkeletonRows rows={5} label="Loading campaigns" />
      ) : list.isError ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : (
        <CampaignTable
          workspaceId={workspace.id}
          rows={rows}
          canResults={workspace.permissions.includes('results.view')}
          empty={
            list.data.campaigns.length === 0 && tab === 'all' ? (
              <section className="empty-state" aria-labelledby="no-campaigns">
                <h2 id="no-campaigns">No campaigns yet</h2>
                <p>
                  {list.data.canCreate
                    ? 'Create your first campaign. You can save it half-done and come back later.'
                    : 'Owners and operators create campaigns; you can review and approve their drafts.'}
                </p>
                {list.data.canCreate ? (
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => {
                      setCreating(true);
                    }}
                  >
                    <PlusIcon aria-hidden />
                    Create campaign
                  </button>
                ) : null}
              </section>
            ) : (
              <section className="empty-state empty-state--inline empty-state--plain" aria-label="No campaigns here">
                <p>{q || mode ? 'No campaigns match the search.' : 'No campaigns in this group.'}</p>
              </section>
            )
          }
        />
      )}
      {list.data?.canCreate ? (
        <NewCampaign
          workspaceId={workspace.id}
          open={creating}
          onClose={() => {
            setCreating(false);
          }}
        />
      ) : null}
    </div>
  );
}

function NewCampaign({ workspaceId, open, onClose }: { workspaceId: string; open: boolean; onClose: () => void }) {
  const navigate = useNavigate();
  const nameId = useId();
  const errorId = useId();
  const formId = useId();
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
    <ConfirmDialog
      open={open}
      title="New campaign"
      confirmLabel="Create draft"
      tone="primary"
      busy={create.isPending}
      confirmDisabled={!isFilled(name)}
      formId={formId}
      error={create.isError ? errorText(create.error) : null}
      onConfirm={() => undefined}
      onClose={() => {
        onClose();
        create.reset();
      }}
    >
      <form
        id={formId}
        className="stack stack--tight"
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
        <p className="field__hint">
          A new campaign starts with individual approval, no audience and no sending mailbox. Nothing is chosen for you.
        </p>
      </form>
    </ConfirmDialog>
  );
}

function rate(part: number, whole: number) {
  if (whole === 0) return null;
  return `${String(Math.round((part / whole) * 1000) / 10)}%`;
}

function CampaignTable({
  workspaceId,
  rows,
  empty,
  canResults,
}: {
  workspaceId: string;
  rows: CampaignSummary[];
  empty: ReactNode;
  canResults: boolean;
}) {
  // Results for campaigns that have handed messages over; drafts have none to show.
  const launched = rows.filter((c) => c.runState !== 'not_launched');
  const results = useQueries({
    queries: launched.map((c) => ({
      queryKey: ['workspace', workspaceId, 'results', 'campaign-row', c.id],
      queryFn: () => getResults(workspaceId, { campaignId: c.id }),
      enabled: canResults,
      staleTime: 60_000,
    })),
  });
  const byId = new Map(launched.map((c, i) => [c.id, results[i]?.data]));
  if (rows.length === 0) return <>{empty}</>;
  return (
    <div className="table-scroll" role="region" aria-label="Campaigns" tabIndex={0}>
      <table className="grid grid--campaigns">
        <thead>
          <tr>
            <th scope="col">Campaign name</th>
            <th scope="col">Status</th>
            <th scope="col" className="num">
              People
            </th>
            {canResults ? (
              <>
                <th
                  scope="col"
                  className="num"
                  title="People whose first email a provider accepted. Acceptance is not delivery."
                >
                  Contacted
                </th>
                <th scope="col" className="num" title="People with a human reply">
                  Replied
                </th>
                <th scope="col" className="num" title="Replies a person marked as positive">
                  Positive
                </th>
                <th scope="col" className="num">
                  Bounced
                </th>
              </>
            ) : null}
            <th scope="col">Sequence</th>
            <th scope="col">Supervision</th>
            <th scope="col">Starts</th>
            <th scope="col">Last change</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const r = byId.get(c.id);
            const contacted = r?.people.acceptedInitial ?? 0;
            return (
              <tr key={c.id}>
                <th scope="row" className="cell-campaign">
                  <Link className="cell-link" to={`/w/${workspaceId}/campaigns/${c.id}`}>
                    {c.name}
                  </Link>
                  <span className="cell-sub">
                    {c.problems === 0 ? 'Setup complete' : `${plural(c.problems, 'item')} to finish`}
                    {', revision '}
                    {n(c.revision)}
                  </span>
                </th>
                <td data-label="Status">
                  {c.runState !== 'not_launched' ? (
                    <Link className="run-link" to={`/w/${workspaceId}/campaigns/${c.id}/sending`}>
                      <span className="status-text" data-tone={RUN_TONE[c.runState]}>
                        {RUN_LABELS[c.runState]}
                      </span>
                    </Link>
                  ) : (
                    <span className="status-text" data-tone={c.problems === 0 ? 'info' : 'warn'}>
                      {c.problems === 0 ? 'Ready to review' : 'Draft'}
                    </span>
                  )}
                </td>
                <td className="num" data-label="People">
                  {n(c.audienceCount)}
                </td>
                {canResults ? (
                  <>
                    <td className="num" data-label="Contacted">
                      {r ? n(contacted) : <span className="faint">–</span>}
                    </td>
                    <td className="num" data-label="Replied">
                      {r ? (
                        <>
                          {n(r.people.replied)}
                          <span className="cell-rate">{rate(r.people.replied, contacted) ?? ''}</span>
                        </>
                      ) : (
                        <span className="faint">–</span>
                      )}
                    </td>
                    <td className="num" data-label="Positive">
                      {r ? n(r.people.positive) : <span className="faint">–</span>}
                    </td>
                    <td className="num" data-label="Bounced">
                      {r ? n(r.people.bounced) : <span className="faint">–</span>}
                    </td>
                  </>
                ) : null}
                <td data-label="Sequence">
                  {c.followUps === 0
                    ? 'Initial only'
                    : c.followUps === 1
                      ? 'Initial + 1 follow-up'
                      : 'Initial + 2 follow-ups'}
                  <span className="cell-sub">{plural(c.senders, 'mailbox', 'mailboxes')}</span>
                </td>
                <td data-label="Supervision">{APPROVAL_MODE_TEXT[c.approvalMode].label}</td>
                <td data-label="Starts">
                  {c.startDate ? formatDay(c.startDate) : <span className="faint">Not set</span>}
                </td>
                <td data-label="Last change">
                  {formatDateTime(c.updatedAt)}
                  {c.updatedBy ? <span className="cell-sub">{c.updatedBy}</span> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
