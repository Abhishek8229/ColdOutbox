import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { DomainGroup, MailboxOverview, MailboxSummary, MailProviderValue } from '@coldoutbox/contracts';
import {
  disconnectMailbox,
  getMailboxes,
  getMembers,
  grantMailboxAccess,
  removeMailbox,
  revokeMailboxAccess,
  startMailboxConnect,
  syncMailbox,
} from '../api.ts';
import { useWorkspaceOutlet, workspaceKey } from '../components/AppShell.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import { Badge, n, plural, type Tone } from '../components/leads.tsx';
import { CONNECT_RESULT_TEXT, REVOKE_HELP, STATUS_LABEL, ago, isConnectResult, providerLabel } from '../mail-text.ts';

export const mailboxesKey = (workspaceId: string) => [...workspaceKey(workspaceId), 'mailboxes'] as const;

const STATUS_TONE: Record<MailboxSummary['status'], Tone> = {
  connected: 'ok',
  reconnect_required: 'down',
  disconnected: 'muted',
};

type Pending =
  | { kind: 'connect'; provider: MailProviderValue; reconnect?: MailboxSummary; sending?: boolean }
  | { kind: 'disconnect'; mailbox: MailboxSummary }
  | { kind: 'remove'; mailbox: MailboxSummary }
  | null;

/**
 * Mailboxes (1.01, 1.02, 1.04, 2.18): domains above their mailboxes, each
 * mailbox's connection and sync state with the next step, and connecting,
 * reconnecting, disconnecting and removing. Separate from signing in.
 */
