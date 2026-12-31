import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import type { PerformanceRowView, PerformanceView } from '@coldoutbox/contracts';
import { getPerformance } from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { TrendChart } from './charts.tsx';
import { ErrorNotice, SkeletonRows, formatDateTime } from './common.tsx';
import { Badge, formatDay, n } from './leads.tsx';
import { ANALYTICS_STATUS_TEXT } from './website-settings.tsx';

type Analytics = PerformanceView['analytics'];

/**
 * Mailboxes and domains side by side for one period (Results): what each
 * handed over, genuine replies, bounces, opt-outs, the latest manual
 * placement test and, when Simple Analytics is connected, website visits with
 * the mailbox's code. Visits are website visits, never email clicks or
 * people, so no click rate is computed. Notes are advice only; nothing here
 * pauses a campaign.
 */

const shortDay = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });

const FOLDER_TEXT: Record<string, string> = {
  inbox: 'Inbox',
  primary: 'Primary',
  other_tab: 'Other tab',
  spam: 'Spam',
  not_found: 'Not found',
};

/** How much of the period the numbers cover, when not all of it. */
function coverageText(a: Analytics, days: number) {
  if (!a.coveredFrom || !a.coveredTo || a.coveredDays >= days) return '';
  return ` Partial: only ${String(a.coveredDays)} of ${String(days)} days were read (${formatDay(a.coveredFrom)} to ${formatDay(a.coveredTo)}). Other days are unknown, not zero, and the period is not compared with the one before.`;
}

function eventsText(a: Analytics, days: number) {
  if (a.events.length === 0 || !a.coveredTo) return '';
  if (!a.eventsRead) return ` Event totals for ${String(days)} days have not been read; refresh to read them.`;
  return a.coveredDays < days ? ` Event totals are for the ${String(days)} days to ${formatDay(a.coveredTo)}.` : '';
}

function analyticsLine(a: Analytics, days: number, workspaceId: string) {
  const settings = <Link to={`/w/${workspaceId}/settings#website`}>Website attribution settings</Link>;
  switch (a.state) {
    case 'not_available':
      return <>Website visits: not set up on this ColdOutbox server.</>;
    case 'not_connected':
      return <>Website visits: connect Simple Analytics in {settings} to compare visits per mailbox.</>;
    case 'not_synced':
      return <>Website visits: not read yet. Refresh in {settings}.</>;
    case 'error':
      return (
        <>
          Website visits: the last refresh failed. {ANALYTICS_STATUS_TEXT[a.lastStatus ?? ''] ?? ''}
          {!a.lastSyncedAt
            ? ' No numbers have been read yet.'
            : a.coveredDays > 0
              ? ` Showing the numbers read on ${formatDateTime(a.lastSyncedAt)}.`
              : ` The numbers read on ${formatDateTime(a.lastSyncedAt)} do not cover this period.`}
          {coverageText(a, days)}
          {eventsText(a, days)} {settings}
        </>
      );
    case 'partial':
      return (
        <>
          Website visits:
          {a.coveredDays > 0
            ? `${coverageText(a, days)}${eventsText(a, days)}`
            : ' the last reading does not cover this period.'}{' '}
          Refresh in {settings} to read it again.
        </>
      );
    default:
      return (
        <>
          Website visits from Simple Analytics, refreshed {a.lastSyncedAt ? formatDateTime(a.lastSyncedAt) : 'recently'}
          .{a.attributionOn ? '' : ' Attribution is off, so new visits cannot be linked to mailboxes.'}
          {eventsText(a, days)}
        </>
      );
  }
}

/** Why there is no number when no day of the period was read. */
const NO_READING: Record<Analytics['state'], string> = {
  not_available: 'Unavailable',
  not_connected: 'Not connected',
  not_synced: 'Not read yet',
  error: 'Unavailable',
  partial: 'Period not covered',
  ok: 'Unavailable',
};

