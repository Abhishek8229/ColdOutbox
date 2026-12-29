import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { displayWebsiteLink } from '@coldoutbox/core';
import { getSenderDistribution } from '../api.ts';
import { campaignKey } from './campaigns.tsx';
import { n, plural } from './leads.tsx';

/**
 * How many of the campaign's people each chosen mailbox will handle, shown in Senders, Messages and
 * Schedule and limits. The counts come from the server's actual assignment (the same one the checks,
 * launch and worker use) for the current, possibly unsaved, sender choice, so they change as soon as the
 * selection or the audience does. Never a client-side estimate. Read-only.
 *
 * With `dailyLimit`, a second column shows each mailbox's daily sending limit (emails a day), kept
 * visibly apart from the assigned people.
 */
export function SenderDistribution({
  workspaceId,
  campaignId,
  mailboxIds,
  dailyLimit,
  dailyTotal,
  attribution = false,
}: {
  workspaceId: string;
  campaignId: string;
  mailboxIds: readonly string[];
  /** Emails a day the mailbox may send for this campaign; omit to show recipients only. */
  dailyLimit?: (mailbox: { id: string; email: string | null; domain: string }) => number;
  /** Emails a day for the whole campaign, when it is not simply the sum of the mailboxes. */
  dailyTotal?: number;
  /**
   * The campaign uses mailbox-specific website attribution: show each mailbox's own link, the exact one
   * its recipients' drafts are filled with (from the server, by mailbox). Hidden entirely when off.
   */
  attribution?: boolean;
}) {
  const q = useQuery({
    queryKey: [...campaignKey(workspaceId, campaignId), 'sender-distribution', mailboxIds.join(',')],
    queryFn: () => getSenderDistribution(workspaceId, campaignId, mailboxIds),
    enabled: mailboxIds.length > 0,
    placeholderData: keepPreviousData,
  });
  if (mailboxIds.length === 0) return null;
  const d = q.data;
  const limits = dailyLimit ? (d?.mailboxes ?? []).map((m) => dailyLimit(m)) : [];
  const limitSum = limits.reduce((a, b) => a + b, 0);
  return (
    <section className="sender-split" aria-labelledby={`sender-split-${campaignId}`} aria-busy={q.isFetching}>
      <h3 id={`sender-split-${campaignId}`} className="subhead">
        Recipients per mailbox
      </h3>
      {q.isError ? (
        <p className="faint">The distribution could not be loaded. Step 6 still shows it.</p>
      ) : !d ? (
        <p className="faint">Loading the distribution…</p>
      ) : (
        <>
          <div className="table-scroll">
            <table className="grid sender-split__table">
              <caption className="visually-hidden">
                People assigned to each chosen mailbox{dailyLimit ? ', and its daily sending limit' : ''}
                {attribution ? ', and the website link its recipients get' : ''}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Mailbox</th>
                  <th scope="col" className="num">
                    Assigned recipients
                  </th>
                  {dailyLimit ? (
                    <th scope="col" className="num">
                      Daily limit <span className="faint">(emails a day)</span>
                    </th>
                  ) : null}
                  {attribution ? <th scope="col">Attribution link</th> : null}
                </tr>
              </thead>
              <tbody>
                {d.mailboxes.map((m, i) => (
                  <tr key={m.id}>
                    <th scope="row" className="cell-mono">
                      {m.email ?? <span className="faint">Removed mailbox</span>}
                    </th>
                    <td className="num">{n(m.recipients)}</td>
                    {dailyLimit ? <td className="num">{n(limits[i] ?? 0)}</td> : null}
                    {attribution ? (
                      m.websiteLink ? (
                        <td className="cell-mono sender-split__link">{displayWebsiteLink(m.websiteLink)}</td>
                      ) : (
                        <td className="sender-split__link sender-split__link--missing">
                          Not set up.{' '}
                          <Link to={`/w/${workspaceId}/mailboxes`} className="link-button">
                            Set up
                          </Link>
                        </td>
                      )
                    ) : null}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td className="num">{n(d.total)}</td>
                  {dailyLimit ? <td className="num">{n(dailyTotal ?? limitSum)}</td> : null}
                  {attribution ? <td /> : null}
                </tr>
              </tfoot>
            </table>
          </div>
          {d.unassigned > 0 ? (
            <p className="notice notice--warn" role="note">
              {plural(d.unassigned, 'person is', 'people are')} not assigned: they already have a message from a mailbox
              that is not chosen here, and nobody is moved to another one. Choose that mailbox again, or remove them.
            </p>
          ) : null}
          <p className="faint sender-split__note">
            {plural(d.total, 'person', 'people')} in the audience, shared equally between the chosen mailboxes. People
            who already have a message from a mailbox keep it, so counts can differ by more than one. A person’s
            follow-ups always come from the same mailbox as their first email.
            {dailyLimit
              ? ' Assigned recipients are people for the whole campaign; the daily limit is how many emails (first emails and follow-ups) a mailbox may send in a day.'
              : ''}{' '}
            The checks in step 6 show who of them is eligible.
            {attribution
              ? ' Each person’s {{portfolio_link}} is filled with the link of the mailbox they are assigned to.'
              : ''}
          </p>
        </>
      )}
    </section>
  );
}
