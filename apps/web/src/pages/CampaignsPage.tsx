import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ComponentType,
  type ReactNode,
  type RefObject,
  type SVGProps,
} from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { CampaignSummary } from '@coldoutbox/contracts';
import { APPROVAL_MODE_TEXT, DEFAULT_WRITING_METHOD, type ApprovalMode, type WritingMethod } from '@coldoutbox/core';
import { createCampaign, deleteCampaign, getResults, listCampaigns } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import {
  ApprovalsIcon,
  ArrowRightIcon,
  ColumnsIcon,
  EditIcon,
  TrashIcon,
  FilterIcon,
  InfoIcon,
  LeadsIcon,
  MailXIcon,
  MoreIcon,
  PlusIcon,
  ReplyIcon,
  ResultsIcon,
  SendIcon,
  ThumbsUpIcon,
} from '../components/icons.ts';
import { formatDay, n, plural } from '../components/leads.tsx';
import { SupervisionPicker, WritingMethodPicker } from '../components/writing-method.tsx';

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

/** Columns a person may hide. Name, status, the recorded results and the actions always show. */
type OptionalColumn = 'people' | 'sequence' | 'supervision' | 'starts' | 'changed';
const OPTIONAL_COLUMNS: { id: OptionalColumn; label: string }[] = [
  { id: 'people', label: 'People' },
  { id: 'sequence', label: 'Sequence' },
  { id: 'supervision', label: 'Supervision' },
  { id: 'starts', label: 'Starts' },
  { id: 'changed', label: 'Last change' },
];
const COLUMNS_STORAGE = 'coldoutbox:campaign-columns';

function readHidden(): Set<OptionalColumn> {
  try {
    const raw = localStorage.getItem(COLUMNS_STORAGE);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return new Set();
    return new Set(OPTIONAL_COLUMNS.map((c) => c.id).filter((id) => parsed.includes(id)));
  } catch {
    return new Set();
  }
}

function useHiddenColumns() {
  const [hidden, setHidden] = useState<Set<OptionalColumn>>(readHidden);
  const toggle = (id: OptionalColumn, show: boolean) => {
    setHidden((cur) => {
      const next = new Set(cur);
      if (show) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem(COLUMNS_STORAGE, JSON.stringify([...next]));
      } catch {
        // Storage can be unavailable (private mode); the choice then lasts for this visit only.
      }
      return next;
    });
  };
  return { hidden, toggle };
}

