import { gmail, type gmail_v1 } from '@googleapis/gmail';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import {
  AUTO_HEADER_NAMES,
  addressKey,
  autoHeadersFrom,
  cleanDisplayName,
  cleanSubject,
  normalizeMessageId,
  parseAddressList,
  parseMessageIds,
  safeBody,
} from '@coldoutbox/core';
import { buildMime } from './mime.ts';
import {
  MailProviderError,
  MailSendError,
  type MailSender,
  type ConnectedAccount,
  type GmailHistoryPage,
  type GmailSession,
  type MailboxOAuth,
  type MessageBody,
  type MessageFolder,
  type NormalizedMessage,
} from './types.ts';

/**
 * Google Workspace mailboxes through the Gmail API.
 *
 * Permission: `gmail.readonly` only (restricted scope, read access). S03 reads
 * work conversations; sending arrives with S06 and asks for `gmail.send` then,
 * in context (minimum permissions, Google API Services User Data Policy).
 * OAuth: authorization code flow for web server apps with offline access,
 * state and PKCE (S256), through google-auth-library's OAuth2Client.
 * Sync: messages.list for the baseline, history.list from the stored history
 * ID afterwards; a 404 from history.list means the position expired and a new
 * baseline is needed (developers.google.com/workspace/gmail/api/guides/sync).
 */

export const GMAIL_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
/** S06: send permission, asked for only when an owner chooses to allow sending from a mailbox. */
export const GMAIL_SEND = 'https://www.googleapis.com/auth/gmail.send';

export interface GoogleEndpoints {
  authUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  /** Gmail API root, with a trailing slash. */
  gmailRoot: string;
}

export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  gmailRoot: 'https://gmail.googleapis.com/',
};

export function simulatedGoogleEndpoints(base: string): GoogleEndpoints {
  return {
    authUrl: `${base}/google/o/oauth2/v2/auth`,
    tokenUrl: `${base}/google/token`,
    revokeUrl: `${base}/google/revoke`,
    // The client library resolves its paths from the root of this URL, so the double serves Gmail at its root.
    gmailRoot: `${base}/`,
  };
}

interface GoogleCredential {
  v: 1;
  refreshToken: string;
  accessToken: string | null;
  expiryDate: number | null;
  scope: string;
}

const REQUEST = { retry: false, timeout: 30_000 } as const;
const METADATA_HEADERS = [
  'From',
  'To',
  'Cc',
  'Subject',
  'Date',
  'Message-ID',
  'In-Reply-To',
  'References',
  // S04: automated mail (delivery reports, automatic replies).
  ...AUTO_HEADER_NAMES,
];
/** A body larger than this (bytes as Gmail reports them) is not downloaded. */
const MAX_BODY_BYTES = 2_000_000;

function parseCredential(raw: string): GoogleCredential {
  const value = JSON.parse(raw) as Partial<GoogleCredential>;
  if (value.v !== 1 || typeof value.refreshToken !== 'string' || value.refreshToken === '') {
    throw new MailProviderError('auth_revoked');
  }
  return {
    v: 1,
    refreshToken: value.refreshToken,
    accessToken: value.accessToken ?? null,
    expiryDate: value.expiryDate ?? null,
    scope: value.scope ?? '',
  };
}

interface GaxiosLike {
  status?: number;
  code?: string | number;
  name?: string;
  response?: { status?: number; data?: unknown; headers?: { get?: (name: string) => string | null } };
}

