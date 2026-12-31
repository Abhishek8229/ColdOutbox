import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { WebsiteSettingsView } from '@coldoutbox/contracts';
import {
  connectAnalytics,
  disconnectAnalytics,
  getWebsiteSettings,
  refreshAnalytics,
  saveAttribution,
  setAttributionCode,
} from '../api.ts';
import { workspaceKey } from './AppShell.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime } from './common.tsx';
import { RefreshIcon } from './icons.ts';
import { Badge, formatDay } from './leads.tsx';

export const websiteKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'website'] as const;

const PRICING_URL = 'https://www.simpleanalytics.com/pricing';

/** What the last reading's status means and what to do about it. */
export const ANALYTICS_STATUS_TEXT: Record<string, string> = {
  ok: 'Up to date',
  invalid_key:
    'Simple Analytics refused the API key. An owner creates or copies a key (sa_api_key_…) in the Simple Analytics account settings and saves it in ColdOutbox.',
  forbidden:
    'The API key may not read this website. An owner saves a key from the account or team that owns the website, and checks the website name.',
  plan_required:
    'The Simple Analytics account does not include Stats API access. Check the account’s plan (an active trial also works), then refresh.',
  badge_required:
    'Simple Analytics locked this website because its badge is missing. Add the badge to the website or change the account’s plan, then refresh.',
  not_found:
    'Simple Analytics does not know this website. An owner saves the name exactly as the Simple Analytics dashboard shows it.',
  rate_limited: 'Simple Analytics asked ColdOutbox to wait. Refresh again once the button is available.',
  unavailable: 'Simple Analytics did not answer. Refresh again later.',
  invalid_response:
    'Simple Analytics sent an answer ColdOutbox could not read. Refresh later; if it keeps happening, tell the server’s operator.',
};

export function useWebsiteSettings(workspaceId: string) {
  return useQuery({ queryKey: websiteKey(workspaceId), queryFn: () => getWebsiteSettings(workspaceId) });
}

/**
 * Website attribution (one website, one stable code per sending mailbox) and
 * the optional Simple Analytics connection that counts visits per code. Both
 * are off until an owner turns them on, and neither affects sending.
 */
export function WebsiteSettings({ workspaceId }: { workspaceId: string }) {
  const settings = useWebsiteSettings(workspaceId);
  if (settings.isPending) return <SkeletonRows rows={4} label="Loading website settings" />;
  if (settings.isError) return <ErrorNotice error={settings.error} onRetry={() => void settings.refetch()} />;
  return (
    <div className="website-settings stack">
      <AttributionForm
        key={settings.data.attribution?.updatedAt ?? 'new'}
        workspaceId={workspaceId}
        s={settings.data}
      />
      <CodesTable workspaceId={workspaceId} s={settings.data} />
      <AnalyticsConnection workspaceId={workspaceId} s={settings.data} />
    </div>
  );
}

function useSave(workspaceId: string) {
  const client = useQueryClient();
  return (next: WebsiteSettingsView) => {
    client.setQueryData(websiteKey(workspaceId), next);
    void client.invalidateQueries({ queryKey: [...workspaceKey(workspaceId), 'performance'] });
  };
}

