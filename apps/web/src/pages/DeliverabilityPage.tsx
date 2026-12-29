import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router';
import type {
  CheckResultView,
  DeliverabilityOverview,
  MailboxReadinessView,
  SenderDomainView,
} from '@coldoutbox/contracts';
import {
  AUTHENTICATION_EVIDENCE_TEXT,
  BLOCKLIST_ERROR_TEXT,
  BLOCKLIST_TEXT,
  CHECK_LABELS,
  HEALTH_CHECKS,
  READINESS_DISCLAIMER,
  READINESS_OVERALL_TEXT,
  isDkimSelector,
  type CheckStatus,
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
import {
  AlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  GlobeIcon,
  HandIcon,
  MailIcon,
  MailXIcon,
  RefreshIcon,
  TargetIcon,
} from '../components/icons.ts';
import { Badge, n, plural, type Tone } from '../components/leads.tsx';
import { PostmasterSection } from '../components/postmaster.tsx';
import { CheckBadge, EmptyArt, EventList, HoldList, StatTiles } from '../components/protection.tsx';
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

/** Status icon beside a record row; the badge next to it carries the words. */
function CheckIcon({ status }: { status: CheckStatus | 'not_checked' }) {
  const Icon =
    status === 'ok'
      ? CircleCheckIcon
      : status === 'warning'
        ? AlertIcon
        : status === 'missing' || status === 'incorrect'
          ? CircleXIcon
          : CircleDashedIcon;
  return (
    <span className="record__icon" data-status={status} aria-hidden="true">
      <Icon size={18} />
    </span>
  );
}

/**
 * Deliverability (1.03, 1.17, 2.05, 2.06, 2.07): each sending domain's published
 * records and blocklist results, Google Postmaster Tools statistics, holds on
 * mailboxes and domains, and each mailbox's readiness from the evidence ColdOutbox has. No score, and no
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
  const hasDomains = Boolean(data && data.domains.length > 0);
  return (
    <div className="stack dlv-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Deliverability</h1>
          <p className="tool-head__lead">
            Published records, blocklist results and holds for each sending domain. Evidence only, never a reputation
            score.
          </p>
        </div>
        <div className="actions">
          <Link className="btn btn--secondary" to={`/w/${workspace.id}/deliverability/placement-tests`}>
            <TargetIcon size={16} aria-hidden="true" />
            Manual placement tests
          </Link>
          {data && hasDomains && canCheck && data.blocklist.mode !== 'off' && data.blocklist.configured ? (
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
          {data && hasDomains && canCheck && data.dnsChecks !== 'off' ? (
            <button
              type="button"
              className="btn btn--primary"
              aria-busy={check.isPending}
              onClick={() => {
                if (!check.isPending) check.mutate();
              }}
            >
              <RefreshIcon size={16} aria-hidden="true" />
              {check.isPending ? 'Starting…' : 'Check domains now'}
            </button>
          ) : null}
        </div>
      </header>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      {overview.isPending ? (
        <SkeletonRows rows={5} label="Loading deliverability" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : !data || data.domains.length === 0 ? (
        <section className="empty-state empty-state--art" aria-labelledby="no-domains">
          <EmptyArt kind="domain" chips={['SPF', 'DKIM', 'DMARC', 'MX']} />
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
          {check.isError ? <p className="notice notice--error">{errorText(check.error)}</p> : null}
          {blocklist.isError ? <p className="notice notice--error">{errorText(blocklist.error)}</p> : null}

          <Overview data={data} />

          <section aria-labelledby="domains-title" className="section">
            <div className="section__head">
              <h2 id="domains-title">Domain health</h2>
            </div>
            <details className="disclosure disclosure--inline">
              <summary>What these records prove</summary>
              <div className="disclosure__body">
                <p>{AUTHENTICATION_EVIDENCE_TEXT}</p>
              </div>
            </details>
            <div className="dlv-domains">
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
            </div>
          </section>

          <PostmasterSection workspaceId={workspace.id} />

          <section aria-labelledby="readiness-title" className="section">
            <div className="section__head">
              <h2 id="readiness-title">Mailbox readiness</h2>
            </div>
            <p className="faint dlv-note">{READINESS_DISCLAIMER}</p>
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

          <div className="dlv-split">
            <section className="card" aria-labelledby="failures-title">
              <div className="card__head">
                <h2 id="failures-title" className="card__title">
                  Delivery reports
                </h2>
                <p className="readout">Latest {n(data.failures.length)}</p>
              </div>
              <p className="faint">
                Bounces and provider refusals found in connected mailboxes. Each report is acted on once.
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
          </div>
        </>
      )}
    </div>
  );
}

/** Counts from the overview itself; a hold that covers both a domain and its mailbox counts once. */
function Overview({ data }: { data: DeliverabilityOverview }) {
  const clear = data.mailboxes.filter((m) => m.readiness.overall === 'no_known_problems').length;
  const attention = data.mailboxes.filter(
    (m) => m.readiness.overall === 'needs_attention' || m.readiness.overall === 'blocked',
  ).length;
  const incomplete = data.mailboxes.filter((m) => m.readiness.overall === 'incomplete').length;
  const holds = new Set<string>();
  for (const d of data.domains) for (const h of d.holds) if (!h.releasedAt) holds.add(h.id);
  for (const m of data.mailboxes) for (const h of m.holds) if (!h.releasedAt) holds.add(h.id);
  return (
    <StatTiles
      label="Deliverability summary"
      tiles={[
        {
          key: 'domains',
          value: n(data.domains.length),
          label: data.domains.length === 1 ? 'sending domain' : 'sending domains',
          tone: 'accent',
          icon: <GlobeIcon size={16} />,
        },
        {
          key: 'clear',
          value: n(clear),
          label: clear === 1 ? 'mailbox with no known problems' : 'mailboxes with no known problems',
          tone: 'ok',
          icon: <CircleCheckIcon size={16} />,
        },
        {
          key: 'attention',
          value: n(attention),
          label: 'need attention',
          tone: attention > 0 ? 'warn' : 'muted',
          icon: <AlertIcon size={16} />,
        },
        {
          key: 'incomplete',
          value: n(incomplete),
          label: 'with incomplete evidence',
          tone: 'muted',
          icon: <MailIcon size={16} />,
        },
        {
          key: 'holds',
          value: n(holds.size),
          label: holds.size === 1 ? 'active hold' : 'active holds',
          tone: holds.size > 0 ? 'warn' : 'muted',
          icon: <HandIcon size={16} />,
        },
        {
          key: 'reports',
          value: n(data.failures.length),
          label: data.failures.length === 1 ? 'delivery report' : 'delivery reports',
          tone: data.failures.length > 0 ? 'down' : 'muted',
          icon: <MailXIcon size={16} />,
        },
      ]}
    />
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
        <p className="status-line">
          <Badge tone="info">Test answers</Badge>
          <span>
            <strong>Test answers.</strong> This server answers DNS lookups with fixed test results.
          </span>
        </p>
      ) : null}
      {data.blocklist.mode === 'simulated' ? (
        <p className="status-line">
          <Badge tone="info">Simulated</Badge>
          <span>
            <strong>Simulated blocklist results.</strong> No HetrixTools account is used. Results are fixed examples for
            development and say nothing about your real domains.
          </span>
        </p>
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
    <section className="card readiness" aria-labelledby={id} data-overall={m.readiness.overall}>
      <div className="card__head">
        <h3 id={id} className="card__title cell-mono">
          {m.email}
        </h3>
        <Badge tone={OVERALL_TONE[m.readiness.overall]}>{overall.label}</Badge>
      </div>
      <p className="meta-line">
        <span>{providerLabel(m.provider)}</span>
        {m.simulated ? <span>Simulated</span> : null}
        <span>{overall.explanation}</span>
      </p>
      <ul className="readiness__items" aria-label={`Readiness of ${m.email}`}>
        {m.readiness.items.map((item) => (
          <li key={item.key} className="readiness__item" data-status={item.status}>
            <Badge tone={ITEM_TONE[item.status]}>{ITEM_LABEL[item.status]}</Badge>
            <div>
              <p>
                <strong>{item.label}</strong>. {item.text}
              </p>
              {item.action ? <p className="readiness__next">Next step: {item.action}</p> : null}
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

/** One segment per record, filled once when the result first arrives. */
function RecordMeter({
  domain,
  cells,
}: {
  domain: string;
  cells: { key: string; status: CheckStatus | 'not_checked' }[];
}) {
  const statuses = cells.map((c) => c.status);
  const ok = statuses.filter((s) => s === 'ok').length;
  const checked = statuses.some((s) => s !== 'not_checked');
  return (
    <div className="record-meter">
      <span
        className="record-meter__track"
        role="img"
        aria-label={`${domain}: ${n(ok)} of ${n(statuses.length)} records OK`}
      >
        {cells.map((c) => (
          <span key={c.key} className="record-meter__cell" data-status={c.status} />
        ))}
      </span>
      <span className="record-meter__text">
        {checked ? `${n(ok)} of ${n(statuses.length)} records OK` : 'Not checked yet'}
      </span>
    </div>
  );
}

/** What following the SPF record found: lookups used, where they go and each provider's share. */
function SpfLookups({ spf }: { spf: NonNullable<CheckResultView['spf']> }) {
  const { lookups, lookupLimit: limit } = spf;
  const over = spf.circular || lookups > limit;
  const usage = spf.circular
    ? `over the limit of ${n(limit)}: a circular include never ends`
    : !spf.complete
      ? `at least ${n(lookups)} of ${n(limit)}`
      : over
        ? `${n(lookups)} of ${n(limit)}, ${n(lookups - limit)} over the limit`
        : `${n(lookups)} of ${n(limit)}, ${n(limit - lookups)} spare`;
  // A problem already named in the summary is not repeated on its own.
  const problems = spf.problems.length > 1 ? spf.problems : [];
  return (
    <div className="spf">
      <p className="spf__usage">
        <span className="spf__meter" aria-hidden="true" data-over={over || undefined}>
          {Array.from({ length: limit }, (_, i) => (
            <span key={i} data-used={spf.circular || i < lookups || undefined} />
          ))}
        </span>
        <span>
          <strong>DNS lookups:</strong> {usage}.
        </span>
      </p>
      <ul className="spf__providers plain-list">
        {spf.providers.map((p) => (
          <li key={p.provider}>
            {providerLabel(p.provider)}:{' '}
            {p.coverage === 'partial'
              ? 'some of its sending addresses are rejected before they can pass.'
              : p.coverage === 'unknown'
                ? 'included, but an earlier term may reject it. This cannot be told from DNS.'
                : !p.authorized
                  ? spf.complete
                    ? 'not authorized by this record.'
                    : 'not found in the parts that could be read.'
                  : p.min === p.max
                    ? `matched after ${plural(p.max, 'lookup', 'lookups')}.`
                    : `matched after ${n(p.min)} to ${n(p.max)} lookups.`}
          </li>
        ))}
      </ul>
      {spf.voidLookups > 0 ? (
        <p className="faint">
          Lookups that found nothing:{' '}
          {spf.voidByFamily && spf.voidByFamily.ipv4 !== spf.voidByFamily.ipv6
            ? `${n(spf.voidByFamily.ipv4)} for a server using IPv4, ${n(spf.voidByFamily.ipv6)} for one using IPv6`
            : n(spf.voidLookups)}
          . SPF allows {n(spf.voidLimit)}.
        </p>
      ) : null}
      {spf.includes.length > 0 || problems.length > 0 ? (
        <details className="disclosure">
          <summary>Where the lookups go</summary>
          <div className="disclosure__body">
            {spf.includes.length > 0 ? (
              <ul className="spf__tree plain-list">
                {spf.includes.map((i, index) => (
                  // The same include can appear twice; its position in the record tells them apart.
                  <li key={`${String(index)}:${i.domain}`} style={{ '--depth': i.depth - 1 } as CSSProperties}>
                    <span className="cell-mono">
                      {i.via === 'include' ? 'include:' : 'redirect='}
                      {i.domain}
                    </span>
                    <span className="faint">{plural(i.lookups, 'lookup', 'lookups')}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {problems.length > 0 ? (
              <>
                <p>
                  <strong>Everything found</strong>
                </p>
                <ul>
                  {problems.map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              </>
            ) : null}
            <p className="faint">
              Counted for a server the record does not list, which is the most any message needs. Which server sends a
              message is not known in advance.
            </p>
          </div>
        </details>
      ) : null}
    </div>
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
  const checks = d.health?.checks ?? [];
  const rows = HEALTH_CHECKS.map((key) => ({ key, result: checks.find((c) => c.check === key) ?? null }));
  const activeHolds = d.holds.filter((h) => !h.releasedAt);
  const releasedHolds = d.holds.filter((h) => h.releasedAt);
  return (
    <section className="card domain-health" aria-labelledby={id}>
      <div className="domain-health__head">
        <div className="domain-health__title">
          <h3 id={id} className="card__title">
            {d.domain}
          </h3>
          <p className="meta-line">
            <span>{plural(d.mailboxes, 'mailbox', 'mailboxes')}</span>
            <span>{d.providers.map(providerLabel).join(', ')}</span>
          </p>
        </div>
        <RecordMeter
          domain={d.domain}
          cells={rows.map((r) => ({ key: r.key, status: r.result?.status ?? 'not_checked' }))}
        />
      </div>
      <p className="domain-health__checked" aria-busy={d.checking}>
        {d.checking ? (
          <>
            <RefreshIcon size={14} aria-hidden="true" className="spin-once" />
            Checking now…
          </>
        ) : d.health ? (
          `Records last checked ${ago(d.health.checkedAt)} (${formatDateTime(d.health.checkedAt)})${d.health.method === 'fixture' ? ' with test answers' : d.health.method === 'none' ? ', not looked up' : ''}.`
        ) : (
          'Not checked yet.'
        )}
      </p>
      <ul className="record-list" aria-label={`DNS records of ${d.domain}`}>
        {rows.map(({ key, result: c }) => (
          <li key={key} className="record" data-status={c?.status ?? 'not_checked'}>
            <CheckIcon status={c?.status ?? 'not_checked'} />
            <div className="record__name">
              <abbr title={CHECK_LABELS[key].meaning}>{CHECK_LABELS[key].name}</abbr>
              {c?.spf?.confidence === 'potential' ? (
                <Badge tone="warn">Potential problem</Badge>
              ) : c?.spf?.confidence === 'inconclusive' ? (
                <Badge tone="muted">Inconclusive</Badge>
              ) : c ? (
                <CheckBadge status={c.status} />
              ) : (
                <Badge tone="muted">Not checked</Badge>
              )}
            </div>
            <div className="record__body">
              <p>{c ? c.summary : CHECK_LABELS[key].meaning}</p>
              {c?.recommendation ? <p className="record__next">Next step: {c.recommendation}</p> : null}
              {c?.spf ? <SpfLookups spf={c.spf} /> : null}
              {c && c.records.length > 0 ? (
                <details className="records disclosure">
                  <summary>Published value{c.records.length === 1 ? '' : 's'}</summary>
                  <div className="disclosure__body">
                    <ul className="plain-list">
                      {c.records.map((r) => (
                        <li key={r} className="cell-mono">
                          {r}
                        </li>
                      ))}
                    </ul>
                  </div>
                </details>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      <div className="evidence-split">
        <div>
          <h4 className="evidence__title">Message authentication</h4>
          <p className="faint">
            Not proven by records alone. Pass results come only from a{' '}
            <Link to={`/w/${workspaceId}/deliverability/placement-tests`}>manual placement test</Link> a person
            recorded.
          </p>
        </div>
        <div>
          <h4 className="evidence__title">Blocklists (HetrixTools)</h4>
          <p className="badges">
            <Badge tone={blTone}>{BLOCKLIST_TEXT[bl.state].label}</Badge>
            {bl.simulated ? <Badge tone="muted">Simulated</Badge> : null}
          </p>
          <p className="faint">{BLOCKLIST_TEXT[bl.state].explanation}</p>
          {bl.listed.length > 0 ? (
            <p>
              Listed on: <span className="cell-mono">{bl.listed.join(', ')}</span>
            </p>
          ) : null}
          {bl.checkedAt || bl.fetchedAt || blocklistMode !== 'off' ? (
            <p className="faint">
              {bl.checkedAt ? `HetrixTools last checked ${formatDateTime(bl.checkedAt)}. ` : ''}
              {bl.fetchedAt ? `Read ${ago(bl.fetchedAt)}.` : blocklistMode === 'off' ? '' : 'Not read yet.'}
            </p>
          ) : null}
        </div>
      </div>
      <div className="domain-health__holds">
        <h4 className="evidence__title">Holds</h4>
        <HoldList
          workspaceId={workspaceId}
          holds={activeHolds}
          onChanged={onChanged}
          label={`Holds on ${d.domain}`}
          empty="No hold on this domain."
          showTarget={false}
        />
        {releasedHolds.length > 0 ? (
          <details className="disclosure">
            <summary>Released holds ({n(releasedHolds.length)})</summary>
            <div className="disclosure__body">
              <HoldList
                workspaceId={workspaceId}
                holds={releasedHolds}
                onChanged={onChanged}
                label={`Released holds on ${d.domain}`}
                empty=""
                showTarget={false}
              />
            </div>
          </details>
        ) : null}
      </div>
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
    <details className="selector-editor disclosure">
      <summary>DKIM selectors checked: {d.selectorsChecked.join(', ') || 'none'}</summary>
      <div className="disclosure__body">
        <p className="faint">
          DNS cannot list a domain’s DKIM keys, so ColdOutbox looks up the provider defaults (google for Google
          Workspace, selector1 and selector2 for Microsoft 365) and any selector you add here.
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
      </div>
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
              className="stack stack--tight dlv-key-form"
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
      <details className="disclosure">
        <summary>How blocklist monitoring works</summary>
        <div className="disclosure__body">
          <p className="faint">
            ColdOutbox reads the blacklist monitors you create in your own HetrixTools account (the free plan monitors
            up to 32 targets, checks once a day and needs a login every 90 days). It never creates monitors, shares one
            account between workspaces or treats a missing result as “not listed”.
          </p>
        </div>
      </details>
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