function retryAfter(error: GaxiosLike): number | null {
  const raw = error.response?.headers?.get?.('retry-after');
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Map a Google library error to a fixed provider error. Google's own text never leaves here. */
export function classifyGoogleError(error: unknown, context: 'api' | 'history' | 'token' = 'api'): MailProviderError {
  if (error instanceof MailProviderError) return error;
  const e = (error ?? {}) as GaxiosLike;
  const status = e.response?.status ?? (typeof e.status === 'number' ? e.status : undefined);
  const data = e.response?.data as
    { error?: string | { status?: string; errors?: { reason?: string }[] }; error_description?: string } | undefined;
  const oauthError = typeof data?.error === 'string' ? data.error : null;
  if (oauthError === 'invalid_grant')
    return new MailProviderError(context === 'token' ? 'invalid_grant_code' : 'auth_revoked', { status });
  if (oauthError === 'admin_policy_enforced') return new MailProviderError('admin_policy', { status });
  if (oauthError === 'invalid_client' || oauthError === 'unauthorized_client')
    return new MailProviderError('unexpected', { status });
  const reasons =
    typeof data?.error === 'object' ? (data.error.errors ?? []).map((r) => r.reason ?? '') : ([] as string[]);
  if (status === 429 || reasons.some((r) => /rateLimitExceeded|userRateLimitExceeded/i.test(r))) {
    return new MailProviderError('rate_limited', { status, retryAfterSeconds: retryAfter(e) });
  }
  if (status === 401) return new MailProviderError('auth_revoked', { status });
  if (status === 403) {
    if (reasons.some((r) => /domainPolicy/i.test(r))) return new MailProviderError('admin_policy', { status });
    return new MailProviderError('permission_missing', { status });
  }
  if (status === 404) return new MailProviderError(context === 'history' ? 'history_expired' : 'not_found', { status });
  if (status !== undefined && status >= 500) return new MailProviderError('unavailable', { status });
  if (status === undefined) {
    const code = String(e.code ?? '');
    if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|UND_ERR/i.test(code) || /Abort|Timeout/i.test(e.name ?? '')) {
      return new MailProviderError('network');
    }
  }
  return new MailProviderError('unexpected', status === undefined ? {} : { status });
}

function oauthClient(
  client: { clientId: string; clientSecret: string },
  endpoints: GoogleEndpoints,
  options: { retryOn401?: boolean } = {},
) {
  return new OAuth2Client({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    // An access token can stop working before its stated expiry; refresh once on 401 and retry.
    // Never for sending: a submission is made exactly once (S06).
    forceRefreshOnFailure: options.retryOn401 ?? true,
    endpoints: {
      oauth2AuthBaseUrl: endpoints.authUrl,
      oauth2TokenUrl: endpoints.tokenUrl,
      oauth2RevokeUrl: endpoints.revokeUrl,
    },
  });
}

function api(auth: OAuth2Client, endpoints: GoogleEndpoints): gmail_v1.Gmail {
  return gmail({ version: 'v1', auth, rootUrl: endpoints.gmailRoot });
}

const header = (headers: gmail_v1.Schema$MessagePartHeader[] | undefined, name: string): string | null => {
  const lower = name.toLowerCase();
  const found = (headers ?? []).find((h) => (h.name ?? '').toLowerCase() === lower);
  return found?.value ?? null;
};

function folderOf(labels: readonly string[]): MessageFolder {
  if (labels.includes('TRASH')) return 'trash';
  if (labels.includes('SPAM')) return 'spam';
  if (labels.includes('INBOX')) return 'inbox';
  if (labels.includes('SENT')) return 'sent';
  return 'archive';
}

function parseDate(value: string | null): Date | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time) : null;
}

/** Gmail's metadata message as ColdOutbox's normalized message. */
export function normalizeGmailMessage(message: gmail_v1.Schema$Message): NormalizedMessage | null {
  if (!message.id || !message.threadId) return null;
  const headers = message.payload?.headers ?? [];
  const labels = message.labelIds ?? [];
  const internal = Number(message.internalDate ?? NaN);
  const sentAt = parseDate(header(headers, 'Date'));
  const from = parseAddressList(header(headers, 'From'), 1)[0] ?? null;
  return {
    providerMessageId: message.id,
    providerThreadId: message.threadId,
    version: Number(message.historyId ?? 0) || 0,
    internetMessageId: normalizeMessageId(header(headers, 'Message-ID')),
    inReplyTo: parseMessageIds(header(headers, 'In-Reply-To'), 1)[0] ?? null,
    references: parseMessageIds(header(headers, 'References')),
    from,
    to: parseAddressList(header(headers, 'To')),
    cc: parseAddressList(header(headers, 'Cc')),
    subject: cleanSubject(header(headers, 'Subject')),
    sentAt,
    receivedAt: Number.isFinite(internal) ? new Date(internal) : (sentAt ?? new Date(0)),
    unread: labels.includes('UNREAD'),
    folder: folderOf(labels),
    providerFolderId: null,
    draft: labels.includes('DRAFT'),
    autoHeaders: autoHeadersFrom((name) => header(headers, name)),
  };
}

