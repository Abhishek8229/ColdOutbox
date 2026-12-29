import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { GlobalLimitsUpdate, GlobalLimitsView, WorkspaceDetail } from '@coldoutbox/contracts';
import { GLOBAL_LIMITS_TEXT, globalLimitProblem, isLargeIncrease, type GlobalLimitScope } from '@coldoutbox/core';
import { ApiError, getGlobalLimits, saveGlobalLimits, setReportingTimeZone } from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, useDocumentTitle } from '../components/common.tsx';
import { ChevronDownIcon, ChevronRightIcon, SearchIcon, ShieldIcon } from '../components/icons.ts';
import { n, plural } from '../components/leads.tsx';
import { CapacityBar, ZoneSuggestion, limitsKey, untilText } from '../components/send-limits.tsx';
import { sendingKey } from '../components/sending.tsx';

/**
 * Global Sending Limits: one workspace limit, one per sending domain and one per mailbox, shared by
 * every campaign, reply and test. Edits stay on this page until Save, which sends one request; the
 * server checks permissions, values and the version again, and the worker enforces the result.
 */

type Draft = { workspace: string; domains: Record<string, string>; mailboxes: Record<string, string> };

/** The text a field shows for a saved value: empty means the default. */
const shown = (limit: number, inherited: boolean) => (inherited ? '' : String(limit));

function draftFrom(v: GlobalLimitsView): Draft {
  return {
    workspace: String(v.workspace.limit),
    domains: Object.fromEntries(v.domains.map((d) => [d.domain, shown(d.allowance.limit, d.allowance.inherited)])),
    mailboxes: Object.fromEntries(v.mailboxes.map((m) => [m.email, shown(m.allowance.limit, m.allowance.inherited)])),
  };
}

const parse = (text: string): number | null => (text.trim() === '' ? null : Number(text.trim()));

function problemOf(scope: GlobalLimitScope, text: string): string | null {
  if (text.trim() === '') return scope === 'workspace' ? 'Enter a limit.' : null;
  if (!/^\d+$/.test(text.trim())) return 'Enter a whole number.';
  return globalLimitProblem(scope, Number(text.trim()));
}

interface Change {
  scope: GlobalLimitScope;
  key: string;
  from: number;
  to: number | null;
  /** The value that will apply (the default when `to` is null). */
  effective: number;
}

function changesOf(v: GlobalLimitsView, d: Draft): Change[] {
  const out: Change[] = [];
  const ws = parse(d.workspace);
  if (ws !== null && ws !== v.workspace.limit)
    out.push({ scope: 'workspace', key: 'Workspace', from: v.workspace.limit, to: ws, effective: ws });
  for (const row of v.domains) {
    const text = d.domains[row.domain] ?? '';
    if (text === shown(row.allowance.limit, row.allowance.inherited)) continue;
    const to = parse(text);
    out.push({ scope: 'domain', key: row.domain, from: row.allowance.limit, to, effective: to ?? v.ceilings.domain });
  }
  for (const row of v.mailboxes) {
    const text = d.mailboxes[row.email] ?? '';
    if (text === shown(row.allowance.limit, row.allowance.inherited)) continue;
    const to = parse(text);
    out.push({ scope: 'mailbox', key: row.email, from: row.allowance.limit, to, effective: to ?? v.ceilings.mailbox });
  }
  return out;
}