export function MailboxesPage() {
  const { workspace } = useWorkspaceOutlet();
  useDocumentTitle(`Mailboxes · ${workspace.name}`);
  const client = useQueryClient();
  const canManage = workspace.permissions.includes('mailboxes.manage');
  const [params, setParams] = useSearchParams();
  const [pending, setPending] = useState<Pending>(null);
  const [announcement, setAnnouncement] = useState('');
  const resultRef = useRef<HTMLDivElement>(null);
  const result = params.get('connect');
  // After Sync now, or a new connection, check every few seconds for a while.
  const fastUntil = useRef(0);

  const overview = useQuery({
    queryKey: mailboxesKey(workspace.id),
    queryFn: () => getMailboxes(workspace.id),
    refetchInterval: (q) => {
      const busy = q.state.data?.domains.some((d) =>
        d.mailboxes.some((m) => m.status === 'connected' && (m.sync.syncing || m.sync.lastSuccessAt === null)),
      );
      return busy || Date.now() < fastUntil.current ? 3_000 : 30_000;
    },
  });

  useEffect(() => {
    fastUntil.current = Date.now() + 30_000;
    if (isConnectResult(result)) resultRef.current?.focus();
  }, [result]);

  const refresh = () => {
    fastUntil.current = Date.now() + 30_000;
    return client.invalidateQueries({ queryKey: mailboxesKey(workspace.id) });
  };

  const action = useMutation({
    mutationFn: async (p: NonNullable<Pending>) => {
      if (p.kind === 'connect') {
        const { authorizationUrl } = await startMailboxConnect(workspace.id, p.provider, p.reconnect?.id, p.sending);
        // The provider's own consent screen; it sends the browser back to ColdOutbox.
        window.location.assign(authorizationUrl);
        return null;
      }
      if (p.kind === 'disconnect') return { p, out: await disconnectMailbox(workspace.id, p.mailbox.id) };
      return { p, out: await removeMailbox(workspace.id, p.mailbox.id) };
    },
    onSuccess: async (done) => {
      if (!done) return;
      setPending(null);
      const { p, out } = done;
      const help = REVOKE_HELP[p.mailbox.provider];
      setAnnouncement(
        `${p.mailbox.email} ${p.kind === 'remove' ? 'was removed with its stored conversations' : 'was disconnected'}.${
          out.revocation === 'revoked' ? '' : ` Also remove ColdOutbox in ${help.label}.`
        }`,
      );
      await refresh();
    },
  });

  const data = overview.data;
  const providersOn = data?.settings.providers.filter((p) => p.available) ?? [];

  return (
    <div className="stack">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Mailboxes</h1>
          <p className="tool-head__lead">
            Work mailboxes on Google Workspace or Microsoft 365, each connected separately from your sign-in. Reading
            and sending are separate permissions. Nothing is tracked.
          </p>
        </div>
        {canManage && providersOn.length > 0 && data ? (
          <p className="readout">
            {n(data.total)} of {n(data.settings.maxPerWorkspace)} mailboxes used
          </p>
        ) : null}
      </header>

      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      {isConnectResult(result) ? (
        <div
          ref={resultRef}
          tabIndex={-1}
          className={`notice notice--dismissable ${
            CONNECT_RESULT_TEXT[result].tone === 'ok'
              ? 'notice--ok'
              : CONNECT_RESULT_TEXT[result].tone === 'warn'
                ? 'notice--warn'
                : 'notice--error'
          }`}
          role={CONNECT_RESULT_TEXT[result].tone === 'error' ? 'alert' : 'status'}
        >
          <p>{CONNECT_RESULT_TEXT[result].text}</p>
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              setParams({}, { replace: true });
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {announcement ? (
        <div className="notice notice--ok notice--dismissable">
          <p>{announcement}</p>
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              setAnnouncement('');
            }}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {overview.isPending ? (
        <SkeletonRows rows={4} label="Loading mailboxes" />
      ) : overview.isError ? (
        <ErrorNotice error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <>
          <ModeNotice settings={data?.settings} />
          {canManage && providersOn.length > 0 ? (
            <section className="card" aria-labelledby="connect-title">
              <div className="card__head">
                <h2 id="connect-title" className="card__title">
                  Connect a mailbox
                </h2>
                <p className="readout">
                  {data ? `${n(data.total)} of ${n(data.settings.maxPerWorkspace)} used` : null}
                </p>
              </div>
              <p className="faint">
                You choose the account on the provider’s own screen. Reading comes first; sending is a separate
                permission you can add per mailbox. Personal Gmail and Outlook.com accounts cannot be connected.
              </p>
              <div className="actions">
                {(['google', 'microsoft'] as const).map((provider) => {
                  const available = providersOn.some((p) => p.provider === provider);
                  return (
                    <button
                      key={provider}
                      type="button"
                      className={provider === 'google' ? 'btn btn--primary' : 'btn btn--secondary'}
                      disabled={!available}
                      onClick={() => {
                        action.reset();
                        setPending({ kind: 'connect', provider });
                      }}
                    >
                      Connect {providerLabel(provider)}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {data && data.total > 0 ? (
            <>
              <p className="summary-strip" aria-label="Mailbox summary">
                <span className="summary-strip__item">{plural(data.total, 'mailbox', 'mailboxes')}</span>
                <span className="summary-strip__item" data-tone="ok">
                  {n(data.connected)} connected
                </span>
                <span className="summary-strip__item" data-tone={data.needsAttention > 0 ? 'warn' : undefined}>
                  {data.needsAttention > 0 ? `${n(data.needsAttention)} need attention` : 'Nothing needs attention'}
                </span>
                <span className="summary-strip__item">{plural(data.domains.length, 'domain')}</span>
              </p>
              {data.domains.map((domain) => (
                <DomainCard
                  key={domain.domain}
                  domain={domain}
                  workspaceId={workspace.id}
                  canManage={canManage}
                  available={providersOn.map((p) => p.provider)}
                  onAction={(p) => {
                    action.reset();
                    setPending(p);
                  }}
                  onChanged={() => void refresh()}
                />
              ))}
            </>
          ) : (
            <section className="empty-state" aria-labelledby="no-mailboxes">
              <h2 id="no-mailboxes">No mailboxes connected yet.</h2>
              <p>
                {canManage
                  ? 'Connect the work mailboxes you write from. ColdOutbox then shows conversations with your leads in one inbox.'
                  : 'An owner of this workspace connects mailboxes.'}
              </p>
            </section>
          )}
        </>
      )}

      <ConnectAndConfirmDialogs
        pending={pending}
        lookbackDays={data?.settings.lookbackDays ?? 90}
        busy={action.isPending}
        error={action.isError ? errorText(action.error) : null}
        onConfirm={() => {
          if (pending) action.mutate(pending);
        }}
        onClose={() => {
          setPending(null);
        }}
      />
    </div>
  );
}

function ModeNotice({ settings }: { settings: MailboxOverview['settings'] | undefined }) {
  if (!settings) return null;
  if (settings.mode === 'off') {
    return (
      <div className="notice notice--warn">
        <p>
          Mailbox connections are not set up on this server. The operator adds their own Google and Microsoft app
          registrations and an encryption key first. Everything else in ColdOutbox works without them.
        </p>
      </div>
    );
  }
  if (settings.mode === 'simulated') {
    return (
      <div className="notice">
        <p>
          <strong>Simulated providers.</strong> This server uses ColdOutbox’s local provider double for development and
          tests. No real Google or Microsoft account is involved.
        </p>
      </div>
    );
  }
  return null;
}

function ConnectAndConfirmDialogs({
  pending,
  lookbackDays,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  pending: Pending;
  lookbackDays: number;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  if (!pending) return null;
  if (pending.kind === 'connect') {
    const label = providerLabel(pending.provider);
    const google = pending.provider === 'google';
    return (
      <ConfirmDialog
        open
        title={
          pending.sending && pending.reconnect
            ? `Allow sending from ${pending.reconnect.email}`
            : pending.reconnect
              ? `Reconnect ${pending.reconnect.email}`
              : `Connect a ${label} mailbox`
        }
        confirmLabel={`Continue to ${google ? 'Google' : 'Microsoft'}`}
        tone="primary"
        busy={busy}
        error={error}
        onConfirm={onConfirm}
        onClose={onClose}
      >
        <p>
          {google
            ? 'Google will ask you to allow ColdOutbox to read your email messages and settings (read-only).'
            : 'Microsoft will ask you to allow ColdOutbox to read your mail and your basic profile, and to keep that access.'}{' '}
          This is separate from signing in to ColdOutbox.
          {pending.reconnect ? ` Choose ${pending.reconnect.email} on the next screen.` : ''}
        </p>
        <ul className="plain-list mail-disclosure">
          <li>
            ColdOutbox looks at the last {n(lookbackDays)} days and keeps only conversations with leads in this
            workspace. Personal and other mail is left in the mailbox and never stored.
          </li>
          <li>Message text it keeps is stored encrypted and shown as plain text. Images and links are never loaded.</li>
          {pending.sending ? (
            <li>
              {google
                ? 'Google will also ask to let ColdOutbox send email as this mailbox (gmail.send).'
                : 'Microsoft will also ask to let ColdOutbox send mail as you (Mail.Send).'}{' '}
              ColdOutbox sends only messages a person approved or wrote and confirmed, one at a time, from this mailbox
              only. It never forwards, warms up or sends anything automatically on its own.
            </li>
          ) : (
            <li>It does not send, delete, label or mark anything as read.</li>
          )}
          <li>You can disconnect at any time here, and remove the app in your account settings.</li>
        </ul>
      </ConfirmDialog>
    );
  }
  const m = pending.mailbox;
  const help = REVOKE_HELP[m.provider];
  return (
    <ConfirmDialog
      open
      title={pending.kind === 'remove' ? `Remove ${m.email}?` : `Disconnect ${m.email}?`}
      confirmLabel={pending.kind === 'remove' ? 'Remove mailbox' : 'Disconnect'}
      busy={busy}
      error={error}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <p>
        {pending.kind === 'remove'
          ? 'ColdOutbox stops reading it, deletes its stored authorization and deletes every conversation it kept from this mailbox. Leads and their history stay.'
          : 'ColdOutbox stops reading it at once and deletes its stored authorization. Conversations already kept stay visible. You can reconnect later.'}
      </p>
      <p className="faint">
        {m.provider === 'google'
          ? 'Google is asked to revoke the access too.'
          : `Microsoft offers no way for an app to withdraw its own access. Also remove ColdOutbox in ${help.label}.`}
      </p>
    </ConfirmDialog>
  );
}

function DomainCard({
  domain,
  workspaceId,
  canManage,
  available,
  onAction,
  onChanged,
}: {
  domain: DomainGroup;
  workspaceId: string;
  canManage: boolean;
  available: MailProviderValue[];
  onAction: (p: NonNullable<Pending>) => void;
  onChanged: () => void;
}) {
  const id = useId();
  const a = domain.activity;
  const readable = domain.mailboxes.some((m) => m.canRead);
  return (
    <section className="card mail-domain" aria-labelledby={id}>
      <div className="card__head">
        <h2 id={id} className="card__title">
          {domain.domain}
        </h2>
        <p className="readout">
          {plural(domain.mailboxes.length, 'mailbox', 'mailboxes')} · {n(domain.connected)} connected
        </p>
      </div>
      {readable ? (
        <p className="mail-domain__activity">
          Combined: {plural(a.conversations, 'conversation')} with leads · last 30 days {n(a.inbound30)} received,{' '}
          {n(a.outbound30)} sent
          {a.lastMessageAt ? ` · latest ${formatDateTime(a.lastMessageAt)}` : ''}
        </p>
      ) : (
        <p className="faint">You have no message access to these mailboxes, so their activity is not shown.</p>
      )}
      <ul className="mailbox-list" aria-label={`Mailboxes on ${domain.domain}`}>
        {domain.mailboxes.map((m) => (
          <MailboxRow
            key={m.id}
            mailbox={m}
            workspaceId={workspaceId}
            canManage={canManage}
            canReconnect={available.includes(m.provider)}
            onAction={onAction}
            onChanged={onChanged}
          />
        ))}
      </ul>
    </section>
  );
}

function SyncLine({ mailbox }: { mailbox: MailboxSummary }) {
  const s = mailbox.sync;
  if (mailbox.status !== 'connected') return null;
  if (s.syncing) {
    return (
      <p className="mailbox__sync" aria-busy="true">
        Syncing now…{s.lastSuccessAt ? ` Last finished ${ago(s.lastSuccessAt)}.` : ''}
      </p>
    );
  }
  if (!s.lastSuccessAt) return <p className="mailbox__sync">Waiting for the first sync.</p>;
  return (
    <p className="mailbox__sync">
      Last synced{' '}
      <time dateTime={s.lastSuccessAt} title={formatDateTime(s.lastSuccessAt)}>
        {ago(s.lastSuccessAt)}
      </time>
      {s.coverage === 'partial' ? ' · some folders or older mail not checked yet' : ''}
    </p>
  );
}

function MailboxRow({
  mailbox: m,
  workspaceId,
  canManage,
  canReconnect,
  onAction,
  onChanged,
}: {
  mailbox: MailboxSummary;
  workspaceId: string;
  canManage: boolean;
  canReconnect: boolean;
  onAction: (p: NonNullable<Pending>) => void;
  onChanged: () => void;
}) {
  const sync = useMutation({
    mutationFn: () => syncMailbox(workspaceId, m.id),
    onSuccess: onChanged,
  });
  return (
    <li className="mailbox" data-status={m.status}>
      <div className="mailbox__who">
        <p className="mailbox__email">{m.email}</p>
        <p className="badges">
          <Badge tone={STATUS_TONE[m.status]}>{STATUS_LABEL[m.status]}</Badge>
          <Badge tone="info">{providerLabel(m.provider)}</Badge>
          {m.simulated ? <Badge tone="muted">Simulated</Badge> : null}
          {m.status === 'connected' ? (
            m.canSend ? (
              <Badge tone="ok">Can send</Badge>
            ) : (
              <Badge tone="muted">Reading only</Badge>
            )
          ) : null}
        </p>
        {m.aliases.length > 0 ? (
          <p className="faint">
            Aliases, part of this mailbox: <span className="cell-mono">{m.aliases.join(', ')}</span>
          </p>
        ) : null}
        <p className="faint">
          Connected by {m.connectedByYou ? 'you' : (m.connectedBy ?? 'a former member')} on{' '}
          {formatDateTime(m.connectedAt)}
        </p>
      </div>
      <div className="mailbox__state">
        <SyncLine mailbox={m} />
        {m.statusText ? (
          <p className={m.status === 'reconnect_required' ? 'mailbox__problem' : 'faint'}>{m.statusText}</p>
        ) : null}
        {m.sync.problem ? (
          <p className="mailbox__problem">
            {m.sync.problem.text}
            {m.sync.problem.at ? ` (${ago(m.sync.problem.at)})` : ''}
          </p>
        ) : null}
        {m.activity ? (
          <p className="faint">
            {plural(m.activity.conversations, 'conversation')} · 30 days: {n(m.activity.inbound30)} in,{' '}
            {n(m.activity.outbound30)} out
          </p>
        ) : (
          <p className="faint">No message access for you.</p>
        )}
        {sync.isError ? <p className="mailbox__problem">{errorText(sync.error)}</p> : null}
      </div>
      <div className="mailbox__actions">
        {m.status === 'connected' && (canManage || m.canRead) ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            aria-busy={sync.isPending}
            onClick={() => {
              if (!sync.isPending) sync.mutate();
            }}
          >
            {sync.isPending ? 'Starting…' : 'Sync now'}
          </button>
        ) : null}
        {m.canRead ? (
          <Link className="btn btn--secondary btn--small" to={`/w/${workspaceId}/inbox?mailbox=${m.id}`}>
            Open inbox
          </Link>
        ) : null}
        {canManage && m.status !== 'connected' && canReconnect ? (
          <button
            type="button"
            className="btn btn--primary btn--small"
            onClick={() => {
              onAction({ kind: 'connect', provider: m.provider, reconnect: m });
            }}
          >
            Reconnect
          </button>
        ) : null}
        {canManage && m.status === 'connected' && !m.canSend && canReconnect ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              onAction({ kind: 'connect', provider: m.provider, reconnect: m, sending: true });
            }}
          >
            Allow sending
          </button>
        ) : null}
        {canManage && m.status === 'connected' ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              onAction({ kind: 'disconnect', mailbox: m });
            }}
          >
            Disconnect
          </button>
        ) : null}
        {canManage ? (
          <button
            type="button"
            className="btn btn--secondary btn--small"
            onClick={() => {
              onAction({ kind: 'remove', mailbox: m });
            }}
          >
            Remove
          </button>
        ) : null}
      </div>
      {m.access ? <AccessPanel mailbox={m} workspaceId={workspaceId} onChanged={onChanged} /> : null}
    </li>
  );
}

/** Who may read this mailbox's conversations. The person who connected it decides; owners can take access away. */
function AccessPanel({
  mailbox: m,
  workspaceId,
  onChanged,
}: {
  mailbox: MailboxSummary;
  workspaceId: string;
  onChanged: () => void;
}) {
  const selectId = useId();
  const [choice, setChoice] = useState('');
  const members = useQuery({
    queryKey: [...workspaceKey(workspaceId), 'members'],
    queryFn: () => getMembers(workspaceId),
    enabled: m.canManageAccess,
  });
  const change = useMutation({
    mutationFn: ({ userId, give }: { userId: string; give: boolean }) =>
      give ? grantMailboxAccess(workspaceId, m.id, userId) : revokeMailboxAccess(workspaceId, m.id, userId),
    onSuccess: () => {
      setChoice('');
      onChanged();
    },
  });
  const access = m.access ?? [];
  const eligible = (members.data?.members ?? []).filter(
    (p) => (p.role === 'owner' || p.role === 'operator') && !access.some((a) => a.userId === p.userId),
  );
  return (
    <details className="mailbox__access">
      <summary>Message access ({n(access.length)})</summary>
      <p className="faint">
        Only these people see this mailbox’s conversations in the inbox and on lead profiles.
        {m.connectedByYou ? ' You connected it, so you decide.' : ''}
      </p>
      <ul className="plain-list">
        {access.map((a) => (
          <li key={a.userId} className="mailbox__access-row">
            <span>
              {a.displayName} <span className="faint">({a.role})</span>
            </span>
            {m.canManageAccess ? (
              <button
                type="button"
                className="btn btn--secondary btn--small"
                aria-label={`Remove access for ${a.displayName}`}
                onClick={() => {
                  if (!change.isPending) change.mutate({ userId: a.userId, give: false });
                }}
              >
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {m.connectedByYou && eligible.length > 0 ? (
        <form
          className="form--inline"
          onSubmit={(event) => {
            event.preventDefault();
            if (choice && !change.isPending) change.mutate({ userId: choice, give: true });
          }}
        >
          <label htmlFor={selectId}>Give access to</label>
          <select
            id={selectId}
            className="select select--compact"
            value={choice}
            onChange={(e) => {
              setChoice(e.target.value);
            }}
          >
            <option value="">Choose a member</option>
            {eligible.map((p) => (
              <option key={p.userId} value={p.userId}>
                {p.displayName}
              </option>
            ))}
          </select>
          <button type="submit" className="btn btn--secondary btn--small" disabled={!choice}>
            Give access
          </button>
        </form>
      ) : null}
      {change.isError ? <p className="mailbox__problem">{errorText(change.error)}</p> : null}
    </details>
  );
}

/** Where the browser lands after a consent that could not be tied to a workspace. */
export function MailboxConnectionResultPage() {
  const [params] = useSearchParams();
  const result = params.get('connect');
  useDocumentTitle('Mailbox connection');
  const text = isConnectResult(result) ? CONNECT_RESULT_TEXT[result].text : CONNECT_RESULT_TEXT.invalid.text;
  return (
    <main id="main" className="container page">
      <section className="empty-state" aria-labelledby="connection-title">
        <h1 id="connection-title">Mailbox not connected</h1>
        <p role="alert">{text}</p>
        <Link className="btn btn--primary" to="/">
          Go to the start page
        </Link>
      </section>
    </main>
  );
}