/** Closes this page's open menus on a click elsewhere or Escape, returning focus to the menu's button. */
function useMenuDismiss(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const openMenus = () => [...(root.current?.querySelectorAll<HTMLDetailsElement>('details.menu[open]') ?? [])];
    const onPointer = (e: PointerEvent) => {
      for (const m of openMenus()) if (!m.contains(e.target as Node)) m.open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      for (const m of openMenus()) {
        m.open = false;
        m.querySelector('summary')?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [root]);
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
  const { hidden, toggle } = useHiddenColumns();
  const rootRef = useRef<HTMLDivElement>(null);
  useMenuDismiss(rootRef);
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
  const startCreating = () => {
    setCreating(true);
  };

  return (
    <div ref={rootRef} className="stack campaigns-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Campaigns</h1>
          <p className="tool-head__lead">Plan, approve and launch. Nothing sends until you confirm.</p>
        </div>
        {list.data?.canCreate ? (
          <div className="actions">
            <button type="button" className="btn btn--primary" onClick={startCreating}>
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
        <div className="toolbar campaign-tools">
          <details className="menu">
            <summary
              className="btn btn--secondary btn--icon campaign-tools__button"
              aria-label={
                mode ? `Filter: ${APPROVAL_MODE_TEXT[mode as keyof typeof APPROVAL_MODE_TEXT].label}` : 'Filter'
              }
              data-tip="Filter by supervision"
              data-tip-side="bottom"
              data-active={mode ? '' : undefined}
            >
              <FilterIcon aria-hidden />
            </summary>
            <div className="menu__panel campaign-tools__panel">
              <label className="menu__legend" htmlFor={`${searchId}-mode`}>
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
            </div>
          </details>
          <div className="toolbar__search">
            <label htmlFor={searchId} className="visually-hidden">
              Search campaigns
            </label>
            <input
              id={searchId}
              type="search"
              className="input"
              placeholder="Search campaigns"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
              }}
            />
          </div>
          <details className="menu">
            <summary
              className="btn btn--secondary btn--icon campaign-tools__button"
              aria-label="Columns"
              data-tip="Show or hide columns"
              data-tip-side="bottom"
              data-active={hidden.size > 0 ? '' : undefined}
            >
              <ColumnsIcon aria-hidden />
            </summary>
            <fieldset className="menu__panel campaign-tools__panel">
              <legend className="menu__legend">Show columns</legend>
              {OPTIONAL_COLUMNS.map((col) => (
                <label key={col.id} className="check">
                  <input
                    type="checkbox"
                    checked={!hidden.has(col.id)}
                    onChange={(e) => {
                      toggle(col.id, e.target.checked);
                    }}
                  />
                  {col.label}
                </label>
              ))}
            </fieldset>
          </details>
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
          hidden={hidden}
          canResults={workspace.permissions.includes('results.view')}
          canDelete={list.data.canCreate}
          empty={
            list.data.campaigns.length === 0 && tab === 'all' ? (
              <section className="empty-state campaigns-empty" aria-labelledby="no-campaigns">
                <span className="campaigns-empty__icon" aria-hidden="true">
                  <SendIcon />
                </span>
                <h2 id="no-campaigns">No campaigns yet</h2>
                <p>
                  {list.data.canCreate
                    ? 'Create your first campaign. You can save it half-done and come back later.'
                    : 'Owners and operators create campaigns; you can review and approve their drafts.'}
                </p>
                {list.data.canCreate ? (
                  <button type="button" className="btn btn--primary" onClick={startCreating}>
                    <PlusIcon aria-hidden />
                    Create campaign
                  </button>
                ) : null}
              </section>
            ) : (
              <section className="empty-state empty-state--inline campaigns-empty" aria-label="No campaigns here">
                <p>{q || mode ? 'No campaigns match the search.' : 'No campaigns in this group.'}</p>
                {q || mode ? (
                  <button
                    type="button"
                    className="btn btn--secondary btn--small"
                    onClick={() => {
                      setQ('');
                      setMode('');
                    }}
                  >
                    Clear search
                  </button>
                ) : null}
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
  const client = useQueryClient();
  const nameId = useId();
  const errorId = useId();
  const formId = useId();
  const [name, setName] = useState('');
  const [touched, setTouched] = useState(false);
  const [mode, setMode] = useState<ApprovalMode>('individual');
  const [method, setMethod] = useState<WritingMethod>(DEFAULT_WRITING_METHOD);
  const missing = touched && !isFilled(name);
  const create = useMutation({
    mutationFn: () =>
      createCampaign(workspaceId, name.trim(), Intl.DateTimeFormat().resolvedOptions().timeZone || undefined, {
        approvalMode: mode,
        writingMethod: method,
      }),
    onSuccess: (c) => {
      // The list must show the new campaign when the person comes back to it.
      void client.invalidateQueries({ queryKey: campaignsKey(workspaceId) });
      void navigate(`/w/${workspaceId}/campaigns/${c.id}?step=audience`);
    },
  });
  return (
    <ConfirmDialog
      open={open}
      title="New campaign"
      confirmLabel="Create draft"
      tone="primary"
      wide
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
        className="new-campaign"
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
            placeholder="For example: Backend roles, spring outreach"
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
        <SupervisionPicker value={mode} onChange={setMode} disabled={create.isPending} />
        <WritingMethodPicker
          workspaceId={workspaceId}
          value={method}
          onChange={setMethod}
          disabled={create.isPending}
        />
        <p className="field__hint">
          You can change both later. Audience, senders and schedule come next; nothing is sent from here.
        </p>
      </form>
    </ConfirmDialog>
  );
}

function rate(part: number, whole: number) {
  if (whole === 0) return null;
  return `${String(Math.round((part / whole) * 1000) / 10)}%`;
}

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/** A column heading with its metric tone, the same colour the metric has on every other screen. */
function MetricHead({
  icon: Glyph,
  tone,
  label,
  definition,
  numeric = true,
}: {
  icon: Icon;
  tone: string;
  label: string;
  definition: string;
  numeric?: boolean;
}) {
  return (
    <th scope="col" className={numeric ? 'num' : undefined}>
      <span className="metric-head" data-tone={tone} data-tip={label} data-tip-sub={definition} data-tip-side="bottom">
        <Glyph aria-hidden className="metric-head__icon" />
        {label}
        <InfoIcon aria-hidden className="metric-head__info" />
      </span>
    </th>
  );
}

function CampaignTable({
  workspaceId,
  rows,
  empty,
  hidden,
  canResults,
  canDelete,
}: {
  workspaceId: string;
  rows: CampaignSummary[];
  empty: ReactNode;
  hidden: Set<OptionalColumn>;
  canResults: boolean;
  canDelete: boolean;
}) {
  const [deleting, setDeleting] = useState<CampaignSummary | null>(null);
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
  // Rows enter one after another on the first render with data only; later filtering is instant.
  const [entering, setEntering] = useState(true);
  useEffect(() => {
    const t = window.setTimeout(() => {
      setEntering(false);
    }, 700);
    return () => {
      window.clearTimeout(t);
    };
  }, []);
  const show = (c: OptionalColumn) => !hidden.has(c);
  if (rows.length === 0) return <>{empty}</>;
  return (
    <div className="table-scroll campaigns-table" role="region" aria-label="Campaigns" tabIndex={0}>
      <table className="grid grid--campaigns" data-entering={entering ? '' : undefined}>
        <thead>
          <tr>
            <th scope="col">Campaign name</th>
            <th scope="col">Status</th>
            {show('people') ? (
              <MetricHead icon={LeadsIcon} tone="people" label="People" definition="People in the campaign audience" />
            ) : null}
            {canResults ? (
              <>
                <MetricHead
                  icon={SendIcon}
                  tone="accepted"
                  label="Contacted"
                  definition="People whose first email a provider accepted. Acceptance is not delivery."
                />
                <MetricHead
                  icon={ReplyIcon}
                  tone="replied"
                  label="Replied"
                  definition="People with a human reply, and their share of those contacted"
                />
                <MetricHead
                  icon={ThumbsUpIcon}
                  tone="positive"
                  label="Positive"
                  definition="Replies a person marked as positive"
                />
                <MetricHead
                  icon={MailXIcon}
                  tone="bounced"
                  label="Bounced"
                  definition="People whose address a provider reported as failing"
                />
              </>
            ) : null}
            {show('sequence') ? <th scope="col">Sequence</th> : null}
            {show('supervision') ? <th scope="col">Supervision</th> : null}
            {show('starts') ? <th scope="col">Starts</th> : null}
            {show('changed') ? <th scope="col">Last change</th> : null}
            <th scope="col" className="cell-actions">
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c, i) => {
            const r = byId.get(c.id);
            const contacted = r?.people.acceptedInitial ?? 0;
            const draft = c.runState === 'not_launched';
            const builder = `/w/${workspaceId}/campaigns/${c.id}`;
            const sending = `${builder}/sending`;
            return (
              <tr key={c.id} style={{ '--row': Math.min(i, 12) } as CSSProperties}>
                <th scope="row" className="cell-campaign">
                  <Link className="cell-link" to={builder}>
                    {c.name}
                  </Link>
                  <span className="cell-sub">
                    {c.problems === 0 ? 'Setup complete' : `${plural(c.problems, 'item')} to finish`}
                    {', revision '}
                    {n(c.revision)}
                  </span>
                </th>
                <td data-label="Status">
                  {!draft ? (
                    <Link className="run-link" to={sending}>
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
                {show('people') ? (
                  <td className="num" data-label="People">
                    {n(c.audienceCount)}
                  </td>
                ) : null}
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
                {show('sequence') ? (
                  <td data-label="Sequence">
                    {c.followUps === 0 ? 'No follow-ups' : c.followUps === 1 ? '1 follow-up' : '2 follow-ups'}
                    <span className="cell-sub">{plural(c.senders, 'mailbox', 'mailboxes')}</span>
                  </td>
                ) : null}
                {show('supervision') ? (
                  <td data-label="Supervision">{APPROVAL_MODE_TEXT[c.approvalMode].label}</td>
                ) : null}
                {show('starts') ? (
                  <td data-label="Starts">
                    {c.startDate ? formatDay(c.startDate) : <span className="faint">Not set</span>}
                  </td>
                ) : null}
                {show('changed') ? (
                  <td data-label="Last change">
                    {formatDateTime(c.updatedAt)}
                    {c.updatedBy ? <span className="cell-sub">{c.updatedBy}</span> : null}
                  </td>
                ) : null}
                <td className="cell-actions">
                  <div className="row-actions">
                    <Link
                      className={`btn btn--small ${draft ? 'btn--secondary' : 'btn--ghost'}`}
                      to={draft ? builder : sending}
                      aria-label={`${draft ? 'Continue draft' : 'Open'}: ${c.name}`}
                    >
                      {draft ? 'Continue draft' : 'Open'}
                      <ArrowRightIcon aria-hidden />
                    </Link>
                    <RowMenu label={`More for ${c.name}`}>
                      <Link className="row-menu__item" to={builder}>
                        <EditIcon aria-hidden />
                        {draft ? 'Edit campaign' : 'Campaign settings'}
                      </Link>
                      {!draft ? (
                        <Link className="row-menu__item" to={sending}>
                          <SendIcon aria-hidden />
                          Sending
                        </Link>
                      ) : null}
                      <Link className="row-menu__item" to={`/w/${workspaceId}/approvals?campaign=${c.id}`}>
                        <ApprovalsIcon aria-hidden />
                        Approvals
                      </Link>
                      {canResults && !draft ? (
                        <Link className="row-menu__item" to={`/w/${workspaceId}/results?campaign=${c.id}`}>
                          <ResultsIcon aria-hidden />
                          Results
                        </Link>
                      ) : null}
                      {canDelete ? (
                        <button
                          type="button"
                          className="row-menu__item row-menu__item--danger"
                          onClick={() => {
                            setDeleting(c);
                          }}
                        >
                          <TrashIcon aria-hidden />
                          Delete campaign
                        </button>
                      ) : null}
                    </RowMenu>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {deleting ? (
        <DeleteCampaign
          workspaceId={workspaceId}
          campaign={deleting}
          onClose={() => {
            setDeleting(null);
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Delete one campaign after the person types "delete". Pending sends are cancelled on the server
 * first; leads, lists, sent messages, outreach history and do-not-contact entries are kept.
 */
function DeleteCampaign({
  workspaceId,
  campaign,
  onClose,
}: {
  workspaceId: string;
  campaign: CampaignSummary;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const inputId = useId();
  const [typed, setTyped] = useState('');
  const sending = campaign.runState === 'running' || campaign.runState === 'paused';
  const remove = useMutation({
    mutationFn: () => deleteCampaign(workspaceId, campaign.id, campaign.revision),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: campaignsKey(workspaceId) });
      void client.invalidateQueries({ queryKey: ['workspace', workspaceId, 'approvals'] });
      onClose();
    },
  });
  const confirmed = typed.trim().toLowerCase() === 'delete';
  return (
    <ConfirmDialog
      open
      title={`Delete “${campaign.name}”?`}
      confirmLabel="Confirm deletion"
      tone="danger"
      busy={remove.isPending}
      confirmDisabled={!confirmed}
      error={remove.error ? errorText(remove.error) : null}
      onConfirm={() => {
        if (confirmed) remove.mutate();
      }}
      onClose={onClose}
    >
      <div className="stack stack--tight">
        <p>
          The campaign, its drafts and approvals disappear from ColdOutbox.{' '}
          {sending
            ? 'It is sending now: every message not yet handed to a provider is cancelled and never sent.'
            : 'Nothing will be sent from it.'}
        </p>
        <p className="faint">
          Your leads, lists, messages already sent, replies, outreach history and do-not-contact entries are kept.
        </p>
        <div className="field">
          <label htmlFor={inputId}>
            Type <strong>delete</strong> to confirm
          </label>
          <input
            id={inputId}
            className="input"
            value={typed}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => {
              setTyped(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && confirmed && !remove.isPending) remove.mutate();
            }}
          />
        </div>
      </div>
    </ConfirmDialog>
  );
}

/**
 * A row's secondary actions. The panel is placed against the viewport so the
 * table's horizontal scroll never clips it; it closes on scroll, Escape or a click elsewhere.
 */
function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  const [pos, setPos] = useState<{ top: number; right: number; up: boolean } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (!pos) return;
    const close = () => {
      setPos(null);
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !button.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
        button.current?.focus();
      }
    };
    panel.current?.querySelector<HTMLElement>('a, button')?.focus();
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [pos]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn btn--ghost btn--icon btn--small"
        aria-label={label}
        aria-haspopup="true"
        aria-expanded={pos !== null}
        aria-controls={pos ? panelId : undefined}
        onClick={() => {
          if (pos) {
            setPos(null);
            return;
          }
          const r = button.current?.getBoundingClientRect();
          if (!r) return;
          const up = window.innerHeight - r.bottom < 220;
          setPos({ top: up ? r.top - 6 : r.bottom + 6, right: window.innerWidth - r.right, up });
        }}
      >
        <MoreIcon aria-hidden />
      </button>
      {pos
        ? createPortal(
            <div
              ref={panel}
              id={panelId}
              className="row-menu__panel"
              data-up={pos.up ? '' : undefined}
              style={{ top: pos.top, right: pos.right }}
              onClick={() => {
                setPos(null);
              }}
            >
              {children}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