function decodePart(data: string | null | undefined): string | null {
  if (!data) return null;
  return Buffer.from(data, 'base64url').toString('utf8');
}

/** The first plain-text and HTML parts that are not attachments. */
export function gmailBody(payload: gmail_v1.Schema$MessagePart | undefined): MessageBody | null {
  const found: { text: string | null; html: string | null } = { text: null, html: null };
  let budget = 200;
  const walk = (part: gmail_v1.Schema$MessagePart | undefined, depth: number) => {
    if (!part || depth > 12 || budget-- <= 0) return;
    const type = (part.mimeType ?? '').toLowerCase();
    const attachment = (part.filename ?? '') !== '';
    if (!attachment && (part.body?.size ?? 0) <= MAX_BODY_BYTES) {
      if (type === 'text/plain' && found.text === null) found.text = decodePart(part.body?.data);
      else if (type === 'text/html' && found.html === null) found.html = decodePart(part.body?.data);
    }
    for (const child of part.parts ?? []) walk(child, depth + 1);
  };
  walk(payload, 0);
  if (found.text === null && found.html === null) return null;
  return safeBody(found);
}

export function createGoogleOAuth(
  client: { clientId: string; clientSecret: string },
  endpoints: GoogleEndpoints,
): MailboxOAuth {
  return {
    provider: 'google',
    requiredScopes: [GMAIL_READONLY],
    authorizationUrl(request) {
      const auth = oauthClient(client, endpoints);
      return Promise.resolve(
        auth.generateAuthUrl({
          access_type: 'offline',
          // A refresh token is returned only at first consent; asking again guarantees one on reconnection.
          prompt: 'consent',
          include_granted_scopes: true,
          scope: request.sending ? [GMAIL_READONLY, GMAIL_SEND] : [GMAIL_READONLY],
          state: request.state,
          redirect_uri: request.redirectUri,
          code_challenge_method: CodeChallengeMethod.S256,
          code_challenge: request.codeChallenge,
          ...(request.loginHint ? { login_hint: request.loginHint } : {}),
        }),
      );
    },
    async exchangeCode(request) {
      const auth = oauthClient(client, endpoints);
      let tokens;
      try {
        ({ tokens } = await auth.getToken({
          code: request.code,
          codeVerifier: request.codeVerifier,
          redirect_uri: request.redirectUri,
        }));
      } catch (error) {
        throw classifyGoogleError(error, 'token');
      }
      if (!tokens.refresh_token) throw new MailProviderError('unexpected');
      const scopes = (tokens.scope ?? '').split(/\s+/).filter(Boolean);
      // Granular consent lets a person untick the mail permission; nothing less than read access is accepted.
      if (!scopes.includes(GMAIL_READONLY)) throw new MailProviderError('permission_missing');
      auth.setCredentials(tokens);
      const gm = api(auth, endpoints);
      let account: ConnectedAccount;
      try {
        const profile = await gm.users.getProfile({ userId: 'me' }, REQUEST);
        const email = addressKey(profile.data.emailAddress ?? '');
        if (!email) throw new MailProviderError('unexpected');
        const aliases = await sendAsAliases(gm, email);
        account = {
          providerAccountId: email,
          email,
          displayName: aliases.name,
          aliases: aliases.aliases,
          grantedScopes: scopes,
          tenantId: null,
        };
      } catch (error) {
        // Without the mail permission the profile call is refused; report what was granted instead.
        const classified = classifyGoogleError(error);
        if (classified.kind === 'permission_missing' || classified.kind === 'auth_revoked') {
          throw new MailProviderError('permission_missing');
        }
        throw classified;
      }
      const credential: GoogleCredential = {
        v: 1,
        refreshToken: tokens.refresh_token,
        accessToken: tokens.access_token ?? null,
        expiryDate: tokens.expiry_date ?? null,
        scope: tokens.scope ?? '',
      };
      return { account, credential: JSON.stringify(credential) };
    },
    async revoke(raw) {
      try {
        const credential = parseCredential(raw);
        await oauthClient(client, endpoints).revokeToken(credential.refreshToken);
        return 'revoked';
      } catch {
        return 'failed';
      }
    },
  };
}

