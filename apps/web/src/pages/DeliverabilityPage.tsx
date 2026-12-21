import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { DeliverabilityOverview, MailboxReadinessView, SenderDomainView } from '@coldoutbox/contracts';
import {
  AUTHENTICATION_EVIDENCE_TEXT,
  BLOCKLIST_ERROR_TEXT,
  BLOCKLIST_TEXT,
  CHECK_LABELS,
  READINESS_DISCLAIMER,
  READINESS_OVERALL_TEXT,
  isDkimSelector,
  type ReadinessItemStatus,
} from '@coldoutbox/core';
import {
  checkDomainsNow,
  getDeliverability,
  refreshBlocklist,
  removeHetrixToolsKey,
  saveHetrixToolsKey,
  setDkimSelectors,
} from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { FieldError, RequiredLabel, isFilled, requiredInputProps } from '../components/fields.tsx';
import { Badge, n, plural, type Tone } from '../components/leads.tsx';
import { CheckBadge, EventList, HoldList } from '../components/protection.tsx';
import { ago, providerLabel } from '../mail-text.ts';

export const deliverabilityKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'deliverability'] as const;

const ITEM_TONE: Record<ReadinessItemStatus, Tone> = { ok: 'ok', attention: 'warn', blocked: 'down', unknown: 'muted' };
const ITEM_LABEL: Record<ReadinessItemStatus, string> = {
  ok: 'OK',
  attention: 'Attention',
  blocked: 'Blocked',
  unknown: 'Unknown',
};
const OVERALL_TONE: Record<MailboxReadinessView['readiness']['overall'], Tone> = {
  blocked: 'down',
  needs_attention: 'warn',
  incomplete: 'muted',
  no_known_problems: 'ok',
};

/**
 * Deliverability (1.03, 1.17, 2.05, 2.07): each sending domain's published
 * records and blocklist results, holds on mailboxes and domains, and each
 * mailbox's readiness from the evidence ColdOutbox has. No score, and no
 * promise that mail is delivered.
 */