function LimitInput({
  id,
  value,
  placeholder,
  label,
  problem,
  disabled,
  max,
  ceiling,
  onChange,
}: {
  id: string;
  value: string;
  placeholder?: string;
  /** Shown while no custom value is set: the safety ceiling that applies, never a recommendation. */
  ceiling?: number;
  label: string;
  problem: string | null;
  disabled: boolean;
  max: number;
  onChange: (v: string) => void;
}) {
  return (
    <span className="limit-input">
      <label htmlFor={id} className="visually-hidden">
        {label}
      </label>
      <input
        id={id}
        className="input input--compact num"
        inputMode="numeric"
        pattern="[0-9]*"
        min={0}
        max={max}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-problem` : ceiling !== undefined && value === '' ? `${id}-max` : undefined}
        onChange={(e) => {
          onChange(e.target.value.replace(/[^\d]/g, '').slice(0, 4));
        }}
      />
      {problem ? (
        <span id={`${id}-problem`} className="limit-input__problem" role="alert">
          {problem}
        </span>
      ) : ceiling !== undefined && value === '' ? (
        <span id={`${id}-max`} className="limit-input__hint">
          Platform maximum {n(ceiling)}
        </span>
      ) : null}
    </span>
  );
}

/** How many connected domains and mailboxes have their own limit (saved values), the rest on the platform maximum. */
function LimitsSummary({ view }: { view: GlobalLimitsView }) {
  const domains = view.domains.filter((d) => d.mailboxCount > 0);
  const boxes = view.mailboxes.filter((m) => m.mailboxId !== null);
  if (domains.length === 0 && boxes.length === 0) return null;
  const setDomains = domains.filter((d) => !d.allowance.inherited).length;
  const setBoxes = boxes.filter((m) => !m.allowance.inherited).length;
  const complete = setDomains === domains.length && setBoxes === boxes.length;
  return (
    <p
      className="limits-summary"
      data-complete={complete || undefined}
      data-tip="With their own saved limit. The rest use only the platform maximum."
      data-tip-side="bottom"
    >
      <span>
        <strong className="num">
          {n(setDomains)}/{n(domains.length)}
        </strong>{' '}
        domains
      </span>{' '}
      <span aria-hidden="true">·</span>{' '}
      <span>
        <strong className="num">
          {n(setBoxes)}/{n(boxes.length)}
        </strong>{' '}
        mailboxes
      </span>{' '}
      <span>configured</span>
    </p>
  );
}

type BulkTarget = 'mailboxes' | 'domains' | `domain:${string}`;

function BulkPanel({
  view,
  draft,
  onApply,
  onClose,
}: {
  view: GlobalLimitsView;
  draft: Draft;
  onApply: (next: Draft) => void;
  onClose: () => void;
}) {
  const ids = { target: useId(), value: useId(), keep: useId() };
  const [target, setTarget] = useState<BulkTarget>('mailboxes');
  const [value, setValue] = useState('');
  const [keepCustom, setKeepCustom] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const scope: GlobalLimitScope = target === 'domains' ? 'domain' : 'mailbox';
  const problem = value === '' ? null : problemOf(scope, value);
  const rows =
    target === 'domains'
      ? view.domains.map((d) => ({
          key: d.domain,
          current: draft.domains[d.domain] ?? '',
          inherited: d.allowance.inherited,
        }))
      : view.mailboxes
          .filter((m) => target === 'mailboxes' || target === `domain:${m.domain}`)
          .map((m) => ({ key: m.email, current: draft.mailboxes[m.email] ?? '', inherited: m.allowance.inherited }));
  // A row has its own value when it is not the default (saved or typed): kept unless the person chooses otherwise.
  const custom = rows.filter((r) => r.current !== '');
  const affected = rows.filter((r) => (keepCustom ? r.current === '' : true) && r.current !== value);
  const apply = () => {
    const next = structuredClone(draft);
    for (const r of affected) {
      if (target === 'domains') next.domains[r.key] = value;
      else next.mailboxes[r.key] = value;
    }
    onApply(next);
    setConfirming(false);
  };
  return (
    <section className="panel bulk" aria-labelledby={`${ids.target}-title`}>
      <h2 id={`${ids.target}-title`} className="card__title">
        Set many limits at once
      </h2>
      <div className="bulk__row">
        <div className="field">
          <label htmlFor={ids.target}>Apply to</label>
          <select
            id={ids.target}
            className="select select--compact"
            value={target}
            onChange={(e) => {
              setTarget(e.target.value as BulkTarget);
            }}
          >
            <option value="mailboxes">All {plural(view.mailboxes.length, 'mailbox', 'mailboxes')}</option>
            <option value="domains">All {plural(view.domains.length, 'domain')}</option>
            {view.domains.map((d) => (
              <option key={d.domain} value={`domain:${d.domain}`}>
                Mailboxes on {d.domain}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.value}>Limit per {scope === 'domain' ? 'domain' : 'mailbox'}</label>
          <input
            id={ids.value}
            className="input input--compact num"
            inputMode="numeric"
            value={value}
            placeholder={`0–${String(scope === 'domain' ? view.ceilings.domain : view.ceilings.mailbox)}`}
            aria-invalid={problem ? true : undefined}
            onChange={(e) => {
              setValue(e.target.value.replace(/[^\d]/g, '').slice(0, 4));
            }}
          />
        </div>
        <label className="check bulk__keep" htmlFor={ids.keep}>
          <input
            id={ids.keep}
            type="checkbox"
            checked={keepCustom}
            onChange={(e) => {
              setKeepCustom(e.target.checked);
            }}
          />
          Keep the {plural(custom.length, 'row')} that already {custom.length === 1 ? 'has' : 'have'} its own limit
        </label>
      </div>
      {problem ? <p className="notice notice--error">{problem}</p> : null}
      <div className="actions">
        <button type="button" className="btn btn--ghost btn--small" onClick={onClose}>
          Close
        </button>
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={value === '' || problem !== null || affected.length === 0}
          onClick={() => {
            setConfirming(true);
          }}
        >
          {value === '' ? 'Preview' : `Preview ${plural(affected.length, 'change')}`}
        </button>
      </div>
      <ConfirmDialog
        open={confirming}
        title={`Apply ${value} to ${plural(affected.length, scope === 'domain' ? 'domain' : 'mailbox', scope === 'domain' ? 'domains' : 'mailboxes')}?`}
        confirmLabel="Apply to the form"
        tone="primary"
        onConfirm={apply}
        onClose={() => {
          setConfirming(false);
        }}
      >
        <p>These change on the form. Nothing is saved until you choose Save changes.</p>
        <ul className="bulk__preview">
          {affected.slice(0, 12).map((r) => (
            <li key={r.key}>
              <span>{r.key}</span>
              <span className="num">
                {r.current === '' ? 'Not set' : r.current} → {value}
              </span>
            </li>
          ))}
          {affected.length > 12 ? <li className="faint">and {plural(affected.length - 12, 'more')}</li> : null}
        </ul>
        {keepCustom && custom.length > 0 ? (
          <p className="faint">{plural(custom.length, 'row')} with its own limit stay as they are.</p>
        ) : null}
      </ConfirmDialog>
    </section>
  );
}

const ZONES = (() => {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['UTC'];
  }
})();

export function GlobalLimitsPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle('Global sending limits');
  return <LimitsEditor key={workspace.id} workspace={workspace} />;
}

function LimitsEditor({ workspace }: { workspace: WorkspaceDetail }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: limitsKey(workspace.id),
    queryFn: () => getGlobalLimits(workspace.id),
    refetchInterval: 60_000,
  });
  const view = query.data;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState(false);
  const [confirm, setConfirm] = useState<Change[] | null>(null);
  const ids = { ws: useId(), search: useId(), zone: useId() };

  // A refetch never overwrites what the person is typing; a save starts fresh, and so does another
  // workspace (the page is keyed by it).
  const current = draft ?? (view ? draftFrom(view) : null);
  const changes = useMemo(() => (view && current ? changesOf(view, current) : []), [view, current]);
  const dirty = changes.length > 0;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty]);

  const save = useMutation({
    mutationFn: (input: { changes: Change[]; confirm: boolean }) => {
      if (!view) throw new Error('not loaded');
      const body: GlobalLimitsUpdate = {
        expectedVersion: view.version,
        domains: input.changes.filter((c) => c.scope === 'domain').map((c) => ({ domain: c.key, limit: c.to })),
        mailboxes: input.changes.filter((c) => c.scope === 'mailbox').map((c) => ({ email: c.key, limit: c.to })),
        ...(input.changes.some((c) => c.scope === 'workspace')
          ? { workspace: input.changes.find((c) => c.scope === 'workspace')?.to ?? view.workspace.limit }
          : {}),
        confirmIncrease: input.confirm,
      };
      return saveGlobalLimits(workspace.id, body);
    },
    onSuccess: async (next) => {
      client.setQueryData(limitsKey(workspace.id), next);
      setDraft(null);
      setConfirm(null);
      // Campaign previews, the home page and the header read these limits too.
      await client.invalidateQueries({ queryKey: workspaceKey(workspace.id) });
      await client.invalidateQueries({ queryKey: sendingKey(workspace.id) });
    },
  });
  const zone = useMutation({
    mutationFn: (tz: string) => setReportingTimeZone(workspace.id, tz),
    onSuccess: async (next) => {
      client.setQueryData(limitsKey(workspace.id), next);
      await client.invalidateQueries({ queryKey: workspaceKey(workspace.id) });
    },
  });

  if (query.isError) return <ErrorNotice error={query.error} onRetry={() => void query.refetch()} />;
  if (!view || !current) return <SkeletonRows rows={6} label="Loading global limits" />;

  const editable = view.can.edit;
  const problems = [
    problemOf('workspace', current.workspace),
    ...Object.values(current.domains).map((t) => problemOf('domain', t)),
    ...Object.values(current.mailboxes).map((t) => problemOf('mailbox', t)),
  ].filter((p) => p !== null);
  const q = search.trim().toLowerCase();
  const domains = view.domains.filter(
    (d) => !q || d.domain.includes(q) || view.mailboxes.some((m) => m.domain === d.domain && m.email.includes(q)),
  );
  const set = (fn: (d: Draft) => void) => {
    const next = structuredClone(current);
    fn(next);
    setDraft(next);
  };
  const submit = () => {
    const large = changes.filter((c) => isLargeIncrease(c.from, c.effective));
    if (large.length > 0) setConfirm(large);
    else save.mutate({ changes, confirm: false });
  };
  const stale = save.error instanceof ApiError && save.error.code === 'stale_limits';

  return (
    <div className="stack limits-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Global sending limits</h1>
          <p className="limits-intro">
            <ShieldIcon aria-hidden />
            <span>{GLOBAL_LIMITS_TEXT.intro}</span>
          </p>
        </div>
        <Link className="btn btn--secondary btn--small" to={`/w/${workspace.id}/sending/activity`}>
          Sending Activity
        </Link>
      </header>
      {!editable ? (
        <p className="notice">Only workspace owners can change global limits. You can see them and their use.</p>
      ) : null}

      <section className="panel limits-ws" aria-labelledby={`${ids.ws}-title`}>
        <div className="limits-ws__text">
          <h2 id={`${ids.ws}-title`} className="card__title">
            Workspace sending limit
          </h2>
          <p className="panel__fine">{GLOBAL_LIMITS_TEXT.workspace}</p>
        </div>
        <dl className="limits-ws__figures">
          <div>
            <dt>
              <label htmlFor={ids.ws}>Workspace limit</label>
            </dt>
            <dd>
              <LimitInput
                id={ids.ws}
                label="Workspace limit"
                value={current.workspace}
                max={view.ceilings.workspace}
                disabled={!editable}
                problem={problemOf('workspace', current.workspace)}
                onChange={(v) => {
                  set((d) => {
                    d.workspace = v;
                  });
                }}
              />
            </dd>
          </div>
          <div>
            <dt>Used in the last 24 hours</dt>
            <dd className="num">{n(view.workspace.used)}</dd>
          </div>
          <div>
            <dt>Remaining allowance</dt>
            <dd className="num">{n(view.workspace.remaining)}</dd>
          </div>
        </dl>
        <CapacityBar allowance={view.workspace} label="Workspace allowance used" />
        {view.workspace.nextFreeAt ? (
          <p className="panel__fine">
            Limit reached. The next message fits {untilText(view.workspace.nextFreeAt)}, as earlier sends leave the
            24-hour window.
          </p>
        ) : null}
        <p className="panel__fine">
          {GLOBAL_LIMITS_TEXT.rolling} {GLOBAL_LIMITS_TEXT.zero} The platform maximum is {n(view.ceilings.workspace)}.
        </p>
      </section>

      <section className="limits-list" aria-labelledby="limits-domains-title">
        <div className="limits-list__head">
          <div>
            <h2 id="limits-domains-title" className="card__title">
              Sending domain and mailbox limits
            </h2>
            <p className="panel__fine">
              Set your own limit for each domain and mailbox. Without one, only the platform maximum applies (
              {n(view.ceilings.domain)} per domain, {n(view.ceilings.mailbox)} per mailbox): a safety ceiling, not a
              recommended volume. New mailboxes start without a custom limit; a reconnected mailbox keeps its limit and
              its use.
            </p>
            <LimitsSummary view={view} />
          </div>
          <div className="limits-list__tools">
            <div className="toolbar__search">
              <SearchIcon aria-hidden />
              <label htmlFor={ids.search} className="visually-hidden">
                Search domains and mailboxes
              </label>
              <input
                id={ids.search}
                className="input input--compact"
                type="search"
                placeholder="Search"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                }}
              />
            </div>
            {editable && view.mailboxes.length > 0 ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                aria-expanded={bulk}
                onClick={() => {
                  setBulk((b) => !b);
                }}
              >
                Set many at once
              </button>
            ) : null}
          </div>
        </div>
        {bulk ? (
          <BulkPanel
            view={view}
            draft={current}
            onApply={setDraft}
            onClose={() => {
              setBulk(false);
            }}
          />
        ) : null}
        {view.domains.length === 0 ? (
          <div className="empty-state">
            <h3>No sending mailboxes yet</h3>
            <p>Connect a mailbox and it appears here with the default limits.</p>
            <Link className="btn btn--secondary btn--small" to={`/w/${workspace.id}/mailboxes`}>
              Go to Mailboxes
            </Link>
          </div>
        ) : (
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Domain and mailbox limits">
            <table className="grid limits-grid">
              <caption className="visually-hidden">Global limits by sending domain, with their mailboxes</caption>
              <thead>
                <tr>
                  <th scope="col">Domain or mailbox</th>
                  <th scope="col">Limit</th>
                  <th scope="col">Used (24 h)</th>
                  <th scope="col">Remaining</th>
                  <th scope="col" className="limits-grid__bar">
                    <span className="visually-hidden">Use</span>
                  </th>
                </tr>
              </thead>
              {domains.map((d) => {
                const expanded = open.has(d.domain) || q !== '';
                const boxes = view.mailboxes.filter(
                  (m) => m.domain === d.domain && (!q || m.email.includes(q) || d.domain.includes(q)),
                );
                const text = current.domains[d.domain] ?? '';
                return (
                  <tbody key={d.domain} className="limits-grid__group">
                    <tr className="limits-grid__domain">
                      <th scope="row">
                        <button
                          type="button"
                          className="limits-grid__toggle"
                          aria-expanded={expanded}
                          onClick={() => {
                            setOpen((s) => {
                              const next = new Set(s);
                              if (next.has(d.domain)) next.delete(d.domain);
                              else next.add(d.domain);
                              return next;
                            });
                          }}
                        >
                          {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
                          <span className="limits-grid__name">{d.domain}</span>
                          <span className="faint">{plural(d.mailboxCount, 'mailbox', 'mailboxes')}</span>
                        </button>
                      </th>
                      <td data-label="Limit">
                        <LimitInput
                          id={`dom-${d.domain}`}
                          label={`Limit for ${d.domain}`}
                          value={text}
                          placeholder="Not set"
                          ceiling={view.ceilings.domain}
                          max={view.ceilings.domain}
                          disabled={!editable}
                          problem={problemOf('domain', text)}
                          onChange={(v) => {
                            set((x) => {
                              x.domains[d.domain] = v;
                            });
                          }}
                        />
                      </td>
                      <td className="num" data-label="Used (24 h)">
                        {n(d.allowance.used)}
                      </td>
                      <td className="num" data-label="Remaining">
                        {n(d.allowance.remaining)}
                      </td>
                      <td>
                        <CapacityBar allowance={d.allowance} label={`${d.domain} allowance used`} />
                      </td>
                    </tr>
                    {expanded
                      ? boxes.map((m) => {
                          const t = current.mailboxes[m.email] ?? '';
                          return (
                            <tr key={m.email} className="limits-grid__mailbox">
                              <th scope="row">
                                <span className="limits-grid__name">{m.email}</span>
                                <span className="badges">
                                  {m.status === null ? (
                                    <span className="badge" data-tone="muted">
                                      History only
                                    </span>
                                  ) : m.status !== 'connected' ? (
                                    <span className="badge" data-tone="warn">
                                      {m.status.replace(/_/g, ' ')}
                                    </span>
                                  ) : null}
                                  {m.simulated ? (
                                    <span className="badge" data-tone="info">
                                      Simulated
                                    </span>
                                  ) : null}
                                </span>
                              </th>
                              <td data-label="Limit">
                                <LimitInput
                                  id={`box-${m.email}`}
                                  label={`Limit for ${m.email}`}
                                  value={t}
                                  placeholder="Not set"
                                  ceiling={view.ceilings.mailbox}
                                  max={view.ceilings.mailbox}
                                  disabled={!editable}
                                  problem={problemOf('mailbox', t)}
                                  onChange={(v) => {
                                    set((x) => {
                                      x.mailboxes[m.email] = v;
                                    });
                                  }}
                                />
                              </td>
                              <td className="num" data-label="Used (24 h)">
                                {n(m.allowance.used)}
                              </td>
                              <td className="num" data-label="Remaining">
                                {n(m.allowance.remaining)}
                              </td>
                              <td>
                                <CapacityBar allowance={m.allowance} label={`${m.email} allowance used`} />
                              </td>
                            </tr>
                          );
                        })
                      : null}
                  </tbody>
                );
              })}
            </table>
          </div>
        )}
      </section>

      <section className="panel limits-zone">
        <div>
          <h2 className="card__title">
            <label htmlFor={ids.zone}>Reporting time zone</label>
          </h2>
          <p className="panel__fine">
            Sending Activity counts calendar days (“sent today”) in this zone. It never changes campaign schedules or
            limits.{view.reportingTimeZoneChosen ? '' : ' Not chosen yet: UTC.'}
          </p>
        </div>
        <select
          id={ids.zone}
          className="select select--compact"
          value={view.reportingTimeZone}
          disabled={!editable || zone.isPending}
          onChange={(e) => {
            zone.mutate(e.target.value);
          }}
        >
          {(ZONES.includes(view.reportingTimeZone) ? ZONES : [view.reportingTimeZone, ...ZONES]).map((z) => (
            <option key={z} value={z}>
              {z}
            </option>
          ))}
        </select>
        {zone.isError ? <p className="notice notice--error">{errorText(zone.error)}</p> : null}
        <ZoneSuggestion workspaceId={workspace.id} chosen={view.reportingTimeZoneChosen} canEdit={editable} />
      </section>

      {editable && (dirty || save.isError) ? (
        <div className="limits-savebar" role="region" aria-label="Unsaved changes">
          <p>
            <strong>{plural(changes.length, 'unsaved change')}</strong>
            {problems.length > 0 ? (
              <span className="faint"> · fix {plural(problems.length, 'value')} first</span>
            ) : null}
          </p>
          {save.isError ? (
            <p className="notice notice--error" role="alert">
              {stale
                ? 'Someone else changed these limits. Discard to load their values, then try again.'
                : errorText(save.error)}
            </p>
          ) : null}
          <div className="actions">
            <button
              type="button"
              className="btn btn--ghost btn--small"
              disabled={save.isPending}
              onClick={() => {
                setDraft(null);
                save.reset();
                if (stale) void query.refetch();
              }}
            >
              Discard changes
            </button>
            <button
              type="button"
              className="btn btn--primary btn--small"
              disabled={!dirty || problems.length > 0 || save.isPending}
              onClick={submit}
            >
              {save.isPending ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirm !== null}
        title="Raise these limits?"
        confirmLabel="Save the higher limits"
        tone="primary"
        busy={save.isPending}
        error={save.isError ? errorText(save.error) : null}
        onConfirm={() => {
          save.mutate({ changes, confirm: true });
        }}
        onClose={() => {
          setConfirm(null);
        }}
      >
        <p>More messages could leave each day. Campaign limits, gradual sending and approvals still apply.</p>
        <ul className="bulk__preview">
          {(confirm ?? []).map((c) => (
            <li key={`${c.scope}:${c.key}`}>
              <span>{c.key}</span>
              <span className="num">
                {n(c.from)} → {n(c.effective)}
                {c.to === null ? ' (platform maximum)' : ''}
              </span>
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </div>
  );
}
