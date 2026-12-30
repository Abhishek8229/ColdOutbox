import {
  AuthError,
  ConfidentialClientApplication,
  InteractionRequiredAuthError,
  LogLevel,
  type INetworkModule,
  type NetworkRequestOptions,
  type NetworkResponse,
} from '@azure/msal-node';
import {
  MICROSOFT_CONSUMER_TENANT,
  addressKey,
  autoHeadersFrom,
  cleanDisplayName,
  cleanSubject,
  normalizeMessageId,
  parseMessageIds,
  safeBody,
  toMailAddress,
} from '@coldoutbox/core';
import {
  MailProviderError,
  MailSendError,
  type MailSender,
  type GraphDeltaPage,
  type GraphFolder,
  type GraphSession,
  type MailboxOAuth,
  type MessageFolder,
  type NormalizedMessage,
} from './types.ts';
import { buildMime } from './mime.ts';

/**
 * Microsoft 365 mailboxes through Microsoft Graph v1.0. Microsoft is a mail
 * provider only, never a way to sign in to ColdOutbox (PRD, PUB).
 *
 * Permissions (delegated): User.Read to confirm which mailbox was connected,
 * Mail.Read to read work conversations, and offline_access, which MSAL adds,
 * for a refresh token. No send permission until S06.
 * OAuth: authorization code flow with PKCE (S256) and state, redeemed by a
 * confidential web client with MSAL Node. MSAL's token cache, which holds the
 * refresh token, is serialized and sealed per mailbox.
 * Sync: delta query per folder (learn.microsoft.com/graph/delta-query-messages)
 * with immutable IDs (Prefer: IdType="ImmutableId"), so a message keeps its ID
 * when it moves between folders. HTTP 410 means the folder's position is no
 * longer valid and the folder starts a new round.
 */

export const GRAPH_SCOPES = ['User.Read', 'Mail.Read'] as const;
/** S06: send permission (delegated), asked for only when an owner chooses to allow sending. */
export const GRAPH_SEND = 'Mail.Send';
export const MICROSOFT_LOGIN_ORIGIN = 'https://login.microsoftonline.com';
export const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';

export interface MicrosoftClient {
  clientId: string;
  clientSecret: string;
  tenant: string;
}

export interface MicrosoftEndpoints {
  graphBase: string;
  /** Replaces MSAL's HTTP client. Used only to reach the local provider double. */
  networkClient?: INetworkModule;
  /** Turns MSAL's authorization URL into the one the browser opens (provider double only). */
  browserUrl?: (url: string) => string;
}

export const MICROSOFT_ENDPOINTS: MicrosoftEndpoints = { graphBase: GRAPH_BASE };

/**
 * The provider double serves Microsoft's identity endpoints under
 * <simulator>/microsoft/login. MSAL insists on its https authority, so the
 * network client maps that origin to the double; nothing else is reachable.
 */