async function sendAsAliases(gm: gmail_v1.Gmail, primary: string) {
  const res = await gm.users.settings.sendAs.list({ userId: 'me' }, REQUEST);
  const entries = res.data.sendAs ?? [];
  const aliases = entries
    .map((e) => addressKey(e.sendAsEmail ?? ''))
    .filter((a): a is string => a !== null && a !== primary);
  const primaryEntry = entries.find((e) => addressKey(e.sendAsEmail ?? '') === primary);
  return { aliases: [...new Set(aliases)].slice(0, 50), name: cleanDisplayName(primaryEntry?.displayName ?? null) };
}

export function openGmailSession(
  client: { clientId: string; clientSecret: string },
  endpoints: GoogleEndpoints,
  raw: string,
): GmailSession {
  const credential = parseCredential(raw);
  const auth = oauthClient(client, endpoints);
  auth.setCredentials({
    refresh_token: credential.refreshToken,
    access_token: credential.accessToken,
    expiry_date: credential.expiryDate,
  });
  let changed = false;
  auth.on('tokens', (tokens) => {
    if (tokens.access_token) credential.accessToken = tokens.access_token;
    if (tokens.expiry_date) credential.expiryDate = tokens.expiry_date;
    if (tokens.refresh_token) credential.refreshToken = tokens.refresh_token;
    changed = true;
  });
  const gm = api(auth, endpoints);
  const call = async <T>(fn: () => Promise<T>, context: 'api' | 'history' = 'api'): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      throw classifyGoogleError(error, context);
    }
  };

  return {
    updatedCredential() {
      if (!changed) return null;
      changed = false;
      return JSON.stringify(credential);
    },
    async profile() {
      const res = await call(() => gm.users.getProfile({ userId: 'me' }, REQUEST));
      const email = addressKey(res.data.emailAddress ?? '');
      if (!email || !res.data.historyId) throw new MailProviderError('unexpected');
      return { email, historyId: res.data.historyId };
    },
    async listMessages({ after, pageToken }) {
      const res = await call(() =>
        gm.users.messages.list(
          {
            userId: 'me',
            q: `after:${String(Math.floor(after.getTime() / 1000))}`,
            includeSpamTrash: true,
            maxResults: 100,
            ...(pageToken ? { pageToken } : {}),
          },
          REQUEST,
        ),
      );
      return {
        ids: (res.data.messages ?? [])
          .filter((m) => m.id && m.threadId)
          .map((m) => ({ id: m.id ?? '', threadId: m.threadId ?? '' })),
        nextPageToken: res.data.nextPageToken ?? null,
      };
    },
    async getMetadata(id) {
      try {
        const res = await call(() =>
          gm.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: METADATA_HEADERS }, REQUEST),
        );
        return normalizeGmailMessage(res.data);
      } catch (error) {
        if (error instanceof MailProviderError && error.kind === 'not_found') return null;
        throw error;
      }
    },
    async getBody(id) {
      try {
        const res = await call(() => gm.users.messages.get({ userId: 'me', id, format: 'full' }, REQUEST));
        return gmailBody(res.data.payload);
      } catch (error) {
        if (error instanceof MailProviderError && error.kind === 'not_found') return null;
        throw error;
      }
    },
    async history({ startHistoryId, pageToken }): Promise<GmailHistoryPage> {
      const res = await call(
        () =>
          gm.users.history.list(
            {
              userId: 'me',
              startHistoryId,
              maxResults: 200,
              historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
              ...(pageToken ? { pageToken } : {}),
            },
            REQUEST,
          ),
        'history',
      );
      const added = new Set<string>();
      const changed = new Set<string>();
      const deleted: { id: string; version: number }[] = [];
      for (const record of res.data.history ?? []) {
        const version = Number(record.id ?? 0) || 0;
        for (const a of record.messagesAdded ?? []) if (a.message?.id) added.add(a.message.id);
        for (const d of record.messagesDeleted ?? []) if (d.message?.id) deleted.push({ id: d.message.id, version });
        for (const l of [...(record.labelsAdded ?? []), ...(record.labelsRemoved ?? [])])
          if (l.message?.id) changed.add(l.message.id);
      }
      for (const d of deleted) {
        added.delete(d.id);
        changed.delete(d.id);
      }
      for (const id of added) changed.delete(id);
      if (!res.data.historyId) throw new MailProviderError('unexpected');
      return {
        added: [...added],
        deleted,
        changed: [...changed],
        historyId: res.data.historyId,
        nextPageToken: res.data.nextPageToken ?? null,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// S06: sending through users.messages.send
// ---------------------------------------------------------------------------

/**
 * One mailbox's sending session. prepare() refreshes the access token on its
 * own, so a token problem is known before anything is submitted. send() makes
 * exactly one users.messages.send call with library retries and the 401
 * refresh-and-retry turned off; a network error, timeout or 5xx answer is
 * reported as an uncertain submission, never retried here.
 */
export function openGmailSender(
  client: { clientId: string; clientSecret: string },
  endpoints: GoogleEndpoints,
  raw: string,
): MailSender {
  const credential = parseCredential(raw);
  const auth = oauthClient(client, endpoints, { retryOn401: false });
  auth.setCredentials({
    refresh_token: credential.refreshToken,
    access_token: credential.accessToken,
    expiry_date: credential.expiryDate,
  });
  let changed = false;
  auth.on('tokens', (tokens) => {
    if (tokens.access_token) credential.accessToken = tokens.access_token;
    if (tokens.expiry_date) credential.expiryDate = tokens.expiry_date;
    if (tokens.refresh_token) credential.refreshToken = tokens.refresh_token;
    changed = true;
  });
  const gm = api(auth, endpoints);
  return {
    updatedCredential() {
      if (!changed) return null;
      changed = false;
      return JSON.stringify(credential);
    },
    async prepare() {
      try {
        const token = await auth.getAccessToken();
        if (!token.token) throw new MailProviderError('auth_revoked');
      } catch (error) {
        const e = classifyGoogleError(error, 'api');
        throw new MailSendError(e.kind, 'before_submit', { status: e.status, retryAfterSeconds: e.retryAfterSeconds });
      }
    },
    async send(message) {
      const raw = Buffer.from(buildMime(message), 'utf8').toString('base64url');
      try {
        const res = await gm.users.messages.send(
          { userId: 'me', requestBody: { raw, ...(message.threadId ? { threadId: message.threadId } : {}) } },
          REQUEST,
        );
        return {
          providerMessageId: res.data.id ?? null,
          providerThreadId: res.data.threadId ?? null,
          internetMessageId: message.messageId,
        };
      } catch (error) {
        const e = classifyGoogleError(error, 'api');
        const status = e.status;
        // An explicit 4xx answer is a refusal; anything else may have gone out. A rate limit (429, or 403 with a
        // rate-limit reason) is a temporary refusal, not lost permission.
        const kind =
          status === 400
            ? 'invalid_recipient'
            : (status === 429 || status === 403) && e.kind === 'rate_limited'
              ? 'rate_limited'
              : status === 401 || status === 403
                ? 'permission_missing'
                : status !== null && status >= 400 && status < 500
                  ? 'refused'
                  : e.kind === 'rate_limited'
                    ? 'unavailable'
                    : e.kind;
        throw new MailSendError(kind, 'submit', { status, retryAfterSeconds: e.retryAfterSeconds });
      }
    },
    async check(ref) {
      const id = ref.providerMessageId;
      if (!id) return null;
      try {
        const res = await gm.users.messages.get(
          { userId: 'me', id, format: 'metadata', metadataHeaders: ['Message-ID', 'To'] },
          REQUEST,
        );
        const m = normalizeGmailMessage(res.data);
        if (!m) return null;
        return {
          inSent: (res.data.labelIds ?? []).includes('SENT'),
          providerMessageId: m.providerMessageId,
          providerThreadId: m.providerThreadId,
          internetMessageId: m.internetMessageId,
          to: m.to.map((a) => a.address),
        };
      } catch (error) {
        const e = classifyGoogleError(error, 'api');
        if (e.kind === 'not_found') return null;
        throw e;
      }
    },
  };
}