function AttributionForm({ workspaceId, s }: { workspaceId: string; s: WebsiteSettingsView }) {
  const ids = useId();
  const store = useSave(workspaceId);
  const [enabled, setEnabled] = useState(s.attribution?.enabled ?? false);
  const [site, setSite] = useState(s.attribution?.siteHost ?? '');
  const [plainText, setPlainText] = useState(s.attribution?.plainText ?? 'as_written');
  const save = useMutation({
    mutationFn: () => saveAttribution(workspaceId, { enabled, site, plainText }),
    onSuccess: store,
  });
  const manage = s.can.manage;
  return (
    <section className="card" aria-labelledby={`${ids}-title`}>
      <div className="card__head">
        <h3 id={`${ids}-title`} className="card__title">
          Website attribution
        </h3>
        <Badge tone={s.attribution?.enabled ? 'ok' : 'muted'}>{s.attribution?.enabled ? 'On' : 'Off'}</Badge>
      </div>
      <p className="faint">
        Your website. Each mailbox’s own attribution link (under Mailboxes, for example{' '}
        <span className="cell-mono">example.com/?ref=m1</span>) must point to it, and campaigns use those links only
        where you turn attribution on. The switch below is for Compose emails: a link to your website gets the sending
        mailbox’s code. The code names the mailbox, never the recipient: no pixels, no redirects, no other website
        changes. Visits are an indirect signal, never proof that an email reached the inbox.
      </p>
      <form
        className="form form--two"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <label className="check field--full">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!manage}
            onChange={(e) => {
              setEnabled(e.target.checked);
            }}
          />
          In Compose emails, add the sending mailbox's code to links to my website
        </label>
        <div className="field">
          <label htmlFor={`${ids}-site`}>Website</label>
          <input
            id={`${ids}-site`}
            className="input"
            value={site}
            disabled={!manage}
            placeholder="example.com"
            onChange={(e) => {
              setSite(e.target.value);
            }}
          />
          <p className="field__hint">
            Only this website and its www. address. Subdomains and other sites stay as written.
          </p>
        </div>
        <div className="field">
          <label htmlFor={`${ids}-plain`}>Plain-text version</label>
          <select
            id={`${ids}-plain`}
            className="select"
            value={plainText}
            disabled={!manage}
            onChange={(e) => {
              setPlainText(e.target.value as 'as_written' | 'full_url');
            }}
          >
            <option value="as_written">Keep the text as written (no code)</option>
            <option value="full_url">Show the full link with the code</option>
          </select>
          <p className="field__hint">
            Plain text cannot show one text and link elsewhere. Most mail programs show the HTML version, which keeps
            your text and links with the code.
          </p>
        </div>
        {manage ? (
          <div className="actions field--full">
            <button type="submit" className="btn btn--primary" disabled={save.isPending || !site.trim()}>
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            <span className="faint">Approved drafts that link to the website need approval again after a change.</span>
          </div>
        ) : (
          <p className="faint field--full">Only owners change these settings.</p>
        )}
      </form>
      {save.isError ? <ErrorNotice error={save.error} /> : null}
    </section>
  );
}