function Visits({ row, analytics, days }: { row: PerformanceRowView; analytics: Analytics; days: number }) {
  if (!row.visits)
    return (
      <span className="faint" title="Unknown, not zero">
        {analytics.coveredDays === 0
          ? NO_READING[analytics.state]
          : row.domain !== null && row.code === null
            ? 'No code'
            : 'Not read yet'}
      </span>
    );
  const prev = row.previousVisits?.pageviews ?? null;
  const delta = prev === null ? null : row.visits.pageviews - prev;
  return (
    <span className="perf-visits">
      <span className="num">{n(row.visits.pageviews)}</span>
      {analytics.coveredDays < days ? (
        <span className="cell-sub">
          partial: {analytics.coveredDays} of {days} days
        </span>
      ) : null}
      {row.visitsMissing > 0 ? (
        <span className="cell-sub">
          without {row.visitsMissing} of {row.mailboxes} mailboxes
        </span>
      ) : null}
      {delta !== null && delta !== 0 ? (
        <span className="cell-sub" data-trend={delta > 0 ? 'up' : 'down'}>
          {delta > 0 ? '+' : ''}
          {n(delta)} vs before
        </span>
      ) : null}
    </span>
  );
}

function PerformanceTable({
  rows,
  by,
  analytics,
  days,
}: {
  rows: PerformanceRowView[];
  by: 'mailbox' | 'domain';
  analytics: Analytics;
  days: number;
}) {
  return (
    <div className="table-scroll" tabIndex={0} role="region" aria-label={by === 'mailbox' ? 'By mailbox' : 'By domain'}>
      <table className="grid grid--perf">
        <thead>
          <tr>
            <th scope="col">{by === 'mailbox' ? 'Mailbox' : 'Domain'}</th>
            <th scope="col" className="num" title="Campaign emails the provider accepted">
              Sent
            </th>
            <th scope="col" className="num">
              Human replies
            </th>
            <th scope="col" className="num" title="Permanent delivery failures reported back">
              Bounces
            </th>
            <th scope="col" className="num">
              Opt-outs
            </th>
            <th scope="col" className="num" title="Refused by the provider">
              Refused
            </th>
            <th scope="col" className="num" title="Website pageviews with this mailbox's code">
              Website visits
            </th>
            {by === 'mailbox' ? <th scope="col">Placement test</th> : null}
            <th scope="col">Notes</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} data-warn={r.notes.some((x) => x.tone === 'warn') || undefined}>
              <th scope="row">
                <span className="cell-mono">{r.label}</span>
                <span className="cell-sub">
                  {by === 'mailbox'
                    ? [
                        r.code ? `code ${r.code}` : null,
                        `${n(r.accepted)} handed over`,
                        r.uncertain > 0 ? `${n(r.uncertain)} uncertain` : null,
                        r.automaticReplies > 0 ? `${n(r.automaticReplies)} automatic replies` : null,
                        r.deliveryReports > 0 ? `${n(r.deliveryReports)} delivery reports` : null,
                        r.connected ? null : 'not connected',
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : `${n(r.mailboxes)} mailbox${r.mailboxes === 1 ? '' : 'es'}`}
                </span>
              </th>
              <td className="num" data-label="Sent">
                {n(r.sent)}
              </td>
              <td className="num" data-label="Human replies">
                {n(r.humanReplies)}
              </td>
              <td className="num" data-label="Bounces" data-tone={r.bounces > 0 ? 'down' : undefined}>
                {n(r.bounces)}
              </td>
              <td className="num" data-label="Opt-outs">
                {n(r.optOuts)}
              </td>
              <td className="num" data-label="Refused">
                {n(r.refused)}
              </td>
              <td className="num" data-label="Website visits">
                <span>
                  <Visits row={r} analytics={analytics} days={days} />
                  {r.events && r.events.some((e) => e.total > 0) ? (
                    <span className="cell-sub">
                      {r.events
                        .filter((e) => e.total > 0)
                        .map((e) => `${n(e.total)} ${e.event}`)
                        .join(' · ')}
                    </span>
                  ) : null}
                </span>
              </td>
              {by === 'mailbox' ? (
                <td data-label="Placement test">
                  {r.placement ? (
                    <span>
                      {r.placement.folder ? (
                        <Badge
                          tone={r.placement.folder === 'spam' || r.placement.folder === 'not_found' ? 'down' : 'ok'}
                        >
                          {FOLDER_TEXT[r.placement.folder] ?? r.placement.folder}
                        </Badge>
                      ) : (
                        <span className="faint">Not recorded</span>
                      )}
                      <span className="cell-sub">
                        {r.placement.observedOn
                          ? formatDay(r.placement.observedOn)
                          : formatDateTime(r.placement.createdAt)}
                      </span>
                    </span>
                  ) : (
                    <span className="faint">No test</span>
                  )}
                </td>
              ) : null}
              <td className="cell-why" data-label="Notes">
                {r.notes.length === 0 ? (
                  <span className="faint">{r.sent === 0 ? 'No activity' : 'Nothing to note'}</span>
                ) : (
                  <ul className="perf-notes">
                    {r.notes.map((note) => (
                      <li key={note.code} data-tone={note.tone}>
                        {note.text}
                      </li>
                    ))}
                  </ul>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function MailboxPerformance({ workspaceId, days }: { workspaceId: string; days: number }) {
  const [by, setBy] = useState<'mailbox' | 'domain'>('mailbox');
  const perf = useQuery({
    queryKey: [...workspaceKey(workspaceId), 'performance', days],
    queryFn: () => getPerformance(workspaceId, days),
    placeholderData: keepPreviousData,
  });
  const p = perf.data;
  const rows = p ? (by === 'mailbox' ? p.mailboxes : p.domains) : [];
  return (
    <section className="card perf" aria-labelledby="mailbox-activity-title">
      <div className="card__head">
        <div>
          <h2 id="mailbox-activity-title" className="card__title">
            Mailboxes and domains
          </h2>
          <p className="panel__fine">
            Campaign sending, replies and problems per sender, for the last {days} days. Dates are in UTC.
          </p>
        </div>
        <div className="segmented" role="radiogroup" aria-label="Group by">
          {(
            [
              ['mailbox', 'By mailbox'],
              ['domain', 'By domain'],
            ] as const
          ).map(([value, label]) => (
            <label key={value}>
              <input
                type="radio"
                name="perf-by"
                checked={by === value}
                onChange={() => {
                  setBy(value);
                }}
              />
              {label}
            </label>
          ))}
        </div>
      </div>
      {perf.isPending ? (
        <SkeletonRows rows={3} label="Loading mailbox performance" />
      ) : perf.isError ? (
        <ErrorNotice error={perf.error} onRetry={() => void perf.refetch()} />
      ) : p ? (
        <>
          <p className="perf__analytics" data-state={p.analytics.state}>
            {analyticsLine(p.analytics, p.days, workspaceId)}
          </p>
          {rows.length === 0 ? (
            <p className="faint">No mailboxes connected yet.</p>
          ) : (
            <PerformanceTable rows={rows} by={by} analytics={p.analytics} days={p.days} />
          )}
          {p.analytics.trend.length > 0 ? (
            <div className="perf__trend">
              <h3 className="breakdown__title">Website visits per day</h3>
              <TrendChart
                labels={p.analytics.trend.map((t) => shortDay.format(new Date(`${t.day}T00:00:00Z`)))}
                height={200}
                caption={`Website pageviews with a mailbox code and all pageviews of ${p.analytics.siteHost ?? 'the website'}, last ${String(p.days)} days.`}
                emptyText="No recorded website visits on the days read."
                gapLabel="Not read"
                series={[
                  {
                    key: 'attributed',
                    label: 'With a mailbox code',
                    color: '--tone-accepted',
                    values: p.analytics.trend.map((t) => t.attributed),
                  },
                  {
                    key: 'site',
                    label: 'Whole website',
                    color: '--color-muted',
                    values: p.analytics.trend.map((t) => t.site),
                  },
                ]}
              />
            </div>
          ) : null}
          <p className="faint">
            Website visits come from your Simple Analytics account and are not email clicks or people: security
            scanners, repeat visits, forwarding and privacy blockers all change them. No visits does not mean spam. Use
            a placement test to check where mail lands.
          </p>
        </>
      ) : null}
    </section>
  );
}