export function simulatedMicrosoftEndpoints(base: string): MicrosoftEndpoints {
  const login = `${base}/microsoft/login`;
  const map = (url: string) => {
    if (!url.startsWith(`${MICROSOFT_LOGIN_ORIGIN}/`)) throw new MailProviderError('unexpected');
    return `${login}${url.slice(MICROSOFT_LOGIN_ORIGIN.length)}`;
  };
  const send = async <T>(method: 'GET' | 'POST', url: string, options?: NetworkRequestOptions) => {
    const res = await fetch(map(url), {
      method,
      headers: options?.headers ?? {},
      ...(options?.body === undefined ? {} : { body: options.body }),
      signal: AbortSignal.timeout(15_000),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const response: NetworkResponse<T> = { headers, body: (await res.json()) as T, status: res.status };
    return response;
  };
  return {
    graphBase: `${base}/microsoft/graph/v1.0`,
    networkClient: {
      sendGetRequestAsync: (url, options) => send('GET', url, options),
      sendPostRequestAsync: (url, options) => send('POST', url, options),
    },
    browserUrl: map,
  };
}

interface MicrosoftCredential {
  v: 1;
  homeAccountId: string;
  cache: string;
}

function parseCredential(raw: string): MicrosoftCredential {
  const value = JSON.parse(raw) as Partial<MicrosoftCredential>;
  if (value.v !== 1 || !value.homeAccountId || !value.cache) throw new MailProviderError('auth_revoked');
  return { v: 1, homeAccountId: value.homeAccountId, cache: value.cache };
}

function application(client: MicrosoftClient, endpoints: MicrosoftEndpoints): ConfidentialClientApplication {
  return new ConfidentialClientApplication({
    auth: {
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      authority: `${MICROSOFT_LOGIN_ORIGIN}/${client.tenant}`,
    },
    system: {
      // MSAL's own log lines can carry account details; none are wanted.
      loggerOptions: { piiLoggingEnabled: false, logLevel: LogLevel.Error, loggerCallback: () => undefined },
      ...(endpoints.networkClient ? { networkClient: endpoints.networkClient } : {}),
    },
  });
}

/** Map an MSAL error to a fixed provider error. Microsoft's text (AADSTS codes) is read here and dropped. */
export function classifyMsalError(error: unknown, context: 'token' | 'silent'): MailProviderError {
  if (error instanceof MailProviderError) return error;
  const text = error instanceof Error ? `${error.message} ${(error as { errorCode?: string }).errorCode ?? ''}` : '';
  if (/AADSTS65001|consent_required/i.test(text)) return new MailProviderError('permission_missing');
  if (/AADSTS53\d{3}|AADSTS50105/i.test(text)) return new MailProviderError('admin_policy');
  if (error instanceof InteractionRequiredAuthError) return new MailProviderError('auth_revoked');
  if (/invalid_grant/i.test(text))
    return new MailProviderError(context === 'token' ? 'invalid_grant_code' : 'auth_revoked');
  if (error instanceof AuthError && /network|endpoints_resolution|timeout/i.test(error.errorCode)) {
    return new MailProviderError('network');
  }
  if (/temporarily_unavailable|server_error/i.test(text)) return new MailProviderError('unavailable');
  return new MailProviderError('unexpected');
}

const normalizedScope = (scope: string) => scope.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase();

async function graphFetch(url: string, token: string, prefer: string): Promise<Response> {
  try {
    return await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', prefer },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new MailProviderError('network');
  }
}

function graphError(res: Response): MailProviderError {
  const raw = Number(res.headers.get('retry-after') ?? NaN);
  const retryAfterSeconds = Number.isFinite(raw) && raw > 0 ? raw : null;
  if (res.status === 429 || ((res.status === 503 || res.status === 504) && retryAfterSeconds))
    return new MailProviderError('rate_limited', { status: res.status, retryAfterSeconds });
  if (res.status === 401) return new MailProviderError('auth_revoked', { status: 401 });
  if (res.status === 403) return new MailProviderError('permission_missing', { status: 403 });
  if (res.status === 404) return new MailProviderError('not_found', { status: 404 });
  if (res.status === 410) return new MailProviderError('sync_reset', { status: 410 });
  if (res.status >= 500) return new MailProviderError('unavailable', { status: res.status });
  return new MailProviderError('unexpected', { status: res.status });
}

interface GraphMe {
  id?: string;
  mail?: string | null;
  userPrincipalName?: string | null;
  displayName?: string | null;
  proxyAddresses?: string[] | null;
}

export function createMicrosoftOAuth(client: MicrosoftClient, endpoints: MicrosoftEndpoints): MailboxOAuth {
  return {
    provider: 'microsoft',
    requiredScopes: GRAPH_SCOPES,
    async authorizationUrl(request) {
      try {
        const url = await application(client, endpoints).getAuthCodeUrl({
          scopes: request.sending ? [...GRAPH_SCOPES, GRAPH_SEND] : [...GRAPH_SCOPES],
          redirectUri: request.redirectUri,
          state: request.state,
          codeChallenge: request.codeChallenge,
          codeChallengeMethod: 'S256',
          prompt: 'select_account',
          responseMode: 'query',
          ...(request.loginHint ? { loginHint: request.loginHint } : {}),
        });
        return endpoints.browserUrl ? endpoints.browserUrl(url) : url;
      } catch (error) {
        throw classifyMsalError(error, 'token');
      }
    },
    async exchangeCode(request) {
      const app = application(client, endpoints);
      let result;
      try {
        result = await app.acquireTokenByCode({
          code: request.code,
          // Entra returns only the scopes asked for here, whatever was consented.
          scopes: request.sending ? [...GRAPH_SCOPES, GRAPH_SEND] : [...GRAPH_SCOPES],
          redirectUri: request.redirectUri,
          codeVerifier: request.codeVerifier,
        });
      } catch (error) {
        throw classifyMsalError(error, 'token');
      }
      if (!result.account || !result.accessToken) throw new MailProviderError('unexpected');
      const granted = result.scopes.map(normalizedScope);
      if (!GRAPH_SCOPES.every((s) => granted.includes(s.toLowerCase())))
        throw new MailProviderError('permission_missing');
      const res = await graphFetch(
        `${endpoints.graphBase}/me?$select=id,mail,userPrincipalName,displayName,proxyAddresses`,
        result.accessToken,
        'IdType="ImmutableId"',
      );
      if (!res.ok) throw graphError(res);
      const me = (await res.json()) as GraphMe;
      const email = addressKey(me.mail ?? me.userPrincipalName ?? '');
      if (!email) throw new MailProviderError('unexpected');
      const aliases = (me.proxyAddresses ?? [])
        .filter((p) => /^smtp:/i.test(p))
        .map((p) => addressKey(p.slice(5)))
        .filter((a): a is string => a !== null && a !== email);
      const credential: MicrosoftCredential = {
        v: 1,
        homeAccountId: result.account.homeAccountId,
        cache: app.getTokenCache().serialize(),
      };
      return {
        account: {
          providerAccountId: result.account.homeAccountId,
          email,
          displayName: cleanDisplayName(me.displayName ?? null),
          aliases: [...new Set(aliases)].slice(0, 50),
          grantedScopes: result.scopes,
          tenantId: result.account.tenantId || null,
        },
        credential: JSON.stringify(credential),
      };
    },
    // The Microsoft identity platform has no per-app revocation of a delegated grant.
    // Disconnecting deletes the stored token cache; the person removes the app at
    // myapps.microsoft.com (shown on screen).
    revoke() {
      return Promise.resolve('not_supported');
    },
  };
}

export const isConsumerTenant = (tenantId: string | null): boolean => tenantId === MICROSOFT_CONSUMER_TENANT;

const MESSAGE_FIELDS =
  'id,conversationId,internetMessageId,subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,isRead,isDraft,lastModifiedDateTime,parentFolderId';
const WELL_KNOWN = ['inbox', 'sentitems', 'junkemail', 'deleteditems', 'archive'] as const;
const EXCLUDED = ['drafts', 'outbox'] as const;
const MAX_FOLDERS = 100;

interface GraphMessage {
  id?: string;
  conversationId?: string;
  internetMessageId?: string | null;
  subject?: string | null;
  from?: { emailAddress?: { name?: string; address?: string } } | null;
  toRecipients?: { emailAddress?: { name?: string; address?: string } }[];
  ccRecipients?: { emailAddress?: { name?: string; address?: string } }[];
  receivedDateTime?: string;
  sentDateTime?: string | null;
  isRead?: boolean | string;
  isDraft?: boolean;
  lastModifiedDateTime?: string;
  parentFolderId?: string;
  '@removed'?: { reason?: string };
}

const FOLDER_KIND: Record<string, MessageFolder> = {
  inbox: 'inbox',
  sentitems: 'sent',
  junkemail: 'spam',
  deleteditems: 'trash',
  archive: 'archive',
};

export function normalizeGraphMessage(m: GraphMessage, folder: GraphFolder): NormalizedMessage | null {
  if (!m.id || !m.conversationId || !m.receivedDateTime) return null;
  const received = Date.parse(m.receivedDateTime);
  if (!Number.isFinite(received)) return null;
  const sent = m.sentDateTime ? Date.parse(m.sentDateTime) : NaN;
  const recipients = (list: GraphMessage['toRecipients']) =>
    (list ?? [])
      .slice(0, 50)
      .map((r) => toMailAddress(r.emailAddress))
      .filter((a) => a !== null);
  return {
    providerMessageId: m.id,
    providerThreadId: m.conversationId,
    version: Date.parse(m.lastModifiedDateTime ?? '') || received,
    internetMessageId: normalizeMessageId(m.internetMessageId ?? null),
    inReplyTo: null,
    references: [],
    from: toMailAddress(m.from?.emailAddress),
    to: recipients(m.toRecipients),
    cc: recipients(m.ccRecipients),
    subject: cleanSubject(m.subject ?? ''),
    sentAt: Number.isFinite(sent) ? new Date(sent) : null,
    receivedAt: new Date(received),
    unread: m.isRead === false || m.isRead === 'false',
    folder: folder.wellKnown ? (FOLDER_KIND[folder.wellKnown] ?? 'other') : 'other',
    providerFolderId: folder.id,
    draft: m.isDraft === true,
  };
}

export function openGraphSession(client: MicrosoftClient, endpoints: MicrosoftEndpoints, raw: string): GraphSession {
  const credential = parseCredential(raw);
  const app = application(client, endpoints);
  app.getTokenCache().deserialize(credential.cache);
  let changed = false;

  const token = async (forceRefresh: boolean): Promise<string> => {
    const accounts = await app.getTokenCache().getAllAccounts();
    const account = accounts.find((a) => a.homeAccountId === credential.homeAccountId);
    if (!account) throw new MailProviderError('auth_revoked');
    try {
      const result = await app.acquireTokenSilent({ account, scopes: [...GRAPH_SCOPES], forceRefresh });
      if (!result.accessToken) throw new MailProviderError('auth_revoked');
      const serialized = app.getTokenCache().serialize();
      if (serialized !== credential.cache) {
        credential.cache = serialized;
        changed = true;
      }
      return result.accessToken;
    } catch (error) {
      throw classifyMsalError(error, 'silent');
    }
  };

  const base = endpoints.graphBase;
  const get = async <T>(pathOrLink: string, prefer: string): Promise<T> => {
    // Links come from Graph's own responses; a bearer token never goes anywhere but Graph.
    const url = pathOrLink.startsWith('/') ? `${base}${pathOrLink}` : pathOrLink;
    if (!url.startsWith(`${base}/`)) throw new MailProviderError('unexpected');
    let res = await graphFetch(url, await token(false), prefer);
    if (res.status === 401) res = await graphFetch(url, await token(true), prefer);
    if (!res.ok) throw graphError(res);
    return (await res.json()) as T;
  };

  return {
    updatedCredential() {
      if (!changed) return null;
      changed = false;
      return JSON.stringify(credential);
    },
    async folders() {
      const known = new Map<string, string>();
      for (const name of [...WELL_KNOWN, ...EXCLUDED]) {
        try {
          const f = await get<{ id?: string }>(`/me/mailFolders/${name}?$select=id`, '');
          if (f.id) known.set(f.id, name);
        } catch (error) {
          if (!(error instanceof MailProviderError && error.kind === 'not_found')) throw error;
        }
      }
      const found: GraphFolder[] = [];
      const visit = async (path: string, depth: number) => {
        let next: string | null = `${path}?$top=100&$select=id,displayName,childFolderCount`;
        while (next && found.length < MAX_FOLDERS) {
          const page: {
            value?: { id?: string; displayName?: string; childFolderCount?: number }[];
            '@odata.nextLink'?: string;
          } = await get(next, '');
          for (const f of page.value ?? []) {
            if (!f.id || found.length >= MAX_FOLDERS) continue;
            const wellKnown = known.get(f.id) ?? null;
            if (wellKnown === 'drafts' || wellKnown === 'outbox') continue;
            found.push({ id: f.id, name: cleanSubject(f.displayName ?? '').slice(0, 200) || 'Folder', wellKnown });
            if ((f.childFolderCount ?? 0) > 0 && depth < 3) {
              await visit(`/me/mailFolders/${encodeURIComponent(f.id)}/childFolders`, depth + 1);
            }
          }
          next = page['@odata.nextLink'] ?? null;
        }
      };
      await visit('/me/mailFolders', 0);
      return found;
    },
    async delta(folder, link, since): Promise<GraphDeltaPage> {
      const start =
        link ??
        `/me/mailFolders/${encodeURIComponent(folder.id)}/messages/delta?$select=${MESSAGE_FIELDS}&$filter=${encodeURIComponent(
          `receivedDateTime ge ${since.toISOString()}`,
        )}`;
      const page = await get<{ value?: GraphMessage[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string }>(
        start,
        'odata.maxpagesize=50, IdType="ImmutableId"',
      );
      const messages: NormalizedMessage[] = [];
      const removed: string[] = [];
      for (const item of page.value ?? []) {
        if (item['@removed']) {
          if (item.id) removed.push(item.id);
          continue;
        }
        const normalized = normalizeGraphMessage(item, folder);
        if (normalized) messages.push(normalized);
      }
      const nextLink = page['@odata.nextLink'] ?? null;
      const deltaLink = page['@odata.deltaLink'] ?? null;
      for (const l of [nextLink, deltaLink])
        if (l && !l.startsWith(`${base}/`)) throw new MailProviderError('unexpected');
      if (!nextLink && !deltaLink) throw new MailProviderError('unexpected');
      return { messages, removed, nextLink, deltaLink };
    },
    async message(id, folders) {
      let item: GraphMessage;
      try {
        item = await get<GraphMessage>(
          `/me/messages/${encodeURIComponent(id)}?$select=${MESSAGE_FIELDS}`,
          'IdType="ImmutableId"',
        );
      } catch (error) {
        if (error instanceof MailProviderError && error.kind === 'not_found') return null;
        throw error;
      }
      const folder = folders.find((f) => f.id === item.parentFolderId) ?? {
        id: item.parentFolderId ?? '',
        name: 'Folder',
        wellKnown: null,
      };
      const normalized = normalizeGraphMessage(item, folder);
      // An incomplete answer is a failed read, never a message that is gone.
      if (!normalized) throw new MailProviderError('unexpected');
      return normalized;
    },
    async details(id, options) {
      try {
        const m = await get<{
          internetMessageHeaders?: { name?: string; value?: string }[];
          body?: { contentType?: string; content?: string };
          toRecipients?: GraphMessage['toRecipients'];
          ccRecipients?: GraphMessage['ccRecipients'];
          internetMessageId?: string | null;
        }>(
          `/me/messages/${encodeURIComponent(id)}?$select=${options.body ? 'internetMessageHeaders,body,toRecipients,ccRecipients,internetMessageId' : 'internetMessageHeaders'}`,
          'outlook.body-content-type="text", IdType="ImmutableId"',
        );
        const headers = m.internetMessageHeaders ?? [];
        const value = (name: string) =>
          headers.find((h) => (h.name ?? '').toLowerCase() === name.toLowerCase())?.value ?? null;
        const content = m.body?.content ?? '';
        const html = (m.body?.contentType ?? '').toLowerCase() === 'html';
        return {
          inReplyTo: parseMessageIds(value('In-Reply-To'), 1)[0] ?? null,
          references: parseMessageIds(value('References')),
          autoHeaders: autoHeadersFrom(value),
          body: options.body ? safeBody(html ? { html: content } : { text: content }) : null,
          ...(options.body
            ? {
                headers: {
                  to: (m.toRecipients ?? [])
                    .slice(0, 50)
                    .map((r) => toMailAddress(r.emailAddress)?.address)
                    .filter((a): a is string => !!a),
                  cc: (m.ccRecipients ?? [])
                    .slice(0, 50)
                    .map((r) => toMailAddress(r.emailAddress)?.address)
                    .filter((a): a is string => !!a),
                  internetMessageId: normalizeMessageId(m.internetMessageId ?? null),
                },
              }
            : {}),
        };
      } catch (error) {
        if (error instanceof MailProviderError && error.kind === 'not_found') return null;
        throw error;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// S06: sending through Graph sendMail (MIME), with Mail.Send only
// ---------------------------------------------------------------------------

const PREFER_IMMUTABLE = 'IdType="ImmutableId"';

/**
 * One mailbox's sending session, with the delegated Mail.Send permission
 * only (no write access to the mailbox). Each message is one POST
 * /me/sendMail with a plain-text MIME body, so it carries its own standard
 * Message-ID and, for a follow-up or reply, In-Reply-To and References to keep
 * the conversation. Exactly one recipient, set explicitly, so a follow-up can
 * never go back to the sender. Graph answers 202 without an ID; the message is
 * found again in Sent Items by its Message-ID. The call itself is never
 * retried; a token problem is found in prepare(), before submission.
 */
export function openGraphSender(client: MicrosoftClient, endpoints: MicrosoftEndpoints, raw: string): MailSender {
  const credential = parseCredential(raw);
  const app = application(client, endpoints);
  app.getTokenCache().deserialize(credential.cache);
  let changed = false;
  let accessToken: string | null = null;
  const base = endpoints.graphBase;

  const acquire = async (): Promise<string> => {
    const accounts = await app.getTokenCache().getAllAccounts();
    const account = accounts.find((a) => a.homeAccountId === credential.homeAccountId);
    if (!account) throw new MailProviderError('auth_revoked');
    try {
      const result = await app.acquireTokenSilent({ account, scopes: [GRAPH_SEND, 'Mail.Read'] });
      if (!result.accessToken) throw new MailProviderError('auth_revoked');
      const serialized = app.getTokenCache().serialize();
      if (serialized !== credential.cache) {
        credential.cache = serialized;
        changed = true;
      }
      return result.accessToken;
    } catch (error) {
      throw classifyMsalError(error, 'silent');
    }
  };

  return {
    updatedCredential() {
      if (!changed) return null;
      changed = false;
      return JSON.stringify(credential);
    },
    async prepare() {
      try {
        accessToken = await acquire();
      } catch (error) {
        const e = error instanceof MailProviderError ? error : new MailProviderError('unexpected');
        throw new MailSendError(e.kind, 'before_submit', { status: e.status });
      }
    },
    async send(m) {
      if (!accessToken) throw new MailSendError('auth_revoked', 'before_submit');
      const mime = Buffer.from(buildMime(m), 'utf8').toString('base64');
      let res: Response;
      try {
        res = await fetch(`${base}/me/sendMail`, {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'text/plain' },
          body: mime,
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        // The request may have reached Microsoft: uncertain, never retried.
        throw new MailSendError('network', 'submit');
      }
      if (res.status !== 202 && !res.ok) {
        const e = graphError(res);
        const kind =
          res.status === 400
            ? 'invalid_recipient'
            : res.status === 401 || res.status === 403
              ? 'permission_missing'
              : res.status === 429
                ? 'rate_limited'
                : res.status < 500
                  ? 'refused'
                  : // A 5xx may have gone out, even with a Retry-After.
                    'unavailable';
        throw new MailSendError(kind, 'submit', { status: res.status, retryAfterSeconds: e.retryAfterSeconds });
      }
      return { providerMessageId: null, providerThreadId: null, internetMessageId: m.messageId };
    },
    async check(ref) {
      if (!ref.internetMessageId) return null;
      const token = accessToken ?? (await acquire());
      const filter = encodeURIComponent(`internetMessageId eq '${ref.internetMessageId.replace(/'/g, "''")}'`);
      const res = await graphFetch(
        `${base}/me/mailFolders/sentitems/messages?$filter=${filter}&$select=id,conversationId,internetMessageId,toRecipients&$top=1`,
        token,
        PREFER_IMMUTABLE,
      );
      if (!res.ok) throw graphError(res);
      const page = (await res.json()) as {
        value?: {
          id?: string;
          conversationId?: string;
          internetMessageId?: string | null;
          toRecipients?: { emailAddress?: { address?: string } }[];
        }[];
      };
      const found = page.value?.[0];
      if (!found?.id) return null;
      return {
        inSent: true,
        providerMessageId: found.id,
        providerThreadId: found.conversationId ?? null,
        internetMessageId: normalizeMessageId(found.internetMessageId ?? null),
        to: (found.toRecipients ?? []).map((r) => (r.emailAddress?.address ?? '').toLowerCase()).filter(Boolean),
      };
    },
  };
}
