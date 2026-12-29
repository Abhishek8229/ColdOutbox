import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { PostmasterConnectResult, PostmasterOverview } from '@coldoutbox/contracts';
import {
  POSTMASTER_DOMAIN_TEXT,
  POSTMASTER_SPAM_GUIDELINES,
  formatPostmasterRate,
  type PostmasterDomainState,
} from '@coldoutbox/core';
import { connectPostmaster, disconnectPostmaster, getPostmaster, refreshPostmaster } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { TrendChart, type Series } from './charts.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { EmptyArt, StatTiles } from './protection.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from './common.tsx';
import {
  AlertIcon,
  CalendarIcon,
  ChartLineIcon,
  DateRangeIcon,
  GlobeIcon,
  MailXIcon,
  PlugIcon,
  RefreshIcon,
  UnplugIcon,
} from './icons.ts';
import { Badge, n, plural, type Tone } from './leads.tsx';
import { ago } from '../mail-text.ts';

/**
 * Gmail Postmaster Tools on the Deliverability page (S10, 2.06): Google's own
 * aggregate statistics for a sending domain the connected Google account
 * verified. Days without data are gaps, never zero; nothing here is an inbox
 * placement figure, a score or a per-campaign result.
 */

export const postmasterKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'postmaster'] as const;

const RESULT_TEXT: Record<PostmasterConnectResult, { tone: 'ok' | 'warn' | 'error'; text: string }> = {
  connected: { tone: 'ok', text: 'Postmaster Tools is connected. Statistics appear here after the first read.' },
  reconnected: { tone: 'ok', text: 'Postmaster Tools is connected again.' },
  denied: { tone: 'warn', text: 'Google consent was cancelled, so nothing was connected.' },
  missing_permission: {
    tone: 'warn',
    text: 'Google did not grant permission to read Postmaster Tools statistics. Connect again and leave it ticked.',
  },
  expired: { tone: 'warn', text: 'The connection took too long and expired. Start it again.' },
  replayed: { tone: 'warn', text: 'That Google answer was already used. Start the connection again.' },
  invalid: { tone: 'error', text: 'ColdOutbox could not match that Google answer to a connection it started.' },
  not_allowed: { tone: 'error', text: 'Only an owner of this workspace can connect Postmaster Tools.' },
  failed: { tone: 'error', text: 'Google did not finish the connection. Try again in a moment.' },
};
const isResult = (v: string | null): v is PostmasterConnectResult => v !== null && v in RESULT_TEXT;

const STATE_TONE: Record<PostmasterDomainState, Tone> = {
  not_synced: 'muted',
  ok: 'ok',
  partial: 'warn',
  no_data: 'muted',
  access_denied: 'down',
  rate_limited: 'warn',
  unavailable: 'warn',
  unexpected: 'warn',
};

const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const day = (iso: string) => dayFormat.format(new Date(`${iso}T00:00:00Z`));
const fullDay = (iso: string) => fullDayFormat.format(new Date(`${iso}T00:00:00Z`));
const rate = (v: number) => formatPostmasterRate(v);

