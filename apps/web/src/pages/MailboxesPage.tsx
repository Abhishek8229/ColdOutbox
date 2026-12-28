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
import { MailboxAttribution } from '../components/mailbox-attribution.tsx';
import { ErrorNotice, SkeletonRows, errorText, formatDateTime, useDocumentTitle } from '../components/common.tsx';
import {
  AlertIcon,
  CircleCheckIcon,
  GlobeIcon,
  InboxIcon,
  LockIcon,
  MailIcon,
  PlusIcon,
  RefreshIcon,
  SendIcon,
} from '../components/icons.ts';
import { Badge, n, plural, type Tone } from '../components/leads.tsx';
import { EmptyArt, StatTiles } from '../components/protection.tsx';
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
  const canSeeHealth = workspace.permissions.includes('deliverability.view');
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
  const canConnect = canManage && providersOn.length > 0;
  const hasMailboxes = Boolean(data && data.total > 0);
  const startConnect = (provider: MailProviderValue) => {
    action.reset();
    setPending({ kind: 'connect', provider });
  };
  const sending = data?.domains.reduce(
    (sum, d) => sum + d.mailboxes.filter((m) => m.status === 'connected' && m.canSend).length,
    0,
  );

  return (
    <div className="stack mbx-page">
      <header className="tool-head">
        <div>
          <h1 className="tool-head__title">Mailboxes</h1>
          <p className="tool-head__lead">
            Work mailboxes you write from, each connected separately from your sign-in. Nothing is tracked.
          </p>
        </div>
        {canConnect && data && hasMailboxes ? (
          <div className="actions">
            <p className="readout">
              {n(data.total)} of {n(data.settings.maxPerWorkspace)} used
            </p>
            <ConnectButtons available={providersOn.map((p) => p.provider)} onConnect={startConnect} />
          </div>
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

          {data && hasMailboxes ? (
            <>
              <StatTiles
                label="Mailbox summary"
                tiles={[
                  {
                    key: 'total',
                    value: n(data.total),
                    label: data.total === 1 ? 'mailbox' : 'mailboxes',
                    tone: 'accent',
                    icon: <MailIcon size={16} />,
                  },
                  {
                    key: 'connected',
                    value: n(data.connected),
                    label: 'connected',
                    tone: 'ok',
                    icon: <CircleCheckIcon size={16} />,
                  },
                  {
                    key: 'sending',
                    value: n(sending ?? 0),
                    label: 'allowed to send',
                    tone: 'info',
                    icon: <SendIcon size={16} />,
                  },
                  {
                    key: 'attention',
                    value: n(data.needsAttention),
                    label: 'need attention',
                    tone: data.needsAttention > 0 ? 'warn' : 'muted',
                    icon: <AlertIcon size={16} />,
                  },
                  {
                    key: 'domains',
                    value: n(data.domains.length),
                    label: data.domains.length === 1 ? 'domain' : 'domains',
                    tone: 'violet',
                    icon: <GlobeIcon size={16} />,
                  },
                ]}
              />
              {data.domains.map((domain) => (
                <DomainCard
                  key={domain.domain}
                  domain={domain}
                  workspaceId={workspace.id}
                  canManage={canManage}
                  canSeeHealth={canSeeHealth}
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
            <section className="empty-state empty-state--art mbx-empty" aria-labelledby="no-mailboxes">
              <EmptyArt kind="mailbox" />
              <h2 id="no-mailboxes">No mailboxes connected yet.</h2>
              <p>
                {canManage
                  ? 'Connect the work mailboxes you write from. ColdOutbox then shows conversations with your leads in one inbox.'
                  : 'An owner of this workspace connects mailboxes.'}
              </p>
              {canConnect && data ? (
                <>
                  <ol className="setup-steps" aria-label="How connecting works">
                    <li>
                      <span className="setup-steps__icon" aria-hidden="true">
                        <LockIcon size={16} />
                      </span>
                      <span>
                        <strong>Choose the account on the provider’s screen.</strong> Google Workspace or Microsoft 365
                        only. Personal Gmail and Outlook.com accounts cannot be connected.
                      </span>
                    </li>
                    <li>
                      <span className="setup-steps__icon" aria-hidden="true">
                        <InboxIcon size={16} />
                      </span>
                      <span>
                        <strong>Reading comes first.</strong> ColdOutbox looks at the last{' '}
                        {n(data.settings.lookbackDays)} days and keeps only conversations with your leads.
                      </span>
                    </li>
                    <li>
                      <span className="setup-steps__icon" aria-hidden="true">
                        <SendIcon size={16} />
                      </span>
                      <span>
                        <strong>Allow sending when you are ready.</strong> A separate permission, added per mailbox.
                      </span>
                    </li>
                  </ol>
                  <div className="actions mbx-empty__actions">
                    <ConnectButtons available={providersOn.map((p) => p.provider)} onConnect={startConnect} />
                  </div>
                  <p className="faint">Up to {n(data.settings.maxPerWorkspace)} mailboxes in this workspace.</p>
                </>
              ) : null}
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

function ConnectButtons({
  available,
  onConnect,
}: {
  available: MailProviderValue[];
  onConnect: (provider: MailProviderValue) => void;
}) {
  return (
    <>
      {(['google', 'microsoft'] as const).map((provider) => (
        <button
          key={provider}
          type="button"
          className={provider === 'google' ? 'btn btn--primary' : 'btn btn--secondary'}
          disabled={!available.includes(provider)}
          onClick={() => {
            onConnect(provider);
          }}
        >
          <PlusIcon size={16} aria-hidden="true" />
          Connect {providerLabel(provider)}
        </button>
      ))}
    </>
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
      <p className="status-line">
        <Badge tone="info">Simulated</Badge>
        <span>
          <strong>Simulated providers.</strong> This server uses a local provider double for development and tests. No
          real Google or Microsoft account is involved.
        </span>
      </p>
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
            workspace, and replies to emails you send from Compose. Personal and other mail is left in the mailbox and
            never stored.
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
  canSeeHealth,
  available,
  onAction,
  onChanged,
}: {
  domain: DomainGroup;
  workspaceId: string;
  canManage: boolean;
  canSeeHealth: boolean;
  available: MailProviderValue[];
  onAction: (p: NonNullable<Pending>) => void;
  onChanged: () => void;
}) {
  const id = useId();
  const a = domain.activity;
  const readable = domain.mailboxes.some((m) => m.canRead);
  return (
    <section className="card mail-domain mbx-domain" aria-labelledby={id}>
      <div className="mbx-domain__head">
        <span className="mbx-domain__mark" aria-hidden="true">
          <GlobeIcon size={18} />
        </span>
        <div className="mbx-domain__title">
          <h2 id={id} className="card__title">
            {domain.domain}
          </h2>
          <p className="meta-line">
            <span>{plural(domain.mailboxes.length, 'mailbox', 'mailboxes')}</span>
            <span>{n(domain.connected)} connected</span>
            {readable ? (
              <>
                <span>{plural(a.conversations, 'conversation')} kept</span>
                <span>
                  Last 30 days: {n(a.inbound30)} received, {n(a.outbound30)} sent
                </span>
                {a.lastMessageAt ? <span>Latest {formatDateTime(a.lastMessageAt)}</span> : null}
              </>
            ) : (
              <span>You have no message access to these mailboxes, so their activity is not shown.</span>
            )}
          </p>
        </div>
        {canSeeHealth ? (
          <Link className="btn btn--ghost btn--small" to={`/w/${workspaceId}/deliverability`}>
            Domain health
          </Link>
        ) : null}
      </div>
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

/** Lets a long address wrap before the @ rather than at a hyphen. */
function breakAtSign(email: string) {
  const at = email.lastIndexOf('@');
  if (at <= 0) return email;
  return (
    <>
      {email.slice(0, at)}
      <wbr />
      {email.slice(at)}
    </>
  );
}

function SyncLine({ mailbox }: { mailbox: MailboxSummary }) {
  const s = mailbox.sync;
  if (mailbox.status !== 'connected') return null;
  if (s.syncing) {
    return (
      <p className="mailbox__sync" aria-busy="true" data-syncing="true">
        <RefreshIcon size={14} aria-hidden="true" className="mailbox__sync-icon" />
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
      {s.coverage === 'partial' ? '. Some folders or older mail not checked yet.' : ''}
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
    <li className="mailbox" data-status={m.status} data-send={m.status === 'connected' && m.canSend}>
      <div className="mailbox__who">
        <span className="mailbox__mark" data-provider={m.provider} aria-hidden="true">
          <MailIcon size={16} />
        </span>
        <div className="mailbox__id">
          <p className="mailbox__email">{breakAtSign(m.email)}</p>
          <p className="meta-line">
            <span>{providerLabel(m.provider)}</span>
            {m.simulated ? <span>Simulated</span> : null}
          </p>
          <p className="faint mailbox__by">
            Connected by {m.connectedByYou ? 'you' : (m.connectedBy ?? 'a former member')} on{' '}
            {formatDateTime(m.connectedAt)}
          </p>
          {m.aliases.length > 0 ? (
            <p className="faint">
              Aliases, part of this mailbox: <span className="cell-mono">{m.aliases.join(', ')}</span>
            </p>
          ) : null}
        </div>
      </div>
      <div className="mailbox__state">
        <p className="badges">
          <Badge tone={STATUS_TONE[m.status]}>{STATUS_LABEL[m.status]}</Badge>
          {m.status === 'connected' ? (
            m.canSend ? (
              <Badge tone="info">Sending allowed</Badge>
            ) : (
              <Badge tone="muted">Reading only</Badge>
            )
          ) : null}
        </p>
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
        {sync.isError ? <p className="mailbox__problem">{errorText(sync.error)}</p> : null}
      </div>
      <div className="mailbox__numbers">
        {m.activity ? (
          <>
            <p>
              <strong>{n(m.activity.conversations)}</strong>{' '}
              {m.activity.conversations === 1 ? 'conversation' : 'conversations'}
            </p>
            <p className="faint">
              30 days: {n(m.activity.inbound30)} in, {n(m.activity.outbound30)} out
            </p>
          </>
        ) : (
          <p className="faint">No message access for you.</p>
        )}
      </div>
      <div className="mailbox__actions">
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
        {canManage && m.status === 'connected' ? (
          <button
            type="button"
            className="btn btn--ghost btn--small"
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
            className="btn btn--ghost btn--small mailbox__remove"
            onClick={() => {
              onAction({ kind: 'remove', mailbox: m });
            }}
          >
            Remove
          </button>
        ) : null}
      </div>
      <MailboxAttribution workspaceId={workspaceId} mailboxId={m.id} email={m.email} />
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
    <details className="mailbox__access disclosure">
      <summary>Message access ({n(access.length)})</summary>
      <div className="disclosure__body">
        <p className="faint">
          Only these people see this mailbox’s conversations in the inbox and on lead profiles.
          {m.connectedByYou
            ? ' You connected it, so you decide.'
            : m.canGrantAccess
              ? ' The person who connected it has left, so an owner decides.'
              : ''}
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
        {m.canGrantAccess && eligible.length > 0 ? (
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
      </div>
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
      <section className="empty-state empty-state--art" aria-labelledby="connection-title">
        <EmptyArt kind="mailbox" />
        <h1 id="connection-title">Mailbox not connected</h1>
        <p role="alert">{text}</p>
        <Link className="btn btn--primary" to="/">
          Go to the start page
        </Link>
      </section>
    </main>
  );
}