export function DeliverabilityPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Deliverability · ${workspace.name}`);
  const client = useQueryClient();
  const canCheck = workspace.permissions.includes('deliverability.check');
  const canManage = workspace.permissions.includes('deliverability.manage');
  const fastUntil = useRef(0);
  const [announcement, setAnnouncement] = useState('');

  const overview = useQuery({
    queryKey: deliverabilityKey(workspace.id),
    queryFn: () => getDeliverability(workspace.id),
    refetchInterval: (q) =>
      q.state.data?.domains.some((d) => d.checking) || Date.now() < fastUntil.current ? 3_000 : 60_000,
  });
  const refresh = () => {
    fastUntil.current = Date.now() + 30_000;
    return client.invalidateQueries({ queryKey: deliverabilityKey(workspace.id) });
  };
  const check = useMutation({
    mutationFn: () => checkDomainsNow(workspace.id),
    onSuccess: async () => {
      setAnnouncement('Domain checks started. Results appear here in a few seconds.');
      await refresh();
    },
  });
  const blocklist = useMutation({
    mutationFn: () => refreshBlocklist(workspace.id),
    onSuccess: async () => {
      setAnnouncement('Reading blocklist results.');
      await refresh();
    },
  });

  const data = overview.data;
  return (
    <div className="stack">
      <header className="page-head">
        <p className="eyebrow">{workspace.name}</p>
        <h1>Deliverability</h1>
        <p className="lead">
          What your sending domains publish, what blocklist monitoring reports, and what stands between each mailbox and
          sending. ColdOutbox shows the evidence it has and says when evidence is missing. It never invents a reputation
          score.
        </p>
        <p>
          <Link className="btn btn--secondary btn--small" to={`/w/${workspace.id}/deliverability/placement-tests`}>
            Manual placement tests
          </Link>
        </p>
      </header>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      {overview.isPending ? (
        <SkeletonRows rows={5} label="Loading deliverability" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : !data || data.domains.length === 0 ? (
        <section className="empty-state" aria-labelledby="no-domains">
          <h2 id="no-domains">No sending domains yet.</h2>
          <p>
            Domains appear here once a mailbox is connected. Their SPF, DKIM, DMARC and MX records are then checked
            automatically.
          </p>
          <Link className="btn btn--primary" to={`/w/${workspace.id}/mailboxes`}>
            Go to Mailboxes
          </Link>
        </section>
      ) : (
        <>
          <ModeNotices data={data} />
          <div className="actions">
            {canCheck && data.dnsChecks !== 'off' ? (
              <button
                type="button"
                className="btn btn--primary"
                aria-busy={check.isPending}
                onClick={() => {
                  if (!check.isPending) check.mutate();
                }}
              >
                {check.isPending ? 'Starting…' : 'Check domains now'}
              </button>
            ) : null}
            {canCheck && data.blocklist.mode !== 'off' && data.blocklist.configured ? (
              <button
                type="button"
                className="btn btn--secondary"
                aria-busy={blocklist.isPending}
                onClick={() => {
                  if (!blocklist.isPending) blocklist.mutate();
                }}
              >
                {blocklist.isPending ? 'Starting…' : 'Read blocklist results'}
              </button>
            ) : null}
          </div>
          {check.isError ? <p className="notice notice--error">{errorText(check.error)}</p> : null}
          {blocklist.isError ? <p className="notice notice--error">{errorText(blocklist.error)}</p> : null}

          <section aria-labelledby="readiness-title" className="stack stack--tight">
            <h2 id="readiness-title">Mailbox readiness</h2>
            <p className="faint">{READINESS_DISCLAIMER}</p>
            <div className="readiness-grid">
              {data.mailboxes.map((m) => (
                <MailboxReadinessCard
                  key={m.id}
                  mailbox={m}
                  workspaceId={workspace.id}
                  onChanged={() => void refresh()}
                />
              ))}
            </div>
          </section>

          <section aria-labelledby="domains-title" className="stack stack--tight">
            <h2 id="domains-title">Domain health</h2>
            <p className="faint">{AUTHENTICATION_EVIDENCE_TEXT}</p>
            {data.domains.map((d) => (
              <DomainHealthCard
                key={d.domain}
                domain={d}
                workspaceId={workspace.id}
                canManage={canManage}
                blocklistMode={data.blocklist.mode}
                onChanged={() => void refresh()}
              />
            ))}
          </section>

          <section className="card" aria-labelledby="failures-title">
            <div className="card__head">
              <h2 id="failures-title" className="card__title">
                Delivery reports
              </h2>
              <p className="readout">Latest {n(data.failures.length)}</p>
            </div>
            <p className="faint">
              Bounces and provider refusals found in connected mailboxes, sorted into permanent failures, temporary
              delays, sender restrictions and unclear results. Each report is acted on once.
            </p>
            <EventList
              workspaceId={workspace.id}
              events={data.failures}
              label="Delivery reports"
              empty="No delivery reports found in the connected mailboxes."
            />
          </section>

          <BlocklistSettingsCard
            data={data}
            workspaceId={workspace.id}
            canManage={canManage}
            onChanged={() => void refresh()}
          />
        </>
      )}
    </div>
  );
}

function ModeNotices({ data }: { data: DeliverabilityOverview }) {
  return (
    <>
      {data.dnsChecks === 'off' ? (
        <div className="notice notice--warn">
          <p>DNS checks are turned off on this server (DOMAIN_CHECKS=off), so domain records are not checked.</p>
        </div>
      ) : data.dnsChecks === 'fixture' ? (
        <div className="notice">
          <p>
            <strong>Test answers.</strong> This server answers DNS lookups with fixed test results.
          </p>
        </div>
      ) : null}
      {data.blocklist.mode === 'simulated' ? (
        <div className="notice">
          <p>
            <strong>Simulated blocklist results.</strong> No HetrixTools account is used. Results are fixed examples for
            development and say nothing about your real domains.
          </p>
        </div>
      ) : null}
    </>
  );
}

function MailboxReadinessCard({
  mailbox: m,
  workspaceId,
  onChanged,
}: {
  mailbox: MailboxReadinessView;
  workspaceId: string;
  onChanged: () => void;
}) {
  const id = useId();
  const overall = READINESS_OVERALL_TEXT[m.readiness.overall];
  return (
    <section className="card readiness" aria-labelledby={id}>
      <div className="card__head">
        <h3 id={id} className="card__title cell-mono">
          {m.email}
        </h3>
        <Badge tone={OVERALL_TONE[m.readiness.overall]}>{overall.label}</Badge>
      </div>
      <p className="faint">
        {providerLabel(m.provider)}
        {m.simulated ? ' · simulated' : ''} · {overall.explanation}
      </p>
      <ul className="readiness__items" aria-label={`Readiness of ${m.email}`}>
        {m.readiness.items.map((item) => (
          <li key={item.key} className="readiness__item">
            <Badge tone={ITEM_TONE[item.status]}>{ITEM_LABEL[item.status]}</Badge>
            <div>
              <p>
                <strong>{item.label}</strong>. {item.text}
              </p>
              {item.action ? <p className="faint">Next step: {item.action}</p> : null}
            </div>
          </li>
        ))}
      </ul>
      {m.holds.length > 0 ? (
        <HoldList
          workspaceId={workspaceId}
          holds={m.holds}
          onChanged={onChanged}
          label={`Holds on ${m.email}`}
          empty=""
        />
      ) : null}
    </section>
  );
}

function DomainHealthCard({
  domain: d,
  workspaceId,
  canManage,
  blocklistMode,
  onChanged,
}: {
  domain: SenderDomainView;
  workspaceId: string;
  canManage: boolean;
  blocklistMode: DeliverabilityOverview['blocklist']['mode'];
  onChanged: () => void;
}) {
  const id = useId();
  const bl = d.blocklist;
  const blTone: Tone =
    bl.state === 'listed'
      ? 'down'
      : bl.state === 'not_listed'
        ? 'ok'
        : bl.state === 'stale' || bl.state === 'error'
          ? 'warn'
          : 'muted';
  return (
    <section className="card domain-health" aria-labelledby={id}>
      <div className="card__head">
        <h3 id={id} className="card__title">
          {d.domain}
        </h3>
        <p className="readout">
          {plural(d.mailboxes, 'mailbox', 'mailboxes')} · {d.providers.map(providerLabel).join(', ')}
        </p>
      </div>
      <p className="faint" aria-busy={d.checking}>
        {d.checking
          ? 'Checking now…'
          : d.health
            ? `Records last checked ${ago(d.health.checkedAt)} (${formatDateTime(d.health.checkedAt)})${d.health.method === 'fixture' ? ' with test answers' : d.health.method === 'none' ? ', not looked up' : ''}.`
            : 'Not checked yet.'}
      </p>
      {d.health ? (
        <div className="table-scroll" role="region" aria-label={`DNS records of ${d.domain}`} tabIndex={0}>
          <table className="grid health-table">
            <thead>
              <tr>
                <th scope="col">Record</th>
                <th scope="col">Result</th>
                <th scope="col">What ColdOutbox found</th>
                <th scope="col">Next step</th>
              </tr>
            </thead>
            <tbody>
              {d.health.checks.map((c) => (
                <tr key={c.check}>
                  <th scope="row" data-label="Record">
                    <abbr title={CHECK_LABELS[c.check].meaning}>{CHECK_LABELS[c.check].name}</abbr>
                    <span className="cell-sub">{CHECK_LABELS[c.check].meaning}</span>
                  </th>
                  <td data-label="Result">
                    <CheckBadge status={c.status} />
                  </td>
                  <td data-label="What ColdOutbox found">
                    {c.summary}
                    {c.records.length > 0 ? (
                      <details className="records">
                        <summary>Published value{c.records.length === 1 ? '' : 's'}</summary>
                        <ul className="plain-list">
                          {c.records.map((r) => (
                            <li key={r} className="cell-mono">
                              {r}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </td>
                  <td data-label="Next step">{c.recommendation ?? <span className="faint">Nothing needed.</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="evidence-split">
        <div>
          <h4 className="drawer__heading">Message authentication results</h4>
          <p className="faint">
            ColdOutbox records message authentication only from manual placement tests a person observed. Until one is
            recorded for this domain, it cannot say that SPF, DKIM or DMARC pass. Results are listed under Manual
            placement tests.
          </p>
        </div>
        <div>
          <h4 className="drawer__heading">Blocklists (HetrixTools)</h4>
          <p>
            <Badge tone={blTone}>{BLOCKLIST_TEXT[bl.state].label}</Badge>
            {bl.simulated ? <Badge tone="muted">Simulated</Badge> : null}
          </p>
          <p className="faint">{BLOCKLIST_TEXT[bl.state].explanation}</p>
          {bl.listed.length > 0 ? (
            <p>
              Listed on: <span className="cell-mono">{bl.listed.join(', ')}</span>
            </p>
          ) : null}
          <p className="faint">
            {bl.checkedAt ? `HetrixTools last checked ${formatDateTime(bl.checkedAt)}. ` : ''}
            {bl.fetchedAt ? `Read ${ago(bl.fetchedAt)}.` : blocklistMode === 'off' ? '' : 'Not read yet.'}
          </p>
        </div>
      </div>
      <HoldList
        workspaceId={workspaceId}
        holds={d.holds.filter((h) => !h.releasedAt)}
        onChanged={onChanged}
        label={`Holds on ${d.domain}`}
        empty="No hold on this domain."
        showTarget={false}
      />
      {d.holds.some((h) => h.releasedAt) ? (
        <details>
          <summary>Released holds ({n(d.holds.filter((h) => h.releasedAt).length)})</summary>
          <HoldList
            workspaceId={workspaceId}
            holds={d.holds.filter((h) => h.releasedAt)}
            onChanged={onChanged}
            label={`Released holds on ${d.domain}`}
            empty=""
            showTarget={false}
          />
        </details>
      ) : null}
      <SelectorEditor domain={d} workspaceId={workspaceId} canManage={canManage} onChanged={onChanged} />
    </section>
  );
}

function SelectorEditor({
  domain: d,
  workspaceId,
  canManage,
  onChanged,
}: {
  domain: SenderDomainView;
  workspaceId: string;
  canManage: boolean;
  onChanged: () => void;
}) {
  const id = useId();
  const [value, setValue] = useState(d.customSelectors.join(', '));
  const parts = value
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const invalid = parts.filter((p) => !isDkimSelector(p));
  const tooMany = parts.length > 10;
  const save = useMutation({
    mutationFn: () => setDkimSelectors(workspaceId, d.domain, parts),
    onSuccess: onChanged,
  });
  return (
    <details className="selector-editor">
      <summary>DKIM selectors checked: {d.selectorsChecked.join(', ') || 'none'}</summary>
      <p className="faint">
        DNS cannot list a domain’s DKIM keys, so ColdOutbox looks up the provider defaults (google for Google Workspace,
        selector1 and selector2 for Microsoft 365) and any selector you add here.
      </p>
      {canManage ? (
        <form
          className="form--inline"
          onSubmit={(e) => {
            e.preventDefault();
            if (invalid.length === 0 && !tooMany && !save.isPending) save.mutate();
          }}
        >
          <label htmlFor={id}>Extra selectors, separated by commas</label>
          <input
            id={id}
            className="input"
            value={value}
            maxLength={600}
            aria-invalid={invalid.length > 0 || tooMany || undefined}
            aria-describedby={invalid.length > 0 || tooMany ? `${id}-error` : undefined}
            onChange={(e) => {
              setValue(e.target.value);
            }}
          />
          <button type="submit" className="btn btn--secondary btn--small" disabled={invalid.length > 0 || tooMany}>
            {save.isPending ? 'Saving…' : 'Save and check'}
          </button>
          <FieldError
            id={`${id}-error`}
            message={
              tooMany
                ? 'At most 10 extra selectors.'
                : invalid.length > 0
                  ? `Not a valid selector: ${invalid.join(', ')}. Use letters, digits, dots, hyphens and underscores.`
                  : null
            }
          />
          {save.isError ? <p className="notice notice--error">{errorText(save.error)}</p> : null}
        </form>
      ) : (
        <p className="faint">An owner can add selectors.</p>
      )}
    </details>
  );
}

function BlocklistSettingsCard({
  data,
  workspaceId,
  canManage,
  onChanged,
}: {
  data: DeliverabilityOverview;
  workspaceId: string;
  canManage: boolean;
  onChanged: () => void;
}) {
  const keyId = useId();
  const [key, setKey] = useState('');
  const [touched, setTouched] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const b = data.blocklist;
  const save = useMutation({
    mutationFn: () => saveHetrixToolsKey(workspaceId, key.trim()),
    onSuccess: () => {
      setKey('');
      setTouched(false);
      onChanged();
    },
  });
  const remove = useMutation({
    mutationFn: () => removeHetrixToolsKey(workspaceId),
    onSuccess: () => {
      setConfirmRemove(false);
      onChanged();
    },
  });
  const missing = touched && !isFilled(key);
  const lastError = b.lastStatus && b.lastStatus !== 'ok' ? b.lastStatus : null;
  return (
    <section className="card" aria-labelledby="blocklist-title">
      <div className="card__head">
        <h2 id="blocklist-title" className="card__title">
          Blocklist monitoring
        </h2>
        <Badge tone={b.mode === 'off' ? 'muted' : b.configured ? 'ok' : 'warn'}>
          {b.mode === 'off'
            ? 'Not set up'
            : b.mode === 'simulated'
              ? 'Simulated'
              : b.configured
                ? 'Connected'
                : 'No account'}
        </Badge>
      </div>
      <p className="faint">
        ColdOutbox reads the blacklist monitors you create in your own HetrixTools account (the free plan monitors up to
        32 targets, checks once a day and needs a login every 90 days). It never creates monitors, shares one account
        between workspaces or treats a missing result as “not listed”.
      </p>
      {b.mode === 'off' ? (
        <p>The server operator turns this on with BLOCKLIST_MONITOR. Everything else works without it.</p>
      ) : b.mode === 'simulated' ? (
        <p>Simulated results need no account.</p>
      ) : (
        <>
          {b.configured ? (
            <p>
              Connected {b.configuredAt ? formatDateTime(b.configuredAt) : ''}
              {b.configuredBy ? ` by ${b.configuredBy}` : ''}.
              {b.lastCheckedAt ? ` Last read ${ago(b.lastCheckedAt)}.` : ' Not read yet.'}
            </p>
          ) : (
            <p>No HetrixTools account is connected for this workspace.</p>
          )}
          {lastError ? (
            <p className="notice notice--warn">
              {(BLOCKLIST_ERROR_TEXT as Record<string, string | undefined>)[lastError] ??
                (lastError === 'key_unreadable'
                  ? 'The stored key can no longer be opened (the server’s encryption keys changed). Enter it again.'
                  : 'The last read did not finish.')}
            </p>
          ) : null}
          {canManage ? (
            <form
              className="stack stack--tight"
              onSubmit={(e) => {
                e.preventDefault();
                setTouched(true);
                if (isFilled(key) && !save.isPending) save.mutate();
              }}
            >
              <div className="field">
                <RequiredLabel htmlFor={keyId}>
                  {b.configured ? 'Replace the API key' : 'HetrixTools API key'}
                </RequiredLabel>
                <p id={`${keyId}-hint`} className="field__hint">
                  Create a key in HetrixTools under API keys, limited to reading blacklist monitors. It is stored
                  encrypted and never shown again.
                </p>
                <input
                  id={keyId}
                  className="input"
                  type="password"
                  autoComplete="off"
                  value={key}
                  maxLength={200}
                  onChange={(e) => {
                    setKey(e.target.value);
                  }}
                  onBlur={() => {
                    setTouched(true);
                  }}
                  {...requiredInputProps({ invalid: missing, errorId: `${keyId}-error`, hintId: `${keyId}-hint` })}
                />
                <FieldError id={`${keyId}-error`} message={missing ? 'Paste the API key from HetrixTools.' : null} />
              </div>
              {save.isError ? <p className="notice notice--error">{errorText(save.error)}</p> : null}
              <div className="actions">
                <button type="submit" className="btn btn--primary" disabled={!isFilled(key) || save.isPending}>
                  {save.isPending ? 'Saving…' : 'Save key'}
                </button>
                {b.configured ? (
                  <button
                    type="button"
                    className="btn btn--secondary"
                    onClick={() => {
                      setConfirmRemove(true);
                    }}
                  >
                    Remove key
                  </button>
                ) : null}
              </div>
            </form>
          ) : (
            <p className="faint">An owner connects the workspace’s HetrixTools account.</p>
          )}
        </>
      )}
      <ConfirmDialog
        open={confirmRemove}
        title="Remove the HetrixTools key?"
        confirmLabel="Remove key"
        busy={remove.isPending}
        error={remove.isError ? errorText(remove.error) : null}
        onConfirm={() => {
          remove.mutate();
        }}
        onClose={() => {
          setConfirmRemove(false);
        }}
      >
        <p>ColdOutbox stops reading blocklist results. Earlier results stay, with their dates. Holds stay too.</p>
      </ConfirmDialog>
    </section>
  );
}