function CodesTable({ workspaceId, s }: { workspaceId: string; s: WebsiteSettingsView }) {
  const store = useSave(workspaceId);
  const [editing, setEditing] = useState<{ mailboxId: string; code: string } | null>(null);
  const save = useMutation({
    mutationFn: (input: { mailboxId: string; code: string }) =>
      setAttributionCode(workspaceId, input.mailboxId, input.code),
    onSuccess: (next) => {
      setEditing(null);
      store(next);
    },
  });
  if (s.codes.length === 0)
    return (
      <p className="faint">
        {s.attribution?.enabled
          ? 'No mailboxes yet. Each mailbox gets a code when it is connected and an owner opens this page.'
          : 'Turn attribution on to give every sending mailbox its code.'}
      </p>
    );
  return (
    <section className="card" aria-labelledby="codes-title">
      <div className="card__head">
        <h3 id="codes-title" className="card__title">
          Mailbox codes
        </h3>
      </div>
      <p className="faint">
        Made once per mailbox and kept when mailboxes are renamed, reordered or removed, so earlier visits keep their
        meaning. A mailbox’s own website link (set up under Mailboxes) uses its code; changing the code here changes
        that link too.
      </p>
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Mailbox codes">
        <table className="grid">
          <thead>
            <tr>
              <th scope="col">Mailbox</th>
              <th scope="col">Domain</th>
              <th scope="col">Code</th>
              <th scope="col">Link becomes</th>
              <th scope="col">Mailbox link</th>
            </tr>
          </thead>
          <tbody>
            {s.codes.map((c) => (
              <tr key={c.mailboxId}>
                <th scope="row">
                  {c.email ?? <span className="faint">Removed mailbox</span>}
                  {c.email && !c.connected ? <span className="cell-sub">Not connected</span> : null}
                </th>
                <td data-label="Domain">{c.domain}</td>
                <td data-label="Code">
                  {editing?.mailboxId === c.mailboxId ? (
                    <form
                      className="inline-edit"
                      onSubmit={(e) => {
                        e.preventDefault();
                        save.mutate(editing);
                      }}
                    >
                      <label className="visually-hidden" htmlFor={`code-${c.mailboxId}`}>
                        Code for {c.email ?? 'removed mailbox'}
                      </label>
                      <input
                        id={`code-${c.mailboxId}`}
                        className="input input--small cell-mono"
                        value={editing.code}
                        maxLength={32}
                        onChange={(e) => {
                          setEditing({ mailboxId: c.mailboxId, code: e.target.value });
                        }}
                      />
                      <button type="submit" className="btn btn--primary btn--small" disabled={save.isPending}>
                        Save
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--small"
                        onClick={() => {
                          setEditing(null);
                          save.reset();
                        }}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <span className="inline-edit">
                      <span className="cell-mono">{c.code}</span>
                      {s.can.manage ? (
                        <button
                          type="button"
                          className="btn btn--ghost btn--small"
                          onClick={() => {
                            setEditing({ mailboxId: c.mailboxId, code: c.code });
                          }}
                        >
                          Change
                        </button>
                      ) : null}
                    </span>
                  )}
                </td>
                <td data-label="Link becomes">
                  <span className="cell-mono cell-sub">{c.example ?? '—'}</span>
                </td>
                <td data-label="Mailbox link">
                  {c.url === null ? (
                    <span className="faint">Not set up</span>
                  ) : c.enabled ? (
                    <span className="cell-mono">{c.url}</span>
                  ) : (
                    <span className="faint">Off</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {save.isError ? <ErrorNotice error={save.error} /> : null}
    </section>
  );
}

function AnalyticsConnection({ workspaceId, s }: { workspaceId: string; s: WebsiteSettingsView }) {
  const ids = useId();
  const store = useSave(workspaceId);
  const a = s.analytics;
  const [hostname, setHostname] = useState(a.hostname ?? s.attribution?.siteHost ?? '');
  const [apiKey, setApiKey] = useState('');
  const [events, setEvents] = useState(a.events.join(', '));
  const [confirmOff, setConfirmOff] = useState(false);
  const connect = useMutation({
    mutationFn: () =>
      connectAnalytics(workspaceId, {
        hostname,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        events: events
          .split(/[,\n]/)
          .map((e) => e.trim())
          .filter(Boolean),
      }),
    onSuccess: (next) => {
      setApiKey('');
      store(next);
    },
  });
  const refresh = useMutation({ mutationFn: () => refreshAnalytics(workspaceId), onSuccess: store });
  const disconnect = useMutation({
    mutationFn: () => disconnectAnalytics(workspaceId),
    onSuccess: (next) => {
      setConfirmOff(false);
      store(next);
    },
  });
  // The server sends this only while a refresh would still be refused.
  const waiting = a.nextRefreshAt !== null;
  const failed = a.lastStatus !== null && a.lastStatus !== 'ok';
  const waitingText = failed ? 'Wait to refresh' : 'Refreshed recently';
  return (
    <section className="card" aria-labelledby={`${ids}-sa`}>
      <div className="card__head">
        <h3 id={`${ids}-sa`} className="card__title">
          Simple Analytics
        </h3>
        <Badge tone={a.connected ? (a.lastStatus && a.lastStatus !== 'ok' ? 'warn' : 'ok') : 'muted'}>
          {a.mode === 'off'
            ? 'Not set up'
            : a.connected
              ? a.mode === 'simulated'
                ? 'Simulated'
                : 'Connected'
              : 'Not connected'}
        </Badge>
      </div>
      <p className="faint">
        Counts visits to your website per mailbox code, from your own Simple Analytics account. These are website
        visits, not email clicks or people: scanners, privacy blockers and forwarding all affect them.
      </p>
      <p className="faint">
        This needs a Simple Analytics API key with Stats API access. Whether an account has it depends on its plan (see{' '}
        <a href={PRICING_URL} target="_blank" rel="noreferrer">
          Simple Analytics pricing
        </a>
        ); an active trial also works.
      </p>
      {a.mode === 'off' ? (
        <p className="notice" role="note">
          Website analytics are off on this ColdOutbox server. The server's operator sets WEBSITE_ANALYTICS=live (with
          MAILBOX_TOKEN_KEYS) to allow it.
        </p>
      ) : (
        <>
          {a.connected ? (
            <dl className="facts">
              <div>
                <dt>Website</dt>
                <dd className="cell-mono">{a.hostname}</dd>
              </div>
              <div>
                <dt>Last refreshed</dt>
                <dd>{a.lastSyncedAt ? formatDateTime(a.lastSyncedAt) : 'Not yet'}</dd>
              </div>
              <div>
                <dt>Days read (UTC)</dt>
                <dd>
                  {a.syncedFrom && a.syncedTo ? `${formatDay(a.syncedFrom)} to ${formatDay(a.syncedTo)}` : 'None'}
                </dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  {a.lastStatus
                    ? (ANALYTICS_STATUS_TEXT[a.lastStatus] ?? a.lastStatus)
                    : 'Waiting for the first refresh'}
                  {failed
                    ? a.lastSyncedAt
                      ? ` The numbers read on ${formatDateTime(a.lastSyncedAt)} are kept.`
                      : ' No numbers have been read yet.'
                    : ''}
                  {failed && a.nextRefreshAt ? ` Refresh is available at ${formatDateTime(a.nextRefreshAt)}.` : ''}
                </dd>
              </div>
              <div>
                <dt>Events read</dt>
                <dd>{a.events.length > 0 ? a.events.join(', ') : 'Visits only'}</dd>
              </div>
            </dl>
          ) : null}
          {s.can.manage ? (
            <form
              className="form form--two"
              onSubmit={(e) => {
                e.preventDefault();
                connect.mutate();
              }}
            >
              <div className="field">
                <label htmlFor={`${ids}-host`}>Website in Simple Analytics</label>
                <input
                  id={`${ids}-host`}
                  className="input"
                  value={hostname}
                  placeholder="example.com"
                  onChange={(e) => {
                    setHostname(e.target.value);
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor={`${ids}-key`}>API key{a.connected ? ' (leave empty to keep the saved key)' : ''}</label>
                <input
                  id={`${ids}-key`}
                  className="input cell-mono"
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  placeholder={a.mode === 'simulated' ? 'Not needed in simulation' : 'sa_api_key_…'}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                  }}
                />
                <p className="field__hint">Stored encrypted and never shown again.</p>
              </div>
              <div className="field field--full">
                <label htmlFor={`${ids}-events`}>Events to count (optional)</label>
                <input
                  id={`${ids}-events`}
                  className="input"
                  value={events}
                  placeholder="resume_download, project_click"
                  onChange={(e) => {
                    setEvents(e.target.value);
                  }}
                />
                <p className="field__hint">
                  Exact event names your website already sends. ColdOutbox never assumes an event exists.
                </p>
              </div>
              <div className="actions field--full">
                <button type="submit" className="btn btn--primary" disabled={connect.isPending || !hostname.trim()}>
                  {connect.isPending ? 'Checking…' : a.connected ? 'Save' : 'Connect'}
                </button>
                {a.connected ? (
                  <>
                    <button
                      type="button"
                      className="btn btn--secondary"
                      disabled={refresh.isPending || waiting}
                      title={waiting && a.nextRefreshAt ? `Available at ${formatDateTime(a.nextRefreshAt)}` : undefined}
                      onClick={() => {
                        refresh.mutate();
                      }}
                    >
                      <RefreshIcon aria-hidden />
                      {refresh.isPending ? 'Refreshing…' : waiting ? waitingText : 'Refresh now'}
                    </button>
                    <button
                      type="button"
                      className="btn btn--ghost"
                      onClick={() => {
                        setConfirmOff(true);
                      }}
                    >
                      Disconnect
                    </button>
                  </>
                ) : null}
              </div>
            </form>
          ) : a.connected && s.can.refresh ? (
            <button
              type="button"
              className="btn btn--secondary"
              disabled={refresh.isPending || waiting}
              onClick={() => {
                refresh.mutate();
              }}
            >
              <RefreshIcon aria-hidden />
              {refresh.isPending ? 'Refreshing…' : waiting ? waitingText : 'Refresh now'}
            </button>
          ) : a.connected ? null : (
            <p className="faint">An owner connects Simple Analytics.</p>
          )}
          {connect.isError ? <ErrorNotice error={connect.error} /> : null}
          {refresh.isError ? <ErrorNotice error={refresh.error} /> : null}
        </>
      )}
      <ConfirmDialog
        open={confirmOff}
        title="Disconnect Simple Analytics?"
        confirmLabel="Disconnect"
        busy={disconnect.isPending}
        error={disconnect.isError ? errorText(disconnect.error) : null}
        onConfirm={() => {
          disconnect.mutate();
        }}
        onClose={() => {
          setConfirmOff(false);
        }}
      >
        <p>The saved key and the cached visit counts are deleted. Attribution codes and sending are not affected.</p>
      </ConfirmDialog>
    </section>
  );
}