export function PostmasterSection({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [domain, setDomain] = useState<string | undefined>(undefined);
  const [days, setDays] = useState(30);
  const [confirm, setConfirm] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [result] = useState(() => params.get('postmaster'));
  const resultRef = useRef<HTMLDivElement>(null);
  const ids = { domain: useId(), days: useId() };

  // The consent result arrives once in the address; keep it on screen, drop it from the address.
  useEffect(() => {
    if (!isResult(result)) return;
    resultRef.current?.focus();
    setParams(
      (p) => {
        p.delete('postmaster');
        return p;
      },
      { replace: true },
    );
  }, [result, setParams]);

  const fast = useRef(0);
  const query = useQuery({
    queryKey: [...postmasterKey(workspaceId), domain ?? '', days],
    queryFn: () => getPostmaster(workspaceId, { ...(domain ? { domain } : {}), days }),
    placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.data?.connection?.syncing || Date.now() < fast.current ? 3_000 : 60_000),
  });
  const invalidate = () => {
    fast.current = Date.now() + 30_000;
    return client.invalidateQueries({ queryKey: postmasterKey(workspaceId) });
  };
  const connect = useMutation({
    mutationFn: async () => {
      const { authorizationUrl } = await connectPostmaster(workspaceId);
      // Google's own consent screen; it sends the browser back to ColdOutbox.
      window.location.assign(authorizationUrl);
    },
  });
  const refresh = useMutation({
    mutationFn: () => refreshPostmaster(workspaceId),
    onSuccess: async () => {
      setAnnouncement('Reading Postmaster Tools. New numbers appear here in a few seconds.');
      await invalidate();
    },
  });
  const disconnect = useMutation({
    mutationFn: () => disconnectPostmaster(workspaceId),
    onSuccess: async (out) => {
      setConfirm(false);
      setAnnouncement(
        out.revocation === 'revoked'
          ? 'Postmaster Tools disconnected and Google was asked to revoke the access.'
          : 'Postmaster Tools disconnected. Also remove ColdOutbox in your Google Account under Third-party apps with account access.',
      );
      await invalidate();
    },
  });

  const data = query.data;
  const notice = isResult(result) ? RESULT_TEXT[result] : null;
  const conn = data?.connection ?? null;
  return (
    <section id="postmaster" className="section pm" aria-labelledby="pm-title">
      <div className="section__head pm__head">
        <div>
          <h2 id="pm-title">Gmail Postmaster Tools</h2>
          <p className="faint pm__lead">
            Google’s own daily statistics for mail your verified domains send to personal Gmail accounts. Aggregate per
            domain, in UTC.
          </p>
        </div>
        {data && conn ? (
          <div className="actions">
            {conn.status === 'connected' && data.canRefresh ? (
              <button
                type="button"
                className="btn btn--secondary"
                aria-busy={refresh.isPending || conn.syncing}
                disabled={refresh.isPending || conn.syncing || conn.nextRefreshAt !== null || data.domains.length === 0}
                title={conn.nextRefreshAt ? `Available again ${formatDateTime(conn.nextRefreshAt)}` : undefined}
                onClick={() => {
                  refresh.mutate();
                }}
              >
                <RefreshIcon size={16} aria-hidden="true" className={conn.syncing ? 'spin-once' : undefined} />
                {conn.syncing ? 'Reading…' : 'Refresh'}
              </button>
            ) : null}
            {data.canManage && data.configured ? (
              <>
                {conn.status !== 'connected' ? (
                  <button
                    type="button"
                    className="btn btn--primary"
                    aria-busy={connect.isPending}
                    onClick={() => {
                      if (!connect.isPending) connect.mutate();
                    }}
                  >
                    <PlugIcon size={16} aria-hidden="true" />
                    {connect.isPending ? 'Opening Google…' : 'Connect again'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => {
                    setConfirm(true);
                  }}
                >
                  <UnplugIcon size={16} aria-hidden="true" />
                  Disconnect
                </button>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      {notice ? (
        <div
          ref={resultRef}
          tabIndex={-1}
          className={`notice notice--${notice.tone}`}
          role={notice.tone === 'ok' ? 'status' : 'alert'}
        >
          <p>{notice.text}</p>
        </div>
      ) : null}
      {connect.isError ? <p className="notice notice--error">{errorText(connect.error)}</p> : null}
      {refresh.isError ? <p className="notice notice--error">{errorText(refresh.error)}</p> : null}

      {query.isPending ? (
        <SkeletonRows rows={3} label="Loading Postmaster Tools" />
      ) : query.isError ? (
        <ErrorNotice error={query.error} onRetry={() => void query.refetch()} />
      ) : data ? (
        <PostmasterBody
          data={data}
          workspaceId={workspaceId}
          connectBusy={connect.isPending}
          onConnect={() => {
            if (!connect.isPending) connect.mutate();
          }}
          domainId={ids.domain}
          daysId={ids.days}
          onDomain={setDomain}
          days={days}
          onDays={setDays}
          busy={query.isPlaceholderData}
        />
      ) : null}

      <ConfirmDialog
        open={confirm}
        title="Disconnect Postmaster Tools?"
        confirmLabel="Disconnect"
        busy={disconnect.isPending}
        error={disconnect.isError ? errorText(disconnect.error) : null}
        onConfirm={() => {
          disconnect.mutate();
        }}
        onClose={() => {
          setConfirm(false);
        }}
      >
        <p>
          ColdOutbox deletes the stored Google authorization and the statistics it read, and asks Google to revoke its
          access. Your domains and their verification in Postmaster Tools stay as they are.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function PostmasterBody({
  data,
  workspaceId,
  connectBusy,
  onConnect,
  domainId,
  daysId,
  onDomain,
  days,
  onDays,
  busy,
}: {
  data: PostmasterOverview;
  workspaceId: string;
  connectBusy: boolean;
  onConnect: () => void;
  domainId: string;
  daysId: string;
  onDomain: (d: string) => void;
  days: number;
  onDays: (d: number) => void;
  busy: boolean;
}) {
  if (data.mode === 'off')
    return (
      <p className="pm__plain">
        Not set up on this server. The operator turns it on with POSTMASTER_TOOLS; everything else works without it.
      </p>
    );
  if (!data.configured)
    return (
      <div className="notice notice--warn">
        <p>
          Postmaster Tools is turned on for this server but not fully configured, so nothing can be connected yet. The
          operator adds its Google client and encryption keys (see ops doctor).
        </p>
      </div>
    );
  const conn = data.connection;
  if (!conn) return <Setup data={data} busy={connectBusy} onConnect={onConnect} />;

  const detail = data.detail;
  const current = detail ? data.domains.find((d) => d.domain === detail.domain) : undefined;
  return (
    <div className="stack pm__body">
      {conn.status !== 'connected' ? (
        <div className="notice notice--warn" role="alert">
          <p>
            {conn.reasonText ?? 'Connect Postmaster Tools again.'} {data.canManage ? '' : 'An owner connects it again.'}{' '}
            Statistics read earlier stay, with their dates.
          </p>
        </div>
      ) : null}
      <p className="meta-line pm__status">
        <span>
          Google account <strong className="cell-mono">{conn.account}</strong>
        </span>
        {conn.simulated ? <Badge tone="info">Simulated</Badge> : null}
        <span>
          {conn.lastSuccessAt
            ? `Last read ${ago(conn.lastSuccessAt)}`
            : conn.syncing
              ? 'First read in progress'
              : 'Not read yet'}
        </span>
        {conn.lastError && conn.status === 'connected' ? (
          <span className="pm__warn">
            <AlertIcon size={14} aria-hidden="true" /> Last attempt {conn.lastAttemptAt ? ago(conn.lastAttemptAt) : ''}{' '}
            did not finish
          </span>
        ) : null}
        {conn.nextRefreshAt ? <span>Refresh again {ago(conn.nextRefreshAt)}</span> : null}
      </p>

      {data.domains.length === 0 ? (
        <p className="pm__plain">
          No sending domain yet. Connect a mailbox in <Link to={`/w/${workspaceId}/mailboxes`}>Mailboxes</Link>; its
          domain is read here.
        </p>
      ) : (
        <>
          <form
            className="pm__toolbar"
            aria-label="Postmaster Tools view"
            onSubmit={(e) => {
              e.preventDefault();
            }}
          >
            <div className="filter-select">
              <label htmlFor={domainId} className="visually-hidden">
                Domain
              </label>
              <GlobeIcon aria-hidden />
              <select
                id={domainId}
                className="select select--compact"
                value={detail?.domain ?? ''}
                onChange={(e) => {
                  onDomain(e.target.value);
                }}
              >
                {data.domains.map((d) => (
                  <option key={d.domain} value={d.domain}>
                    {d.domain}
                  </option>
                ))}
              </select>
            </div>
            <div className="filter-select">
              <label htmlFor={daysId} className="visually-hidden">
                Period
              </label>
              <DateRangeIcon aria-hidden />
              <select
                id={daysId}
                className="select select--compact"
                value={days}
                onChange={(e) => {
                  onDays(Number(e.target.value));
                }}
              >
                {data.periods.map((p) => (
                  <option key={p} value={p}>
                    Last {p} days
                  </option>
                ))}
              </select>
            </div>
            {current ? (
              <Badge tone={STATE_TONE[current.state]} title={POSTMASTER_DOMAIN_TEXT[current.state].explanation}>
                {POSTMASTER_DOMAIN_TEXT[current.state].label}
              </Badge>
            ) : null}
          </form>
          {current && current.state !== 'ok' ? (
            <p className="pm__state" data-state={current.state}>
              {POSTMASTER_DOMAIN_TEXT[current.state].explanation}
            </p>
          ) : null}
          {current?.delayed && current.latestReportDay ? (
            <p className="pm__state" data-state="delayed">
              Google’s newest data for this domain is from {fullDay(current.latestReportDay)}. It usually updates within
              a day, but can take longer.
            </p>
          ) : null}
          {current && current.rejectedValues > 0 ? (
            <p className="faint">
              {plural(current.rejectedValues, 'value')} in Google’s last answer could not be read and{' '}
              {current.rejectedValues === 1 ? 'was' : 'were'} left out, not counted as zero.
            </p>
          ) : null}
          {detail ? <Detail data={data} busy={busy} /> : null}
        </>
      )}
      <Explanations />
    </div>
  );
}

function Setup({ data, busy, onConnect }: { data: PostmasterOverview; busy: boolean; onConnect: () => void }) {
  return (
    <div className="pm__setup">
      <EmptyArt kind="domain" chips={['Spam', 'Errors']} />
      <div className="stack stack--tight">
        <h3 className="pm__setup-title">Connect the Google account that verified your domain</h3>
        <ol className="pm__steps">
          <li>
            Add and verify your sending domain at{' '}
            <a href="https://postmaster.google.com" target="_blank" rel="noreferrer">
              postmaster.google.com
            </a>{' '}
            (a DNS record you add yourself), or have its owner add your Google account.
          </li>
          <li>Connect that account here. ColdOutbox asks only to read Postmaster Tools statistics.</li>
        </ol>
        <p className="faint">
          ColdOutbox never adds, verifies or removes domains, never changes DNS and cannot read or send mail with this
          permission.
        </p>
        {data.canManage ? (
          <p>
            <button type="button" className="btn btn--primary" aria-busy={busy} onClick={onConnect}>
              <PlugIcon size={16} aria-hidden="true" />
              {busy ? 'Opening Google…' : 'Connect Postmaster Tools'}
            </button>
          </p>
        ) : (
          <p className="faint">An owner of this workspace connects it.</p>
        )}
      </div>
    </div>
  );
}

function Detail({ data, busy }: { data: PostmasterOverview; busy: boolean }) {
  const d = data.detail;
  if (!d) return null;
  const v = (key: string) => d.values[key] ?? d.dates.map(() => null);
  const latest = (key: string) => {
    const row = v(key);
    for (let i = row.length - 1; i >= 0; i -= 1) {
      const value = row[i];
      const date = d.dates[i];
      if (value !== null && value !== undefined && date) return { value, date };
    }
    return null;
  };
  const spam = latest('spam_rate');
  const errors = latest('delivery_error_rate');
  const missing = d.dates.length - d.daysReported - d.daysPartial;
  const labels = d.dates.map(day);
  const spamSeries: Series[] = [
    { key: 'spam_rate', label: 'User-reported spam rate', color: '--tone-bounced', values: v('spam_rate') },
  ];
  const errorSeries: Series[] = [
    {
      key: 'delivery_error_rate',
      label: 'All delivery errors',
      color: '--tone-accepted',
      values: v('delivery_error_rate'),
    },
    { key: 'reject_rate', label: 'Rejected', color: '--tone-bounced', values: v('reject_rate') },
    { key: 'temp_fail_rate', label: 'Temporarily refused', color: '--tone-optout', values: v('temp_fail_rate') },
  ];
  const reasons = d.breakdown.filter((b) => b.daysReported > 0);
  const period = `${fullDay(d.from)} to ${fullDay(d.to)} (UTC)`;
  return (
    <div className="stack pm__detail" aria-busy={busy || undefined}>
      <StatTiles
        label={`Postmaster Tools summary for ${d.domain}`}
        tiles={[
          {
            key: 'spam',
            value: spam ? rate(spam.value) : 'No data',
            label: 'latest spam rate',
            tone: spam ? (spam.value >= 0.003 ? 'down' : spam.value >= 0.001 ? 'warn' : 'ok') : 'muted',
            icon: <MailXIcon size={16} />,
            note: spam ? fullDay(spam.date) : 'Google published none in this period',
          },
          {
            key: 'errors',
            value: errors ? rate(errors.value) : 'No data',
            label: 'latest delivery error rate',
            tone: errors ? (errors.value > 0 ? 'warn' : 'ok') : 'muted',
            icon: <AlertIcon size={16} />,
            note: errors ? fullDay(errors.date) : 'Google published none in this period',
          },
          {
            key: 'days',
            value: `${n(d.daysReported)} of ${n(d.dates.length)}`,
            label: 'days with data',
            tone: d.daysReported > 0 ? 'accent' : 'muted',
            icon: <CalendarIcon size={16} />,
            note: `${plural(d.daysPartial, 'day')} partly reported, ${plural(missing, 'day')} without data`,
          },
          {
            key: 'latest',
            value: data.domains.find((x) => x.domain === d.domain)?.latestReportDay
              ? fullDay(data.domains.find((x) => x.domain === d.domain)?.latestReportDay ?? d.to)
              : 'None yet',
            label: 'latest reporting day',
            tone: 'muted',
            icon: <ChartLineIcon size={16} />,
          },
        ]}
      />
      <div className="pm__charts">
        <section className="panel" aria-labelledby="pm-spam-title">
          <div className="card__head">
            <h3 id="pm-spam-title" className="card__title">
              User-reported spam rate
            </h3>
          </div>
          <p className="panel__fine">
            Share of DKIM-authenticated mail delivered to Gmail inboxes that recipients marked as spam. Dashed lines:
            Google’s guideline values.
          </p>
          <TrendChart
            labels={labels}
            series={spamSeries}
            busy={busy}
            format={rate}
            marks={POSTMASTER_SPAM_GUIDELINES}
            minMax={0.004}
            zeroIsData
            height={220}
            caption={`User-reported spam rate of ${d.domain}, ${period}. Gaps are days without data.`}
            emptyText="Google published no spam rate in this period."
          />
        </section>
        <section className="panel" aria-labelledby="pm-errors-title">
          <div className="card__head">
            <h3 id="pm-errors-title" className="card__title">
              Delivery errors
            </h3>
          </div>
          <p className="panel__fine">
            Share of authenticated (SPF or DKIM) mail that Gmail rejected or temporarily refused.
          </p>
          <TrendChart
            labels={labels}
            series={errorSeries}
            busy={busy}
            format={rate}
            minMax={0.01}
            zeroIsData
            height={220}
            caption={`Delivery error rates of ${d.domain}, ${period}. Gaps are days without data.`}
            emptyText="Google published no delivery error rates in this period."
          />
        </section>
      </div>
      <section className="panel" aria-labelledby="pm-reasons-title">
        <div className="card__head">
          <h3 id="pm-reasons-title" className="card__title">
            Delivery errors by reason
          </h3>
          <p className="readout">Last {d.days} days</p>
        </div>
        {reasons.length === 0 ? (
          <p className="faint">
            Google published no breakdown by reason for this period. That is not the same as no errors.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="grid pm__reasons">
              <caption className="visually-hidden">
                Delivery error rates by reason for {d.domain}, {period}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Reason</th>
                  <th scope="col">Type</th>
                  <th scope="col" className="num">
                    Latest
                  </th>
                  <th scope="col" className="num">
                    Highest day
                  </th>
                  <th scope="col" className="num">
                    Days reported
                  </th>
                </tr>
              </thead>
              <tbody>
                {reasons.map((r) => (
                  <tr key={r.metric}>
                    <th scope="row">{r.label}</th>
                    <td data-label="Type">{r.errorType === 'reject' ? 'Rejected' : 'Temporarily refused'}</td>
                    <td className="num" data-label="Latest">
                      {r.latest ? (
                        <span>
                          {rate(r.latest.value)} <span className="faint">{day(r.latest.day)}</span>
                        </span>
                      ) : (
                        'No data'
                      )}
                    </td>
                    <td className="num" data-label="Highest day">
                      {r.highest ? (
                        <span>
                          {rate(r.highest.value)} <span className="faint">{day(r.highest.day)}</span>
                        </span>
                      ) : (
                        'No data'
                      )}
                    </td>
                    <td className="num" data-label="Days reported">
                      {n(r.daysReported)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Explanations() {
  return (
    <details className="disclosure disclosure--inline">
      <summary>What these numbers mean</summary>
      <div className="disclosure__body stack stack--tight">
        <p>
          <strong>User-reported spam rate.</strong> Of the DKIM-authenticated messages Gmail delivered to inboxes, the
          share recipients marked as spam. Mail Gmail already put in spam cannot be reported, so a low rate does not
          prove inbox placement. Google’s sender guidelines ask to stay below 0.1% and never reach 0.3%.
        </p>
        <p>
          <strong>Delivery errors.</strong> Of the authenticated (SPF or DKIM) messages, the share Gmail rejected or
          temporarily refused, with the reasons Google names.
        </p>
        <p>
          <strong>Gaps.</strong> Google publishes data only on days with enough mail to personal Gmail accounts, and
          leaves out low-volume days for privacy. A gap means no data, never zero. Data usually arrives within a day, in
          UTC.
        </p>
        <p>
          These are aggregate figures for the whole domain, including mail not sent by ColdOutbox. They name no
          recipient or campaign, and ColdOutbox does not turn them into a score or change sending because of them.
        </p>
      </div>
    </details>
  );
}

/** Where the browser lands after a Postmaster consent that could not be tied to a workspace. */
export function PostmasterConnectionResultPage() {
  const [params] = useSearchParams();
  const result = params.get('postmaster');
  useDocumentTitle('Postmaster Tools connection');
  const text = isResult(result) ? RESULT_TEXT[result].text : RESULT_TEXT.invalid.text;
  return (
    <main id="main" className="container page">
      <section className="empty-state empty-state--art" aria-labelledby="pm-connection-title">
        <EmptyArt kind="domain" />
        <h1 id="pm-connection-title">Postmaster Tools not connected</h1>
        <p role="alert">{text}</p>
        <Link className="btn btn--primary" to="/">
          Go to the start page
        </Link>
      </section>
    </main>
  );
}
