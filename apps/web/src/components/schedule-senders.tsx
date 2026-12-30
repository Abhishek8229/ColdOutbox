import type { CampaignDetail } from '@coldoutbox/contracts';
import { LIMIT_CEILINGS, WORKSPACE_DAILY_CEILING, type CampaignSettings } from '@coldoutbox/core';
import { GlobeIcon, MailIcon } from './icons.ts';
import { Badge, n, plural } from './leads.tsx';

/**
 * The senders a schedule applies to, at the top of Schedule and limits (final revamp). It follows the
 * current, possibly unsaved, sender choice, so it changes as soon as the selection does. Read-only: the
 * figures are the campaign's own limits applied to these mailboxes and change nothing.
 */

type Sender = CampaignDetail['mailboxes'][number];

function SenderFlags({ m }: { m: Sender }) {
  return (
    <>
      {m.simulated ? <Badge tone="info">Simulated</Badge> : null}
      {m.status !== 'connected' ? <Badge tone="warn">Not connected</Badge> : null}
      {m.held || m.domainHeld ? <Badge tone="warn">On hold</Badge> : null}
      {m.status === 'connected' && !m.canSend ? <Badge tone="muted">Read-only</Badge> : null}
    </>
  );
}

export function ScheduleSenders({
  detail,
  settings,
  onChangeSenders,
}: {
  detail: CampaignDetail;
  settings: CampaignSettings;
  onChangeSenders: () => void;
}) {
  const byId = new Map(detail.mailboxes.map((m) => [m.id, m]));
  const chosen = settings.senders.mailboxIds.map((id) => byId.get(id)).filter((m): m is Sender => m !== undefined);
  const limits = settings.limits;
  const mailboxDay = Math.min(limits.mailboxDaily, LIMIT_CEILINGS.mailboxDaily);
  const domainDay = Math.min(limits.domainDaily, LIMIT_CEILINGS.domainDaily);
  const campaignDay = Math.min(limits.campaignDaily, LIMIT_CEILINGS.campaignDaily, WORKSPACE_DAILY_CEILING);

  if (chosen.length === 0)
    return (
      <section className="schedule-senders schedule-senders--empty" aria-labelledby="schedule-senders-title">
        <div>
          <h3 id="schedule-senders-title" className="subhead">
            No senders selected
          </h3>
          <p className="faint">
            {detail.planning
              ? 'None needed yet. The schedule and limits below apply once you choose a mailbox.'
              : 'Choose at least one sending mailbox. The schedule and limits below apply to it.'}
          </p>
        </div>
        <button type="button" className="btn btn--primary btn--small" onClick={onChangeSenders}>
          Select senders
        </button>
      </section>
    );

  const change = (
    <button type="button" className="btn btn--secondary btn--small" onClick={onChangeSenders}>
      Change senders
    </button>
  );

  if (chosen.length === 1) {
    const m = chosen[0] as Sender;
    const day = Math.min(mailboxDay, domainDay, campaignDay);
    return (
      <section className="schedule-senders" aria-labelledby="schedule-senders-title">
        <div className="schedule-senders__head">
          <h3 id="schedule-senders-title" className="subhead">
            Sending from one mailbox
          </h3>
          {change}
        </div>
        <div className="schedule-senders__single">
          <span className="schedule-senders__icon" aria-hidden="true">
            <MailIcon size={16} />
          </span>
          <div className="schedule-senders__who">
            <p className="schedule-senders__address">
              {m.email} <SenderFlags m={m} />
            </p>
            <p className="faint">
              {m.displayName ? `${m.displayName} · ` : ''}
              {m.domain}
            </p>
          </div>
          <p className="schedule-senders__figure">
            <strong>{n(day)}</strong>
            <span className="faint">a day at most</span>
          </p>
        </div>
        <p className="faint schedule-senders__note">
          From this campaign’s limits below. Other campaigns sending from this mailbox add to its daily total.
        </p>
      </section>
    );
  }

  const groups = [
    ...chosen.reduce((g, m) => g.set(m.domain, [...(g.get(m.domain) ?? []), m]), new Map<string, Sender[]>()),
  ]
    .map(([domain, boxes]) => ({ domain, boxes, day: Math.min(domainDay, boxes.length * mailboxDay) }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
  const total = Math.min(
    campaignDay,
    groups.reduce((sum, g) => sum + g.day, 0),
  );
  return (
    <section className="schedule-senders" aria-labelledby="schedule-senders-title">
      <div className="schedule-senders__head">
        <h3 id="schedule-senders-title" className="subhead">
          Sending from {plural(chosen.length, 'mailbox', 'mailboxes')} on {plural(groups.length, 'domain')}
        </h3>
        {change}
      </div>
      <dl className="schedule-senders__totals">
        <div>
          <dt>Mailboxes</dt>
          <dd>{n(chosen.length)}</dd>
        </div>
        <div>
          <dt>Domains</dt>
          <dd>{n(groups.length)}</dd>
        </div>
        <div>
          <dt>Campaign per day, at most</dt>
          <dd>{n(total)}</dd>
        </div>
      </dl>
      <ul className="schedule-senders__groups">
        {groups.map((g) => (
          <li key={g.domain} className="schedule-senders__group">
            <p className="schedule-senders__domain">
              <GlobeIcon size={14} aria-hidden="true" />
              <span>{g.domain}</span>
              <span className="faint">
                {plural(g.boxes.length, 'mailbox', 'mailboxes')} · up to {n(g.day)} a day
              </span>
            </p>
            <ul className="schedule-senders__boxes">
              {g.boxes.map((m) => (
                <li key={m.id}>
                  <span className="cell-mono">{m.email}</span> <SenderFlags m={m} />
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <p className="faint schedule-senders__note">
        Figures use this campaign’s limits below. Other campaigns sending from the same mailboxes add to their daily
        total.
      </p>
    </section>
  );
}
