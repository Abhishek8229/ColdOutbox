/**
 * A local double of Google's and Microsoft's mailbox endpoints, for automated
 * tests and local development only. Nothing here talks to a real provider.
 *
 * It implements the parts of the real contracts ColdOutbox's adapters use,
 * with the same libraries on the client side (google-auth-library,
 * @googleapis/gmail, MSAL Node) and the same rules a provider enforces:
 *
 * - OAuth 2.0 authorization code flow: exact redirect URI, client secret,
 *   single-use codes that expire, PKCE S256, granted scopes, refresh tokens,
 *   revocation (Google) and refresh token rotation (Microsoft).
 * - Gmail API: profile, send-as aliases, messages.list with `after:`,
 *   messages.get (metadata and full), history.list with an expiring start
 *   position (404), rate limits (429).
 * - Microsoft Graph: /me, folders, per-folder delta rounds with next and
 *   delta links, @removed entries for moved and deleted messages, immutable
 *   IDs only when asked for with Prefer: IdType="ImmutableId", invalid
 *   positions (410), message details with reply headers and text bodies.
 *
 * Tests steer it through methods (deliver, move, revoke, expireHistory,
 * resetDelta, fail) and can inspect every request it received. All data is
 * synthetic and uses reserved example domains.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cleanBodyText, htmlToText } from '../../packages/core/src/mail/content.ts';
import { SIMULATED_GOOGLE_CLIENT, SIMULATED_MICROSOFT_CLIENT } from '../../packages/runtime/src/mailbox-config.ts';

export type SimProvider = 'google' | 'microsoft';

export interface SimAddress {
  address: string;
  name?: string;
}

export interface SimMessage {
  id: string;
  threadId: string;
  messageIdHeader: string;
  from: SimAddress;
  to: SimAddress[];
  cc: SimAddress[];
  subject: string;
  date: Date;
  inReplyTo?: string | undefined;
  references?: string[] | undefined;
  text?: string | undefined;
  html?: string | undefined;
  /** Extra headers (S04: Auto-Submitted, report Content-Type, X-Failed-Recipients). */
  headers?: { name: string; value: string }[] | undefined;
  unread: boolean;
  /** Gmail labels. */
  labels: string[];
  /** Graph folder ID. */
  folderId: string;
  version: number;
  deleted: boolean;
  draft: boolean;
}

interface Folder {
  id: string;
  name: string;
  wellKnown: string | null;
  parentId: string | null;
}

interface Change {
  seq: number;
  folderId: string;
  messageId: string;
  kind: 'upsert' | 'remove';
}

export interface SimMailbox {
  provider: SimProvider;
  email: string;
  displayName: string;
  aliases: string[];
  tenantId: string;
  objectId: string;
  messages: Map<string, SimMessage>;
  /** Gmail history: one record per change. */
  history: { id: number; messageId: string; kind: 'added' | 'deleted' | 'labels' }[];
  historyId: number;
  /** Gmail: history before this ID is gone (404). */
  minHistoryId: number;
  /** Graph change log and folders. */
  changes: Change[];
  seq: number;
  folders: Folder[];
  /** Graph: delta positions issued before this sequence number in a folder are invalid (410). */
  resetBefore: Map<string, number>;
}

interface Grant {
  mailbox: SimMailbox;
  scopes: string[];
  revoked: boolean;
  clientId: string;
}

interface Fault {
  provider: SimProvider;
  pattern: RegExp;
  status: number;
  remaining: number;
  retryAfter?: number | undefined;
  body?: unknown;
}

export interface ConsentChoice {
  account: string;
  /** Untick the mail permission on the consent screen. */
  withoutMail?: boolean;
  /** S06: untick the send permission, when it was asked for. */
  withoutSend?: boolean;
  deny?: boolean;
}

/** S06: a message a mailbox sent through the double (Gmail messages.send or Graph sendMail). */
export interface SimSent {
  provider: SimProvider;
  mailbox: string;
  id: string;
  threadId: string;
  to: string;
  subject: string;
  text: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  headers: Record<string, string>;
  at: Date;
}

export interface SimRequest {
  provider: SimProvider;
  method: string;
  path: string;
  account: string | null;
  query?: string;
}

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

/** Parse the plain-text MIME message ColdOutbox builds (single-line headers, base64 UTF-8 body). */
export function parseSimpleMime(raw: string): { headers: Record<string, string>; text: string } {
  const [head = '', ...rest] = raw.split(/\r?\n\r?\n/);
  const headers: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const decodeWord = (v: string) =>
    v.replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_m, b64: string) => Buffer.from(b64, 'base64').toString('utf8'));
  for (const k of ['subject', 'from']) if (headers[k]) headers[k] = decodeWord(headers[k] ?? '');
  const body = rest.join('\n\n');
  const text = /base64/i.test(headers['content-transfer-encoding'] ?? '')
    ? Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n')
    : body;
  return { headers, text };
}

const bareAddress = (v: string | undefined): string => {
  const m = /<([^>]+)>/.exec(v ?? '');
  return (m?.[1] ?? v ?? '').trim().toLowerCase();
};
const MS_LOGIN = 'https://login.microsoftonline.com';
const ORG_TENANT = '72f988bf-0000-4000-8000-0000000000aa';

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');
const token = (prefix: string) => `${prefix}.${randomBytes(24).toString('base64url')}`;
const s256 = (verifier: string) => b64url(createHash('sha256').update(verifier).digest());

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(text);
}

export class MailSimulator {
  readonly mailboxes = new Map<string, SimMailbox>();
  readonly requests: SimRequest[] = [];
  /** S06: every message sent through the double, in order. */
  readonly sent: SimSent[] = [];
  /** S06: the next n send calls store the message, then drop the connection (a lost response). */
  loseSendResponses = 0;
  /** S06: placement of copies delivered to other simulated mailboxes: inbox or junk. */
  placementFolder: 'inbox' | 'junkemail' = 'inbox';
  readonly googleClient = SIMULATED_GOOGLE_CLIENT;
  readonly microsoftClient = SIMULATED_MICROSOFT_CLIENT;
  /** The next consent screen answers itself with this choice (automated tests). */
  nextConsent: ConsentChoice | null = null;
  accessTokenSeconds = 3600;
  url = '';
  private server: Server | null = null;
  private codes = new Map<
    string,
    {
      mailbox: SimMailbox;
      clientId: string;
      redirectUri: string;
      challenge: string;
      scopes: string[];
      expires: number;
      used: boolean;
    }
  >();
  private refresh = new Map<string, Grant>();
  private access = new Map<string, { grant: Grant; expires: number }>();
  private faults: Fault[] = [];
  private clock = Date.parse('2026-12-01T09:00:00Z');

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        send(res, 500, { error: 'simulator_error', message: err instanceof Error ? err.message : String(err) });
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(port, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this.url;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    this.server = null;
  }

  // -------------------------------------------------------------------------
  // Test controls
  // -------------------------------------------------------------------------

  addMailbox(
    provider: SimProvider,
    email: string,
    options: { displayName?: string; aliases?: string[]; tenantId?: string } = {},
  ): SimMailbox {
    const key = email.toLowerCase();
    const mailbox: SimMailbox = {
      provider,
      email: key,
      displayName: options.displayName ?? key.split('@')[0] ?? key,
      aliases: options.aliases ?? [],
      tenantId: options.tenantId ?? ORG_TENANT,
      objectId: `00000000-0000-4000-9000-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`,
      messages: new Map(),
      history: [],
      historyId: 1000,
      minHistoryId: 0,
      changes: [],
      seq: 0,
      folders: [
        { id: `fld-inbox-${b64url(key).slice(0, 6)}`, name: 'Inbox', wellKnown: 'inbox', parentId: null },
        { id: `fld-sent-${b64url(key).slice(0, 6)}`, name: 'Sent Items', wellKnown: 'sentitems', parentId: null },
        { id: `fld-junk-${b64url(key).slice(0, 6)}`, name: 'Junk Email', wellKnown: 'junkemail', parentId: null },
        {
          id: `fld-trash-${b64url(key).slice(0, 6)}`,
          name: 'Deleted Items',
          wellKnown: 'deleteditems',
          parentId: null,
        },
        { id: `fld-archive-${b64url(key).slice(0, 6)}`, name: 'Archive', wellKnown: 'archive', parentId: null },
        { id: `fld-drafts-${b64url(key).slice(0, 6)}`, name: 'Drafts', wellKnown: 'drafts', parentId: null },
      ],
      resetBefore: new Map(),
    };
    this.mailboxes.set(key, mailbox);
    return mailbox;
  }

  mailbox(email: string): SimMailbox {
    const found = this.mailboxes.get(email.toLowerCase());
    if (!found) throw new Error(`simulator has no mailbox ${email}`);
    return found;
  }

  folderId(email: string, wellKnown: string): string {
    const f = this.mailbox(email).folders.find((x) => x.wellKnown === wellKnown);
    if (!f) throw new Error(`no ${wellKnown} folder`);
    return f.id;
  }

  addFolder(email: string, name: string, parentWellKnown?: string): string {
    const mb = this.mailbox(email);
    const id = `fld-${randomBytes(4).toString('hex')}`;
    const parentId = parentWellKnown ? this.folderId(email, parentWellKnown) : null;
    mb.folders.push({ id, name, wellKnown: null, parentId });
    return id;
  }

  private tick(): number {
    this.clock += 60_000;
    return this.clock;
  }

  /** Put a message in a mailbox, as if it arrived (or was sent from it). Returns its ID. */
  deliver(
    email: string,
    message: {
      from: SimAddress;
      to?: SimAddress[];
      cc?: SimAddress[];
      subject: string;
      text?: string;
      html?: string;
      threadId?: string;
      inReplyTo?: string;
      references?: string[];
      messageIdHeader?: string;
      date?: Date;
      unread?: boolean;
      folder?: string;
      draft?: boolean;
      headers?: { name: string; value: string }[];
    },
  ): SimMessage {
    const mb = this.mailbox(email);
    const id = `m${randomBytes(6).toString('hex')}`;
    const outbound = message.from.address.toLowerCase() === mb.email || mb.aliases.includes(message.from.address);
    const wellKnown = message.folder ?? (message.draft ? 'drafts' : outbound ? 'sentitems' : 'inbox');
    const labels = message.draft
      ? ['DRAFT']
      : wellKnown === 'sentitems'
        ? ['SENT']
        : wellKnown === 'junkemail'
          ? ['SPAM']
          : wellKnown === 'deleteditems'
            ? ['TRASH']
            : wellKnown === 'archive'
              ? []
              : ['INBOX'];
    const unread = message.unread ?? !outbound;
    if (unread) labels.push('UNREAD');
    const folderId =
      mb.folders.find((f) => f.wellKnown === wellKnown)?.id ?? mb.folders.find((f) => f.id === wellKnown)?.id ?? '';
    const msg: SimMessage = {
      id,
      threadId: message.threadId ?? `t${randomBytes(6).toString('hex')}`,
      messageIdHeader: message.messageIdHeader ?? `<${id}@mail.${mb.email.split('@')[1] ?? 'example.test'}>`,
      from: message.from,
      to: message.to ?? [{ address: mb.email }],
      cc: message.cc ?? [],
      subject: message.subject,
      date: message.date ?? new Date(this.tick()),
      inReplyTo: message.inReplyTo,
      references: message.references,
      text: message.text,
      html: message.html,
      headers: message.headers,
      unread,
      labels,
      folderId,
      version: 0,
      deleted: false,
      draft: message.draft ?? false,
    };
    mb.messages.set(id, msg);
    this.recordChange(mb, msg, 'added');
    return msg;
  }

  /** Reply in the same thread with standard headers. */
  reply(
    email: string,
    to: SimMessage,
    message: { from: SimAddress; text: string; subject?: string; toList?: SimAddress[] },
  ) {
    return this.deliver(email, {
      from: message.from,
      to: message.toList ?? [to.from],
      subject: message.subject ?? `Re: ${to.subject.replace(/^re:\s*/i, '')}`,
      text: message.text,
      threadId: to.threadId,
      inReplyTo: to.messageIdHeader,
      references: [...(to.references ?? []), to.messageIdHeader],
    });
  }

  private recordChange(mb: SimMailbox, msg: SimMessage, kind: 'added' | 'deleted' | 'labels', fromFolder?: string) {
    mb.historyId += 1;
    msg.version = mb.provider === 'google' ? mb.historyId : this.tick();
    mb.history.push({ id: mb.historyId, messageId: msg.id, kind });
    if (fromFolder && fromFolder !== msg.folderId) {
      mb.seq += 1;
      mb.changes.push({ seq: mb.seq, folderId: fromFolder, messageId: msg.id, kind: 'remove' });
    }
    mb.seq += 1;
    mb.changes.push({
      seq: mb.seq,
      folderId: msg.folderId,
      messageId: msg.id,
      kind: kind === 'deleted' ? 'remove' : 'upsert',
    });
  }

  markRead(email: string, id: string): void {
    const mb = this.mailbox(email);
    const msg = mb.messages.get(id);
    if (!msg) throw new Error('no such message');
    msg.unread = false;
    msg.labels = msg.labels.filter((l) => l !== 'UNREAD');
    this.recordChange(mb, msg, 'labels');
  }

  /** Move to another folder (Graph) or label (Gmail): inbox, archive, junkemail, deleteditems or a folder ID. */
  move(email: string, id: string, target: string): void {
    const mb = this.mailbox(email);
    const msg = mb.messages.get(id);
    if (!msg) throw new Error('no such message');
    const from = msg.folderId;
    const folder = mb.folders.find((f) => f.wellKnown === target || f.id === target);
    if (!folder) throw new Error(`no folder ${target}`);
    msg.folderId = folder.id;
    const keep = msg.labels.filter((l) => !['INBOX', 'SPAM', 'TRASH'].includes(l));
    msg.labels =
      folder.wellKnown === 'inbox'
        ? [...keep, 'INBOX']
        : folder.wellKnown === 'junkemail'
          ? [...keep, 'SPAM']
          : folder.wellKnown === 'deleteditems'
            ? [...keep, 'TRASH']
            : keep;
    this.recordChange(mb, msg, 'labels', from);
  }

  deleteMessage(email: string, id: string): void {
    const mb = this.mailbox(email);
    const msg = mb.messages.get(id);
    if (!msg) throw new Error('no such message');
    msg.deleted = true;
    this.recordChange(mb, msg, 'deleted');
  }

  /** Gmail keeps no history before now: history.list from any older position gets 404. */
  expireHistory(email: string): void {
    const mb = this.mailbox(email);
    mb.minHistoryId = mb.historyId;
  }

  /** Graph: every saved position for this folder becomes invalid (410). */
  resetDelta(email: string, wellKnown: string): void {
    const mb = this.mailbox(email);
    mb.resetBefore.set(this.folderId(email, wellKnown), mb.seq + 1);
  }

  /** Revoke every authorization for this mailbox, as the account owner or an administrator would. */
  revoke(email: string): void {
    for (const grant of this.refresh.values()) if (grant.mailbox.email === email.toLowerCase()) grant.revoked = true;
  }

  isRevoked(email: string): boolean {
    const grants = [...this.refresh.values()].filter((g) => g.mailbox.email === email.toLowerCase());
    return grants.length > 0 && grants.every((g) => g.revoked);
  }

  /** The next `times` requests matching `pattern` answer `status`. */
  fail(provider: SimProvider, pattern: RegExp, status: number, times = 1, retryAfter?: number, body?: unknown): void {
    this.faults.push({ provider, pattern, status, remaining: times, retryAfter, body });
  }

  /** Forget the failures arranged with `fail`. */
  clearFaults(): void {
    this.faults = [];
  }

  /** Hold the next `times` requests matching `pattern` until `release()` is called. */
  hold(provider: SimProvider, pattern: RegExp, times = 1): { reached: Promise<void>; release: () => void } {
    let release: () => void = () => undefined;
    let reached: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hit = new Promise<void>((resolve) => {
      reached = resolve;
    });
    this.holds.push({ provider, pattern, remaining: times, gate, reached });
    return { reached: hit, release };
  }

  private holds: {
    provider: SimProvider;
    pattern: RegExp;
    remaining: number;
    gate: Promise<void>;
    reached: () => void;
  }[] = [];

  private async held(provider: SimProvider, path: string): Promise<void> {
    const h = this.holds.find((x) => x.provider === provider && x.remaining > 0 && x.pattern.test(path));
    if (!h) return;
    h.remaining -= 1;
    h.reached();
    await h.gate;
  }

  /** Make every access token expire now, so the next call needs a refresh. */
  expireAccessTokens(): void {
    for (const entry of this.access.values()) entry.expires = 0;
  }

  requestsFor(account: string): SimRequest[] {
    return this.requests.filter((r) => r.account === account.toLowerCase());
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  /**
   * Control endpoints for browser tests and local development, which run the
   * double in another process. Loopback only, like the double itself.
   */
  private async control(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email : '';
    switch (path) {
      case '/__control/mailbox': {
        if (!this.mailboxes.has(email.toLowerCase())) {
          this.addMailbox(body.provider === 'microsoft' ? 'microsoft' : 'google', email, {
            ...(Array.isArray(body.aliases) ? { aliases: body.aliases as string[] } : {}),
            ...(typeof body.tenantId === 'string' ? { tenantId: body.tenantId } : {}),
          });
        }
        send(res, 200, { ok: true });
        return;
      }
      case '/__control/deliver': {
        const message = this.deliver(email, body.message as Parameters<MailSimulator['deliver']>[1]);
        send(res, 200, { id: message.id, threadId: message.threadId, messageIdHeader: message.messageIdHeader });
        return;
      }
      case '/__control/revoke':
        this.revoke(email);
        this.expireAccessTokens();
        send(res, 200, { ok: true });
        return;
      case '/__control/lead-reply': {
        const m = this.leadReplies(
          email,
          typeof body.lead === 'string' ? body.lead : '',
          typeof body.text === 'string' ? body.text : 'Thanks, happy to talk.',
        );
        send(res, m ? 200 : 404, m ? { id: m.id } : { error: 'nothing sent to that lead from this mailbox' });
        return;
      }
      case '/__control/bounce':
        send(res, 200, { id: this.bounce(email, typeof body.recipient === 'string' ? body.recipient : '').id });
        return;
      case '/__control/lose-sends':
        this.loseSendResponses = typeof body.count === 'number' ? body.count : 1;
        send(res, 200, { ok: true });
        return;
      case '/__control/placement':
        this.placementFolder = body.folder === 'junkemail' ? 'junkemail' : 'inbox';
        send(res, 200, { ok: true });
        return;
      default:
        send(res, 404, { error: 'unknown control' });
    }
  }

  // -------------------------------------------------------------------------
  // HTTP handling
  // -------------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const path = url.pathname;
    if (path.startsWith('/gmail/v1/users/me/')) {
      await this.held('google', path);
      const body = req.method === 'POST' ? await readBody(req) : '';
      this.gmail(req, res, url, path.slice('/gmail/v1/users/me/'.length), body);
      return;
    }
    if (path === '/mailbox' && req.method === 'GET') {
      this.mailboxPage(res, url.searchParams.get('email') ?? '');
      return;
    }
    if (path.startsWith('/google/')) return this.google(req, res, url);
    if (path.startsWith('/microsoft/login/')) return this.microsoftLogin(req, res, url);
    if (path.startsWith('/microsoft/graph/v1.0/')) {
      await this.held('microsoft', path);
      const body = req.method === 'POST' ? await readBody(req) : '';
      this.graph(req, res, url, body);
      return;
    }
    if (path === '/consent' && req.method === 'POST') return this.consentSubmit(req, res);
    if (path.startsWith('/__control/') && req.method === 'POST') return this.control(req, res, path);
    if (path === '/') {
      send(res, 200, '<!doctype html><title>Mail simulator</title><p>ColdOutbox mail simulator.</p>');
      return;
    }
    send(res, 404, { error: 'not_found' });
  }

  private fault(provider: SimProvider, path: string, res: ServerResponse): boolean {
    const f = this.faults.find((x) => x.provider === provider && x.remaining > 0 && x.pattern.test(path));
    if (!f) return false;
    f.remaining -= 1;
    send(
      res,
      f.status,
      f.body ?? { error: { code: f.status, message: 'Simulated failure' } },
      f.retryAfter ? { 'retry-after': String(f.retryAfter) } : {},
    );
    return true;
  }

  private bearer(req: IncomingMessage, provider: SimProvider): Grant | null {
    const header = req.headers.authorization ?? '';
    const value = header.startsWith('Bearer ') ? header.slice(7) : '';
    const entry = this.access.get(value);
    if (!entry || entry.expires < Date.now() || entry.grant.revoked || entry.grant.mailbox.provider !== provider)
      return null;
    return entry.grant;
  }

  /** The consent screen. Answers itself when a test set nextConsent; otherwise a form a person can use. */
  private consent(res: ServerResponse, provider: SimProvider, params: URLSearchParams): void {
    const choice = this.nextConsent;
    if (choice) {
      this.nextConsent = null;
      this.answerConsent(res, provider, params, choice);
      return;
    }
    const accounts = [...this.mailboxes.values()].filter((m) => m.provider === provider);
    const hidden = [...params.entries()]
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
      .join('');
    const label = provider === 'google' ? 'Google Workspace' : 'Microsoft 365';
    const scope =
      provider === 'google' ? 'Read your email messages and settings (gmail.readonly)' : 'Read your mail (Mail.Read)';
    const wantsSend = (params.get('scope') ?? '')
      .split(/\s+/)
      .some((s) => s === GMAIL_SEND_SCOPE || /Mail\.Send/i.test(s));
    const sendScope = provider === 'google' ? 'Send email on your behalf (gmail.send)' : 'Send mail as you (Mail.Send)';
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Simulated ${label} consent</title>
<style>body{font:16px system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem;margin:.25rem 0;display:block}fieldset{margin:1rem 0}</style></head>
<body><main><h1>Simulated ${label} consent</h1><p>This is ColdOutbox's local provider double. No real account is used.</p>
<form method="post" action="/consent">${hidden}<input type="hidden" name="provider" value="${provider}">
<fieldset><legend>Permissions requested by ColdOutbox</legend><label><input type="checkbox" name="mail" value="1" checked> ${esc(scope)}</label>${wantsSend ? `<br><label><input type="checkbox" name="send" value="1" checked> ${esc(sendScope)}</label>` : ''}</fieldset>
<fieldset><legend>Choose an account</legend>${accounts
      .map((a) => `<button type="submit" name="account" value="${esc(a.email)}">Continue as ${esc(a.email)}</button>`)
      .join('')}</fieldset>
<button type="submit" name="deny" value="1">Cancel</button></form></main></body></html>`;
    send(res, 200, html);
  }

  private async consentSubmit(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = new URLSearchParams(await readBody(req));
    const provider = form.get('provider') === 'microsoft' ? 'microsoft' : 'google';
    this.answerConsent(res, provider, form, {
      account: form.get('account') ?? '',
      deny: form.get('deny') === '1',
      withoutMail: form.get('mail') !== '1',
      withoutSend: form.get('send') !== '1',
    });
  }

  private answerConsent(res: ServerResponse, provider: SimProvider, params: URLSearchParams, choice: ConsentChoice) {
    const redirectUri = params.get('redirect_uri') ?? '';
    const state = params.get('state') ?? '';
    const target = new URL(redirectUri);
    target.searchParams.set('state', state);
    if (choice.deny) {
      target.searchParams.set('error', 'access_denied');
      res.writeHead(302, { location: target.toString() });
      res.end();
      return;
    }
    const mailbox = this.mailbox(choice.account);
    const requested = (params.get('scope') ?? '').split(/\s+/).filter(Boolean);
    const mailScopes = provider === 'google' ? [GMAIL_SCOPE] : ['Mail.Read'];
    const sendScopes = provider === 'google' ? [GMAIL_SEND_SCOPE] : ['Mail.Send'];
    const scopes = requested.filter(
      (s) =>
        !(choice.withoutMail && mailScopes.includes(s.replace(/^https:\/\/graph\.microsoft\.com\//, ''))) &&
        !(choice.withoutSend && sendScopes.includes(s.replace(/^https:\/\/graph\.microsoft\.com\//, ''))),
    );
    const code = token('code');
    this.codes.set(code, {
      mailbox,
      clientId: params.get('client_id') ?? '',
      redirectUri,
      challenge: params.get('code_challenge') ?? '',
      scopes,
      expires: Date.now() + 60_000,
      used: false,
    });
    target.searchParams.set('code', code);
    res.writeHead(302, { location: target.toString() });
    res.end();
  }

  /** Spend an authorization code with every check a provider makes. */
  private redeem(form: URLSearchParams, provider: SimProvider) {
    const entry = this.codes.get(form.get('code') ?? '');
    const client = provider === 'google' ? this.googleClient : this.microsoftClient;
    if (form.get('client_id') !== client.clientId || form.get('client_secret') !== client.clientSecret) {
      return { error: 'invalid_client' } as const;
    }
    if (!entry || entry.used || entry.expires < Date.now()) return { error: 'invalid_grant' } as const;
    entry.used = true;
    if (entry.redirectUri !== form.get('redirect_uri')) return { error: 'invalid_grant' } as const;
    if (!entry.challenge || s256(form.get('code_verifier') ?? '') !== entry.challenge) {
      return { error: 'invalid_grant' } as const;
    }
    return { entry } as const;
  }

  private issue(grant: Grant) {
    const accessToken = token('at');
    this.access.set(accessToken, { grant, expires: Date.now() + this.accessTokenSeconds * 1000 });
    return accessToken;
  }

  // ----- S06: sending ------------------------------------------------------

  /**
   * Store a message a mailbox sent: in its Sent folder, in the thread its
   * reply headers (or Gmail thread ID) point to, and as a copy in the inbox of
   * any other simulated mailbox it was addressed to, with the
   * Authentication-Results a receiving server would add.
   */
  private recordSent(mb: SimMailbox, raw: string, threadId: string | null): SimMessage {
    const { headers, text } = parseSimpleMime(raw);
    const to = bareAddress(headers.to);
    const inReplyTo = headers['in-reply-to'] ?? undefined;
    const references = (headers.references ?? '').split(/\s+/).filter(Boolean);
    const parent = inReplyTo
      ? [...mb.messages.values()].find((m) => m.messageIdHeader === inReplyTo && !m.deleted)
      : undefined;
    const extra = Object.entries(headers)
      .filter(([k]) => k.startsWith('list-unsubscribe'))
      .map(([name, value]) => ({ name, value }));
    const msg = this.deliver(mb.email, {
      from: { address: mb.email, name: mb.displayName },
      to: [{ address: to }],
      subject: headers.subject ?? '',
      text,
      ...((threadId ?? parent?.threadId) ? { threadId: threadId ?? parent?.threadId ?? '' } : {}),
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(references.length ? { references } : {}),
      ...(headers['message-id'] ? { messageIdHeader: headers['message-id'] } : {}),
      ...(extra.length ? { headers: extra } : {}),
      date: new Date(),
    });
    this.sent.push({
      provider: mb.provider,
      mailbox: mb.email,
      id: msg.id,
      threadId: msg.threadId,
      to,
      subject: msg.subject,
      text,
      messageId: headers['message-id'] ?? null,
      inReplyTo: inReplyTo ?? null,
      references,
      headers,
      at: new Date(),
    });
    const target = this.mailboxes.get(to);
    if (target && target !== mb) {
      const domain = mb.email.split('@')[1] ?? 'example.test';
      this.deliver(target.email, {
        from: { address: mb.email, name: mb.displayName },
        to: [{ address: to }],
        subject: msg.subject,
        text,
        messageIdHeader: msg.messageIdHeader,
        folder: this.placementFolder,
        date: new Date(),
        headers: [
          {
            name: 'Authentication-Results',
            value: `mx.simulator.test; spf=pass smtp.mailfrom=${domain}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`,
          },
        ],
      });
    }
    return msg;
  }

  /** A lead answers the latest message a mailbox sent them (manual testing). */
  leadReplies(mailbox: string, lead: string, text: string): SimMessage | null {
    const mb = this.mailbox(mailbox);
    const latest = [...mb.messages.values()]
      .filter((m) => !m.deleted && m.from.address === mb.email && m.to.some((t) => t.address === lead.toLowerCase()))
      .sort((a, b) => b.date.getTime() - a.date.getTime())[0];
    if (!latest) return null;
    return this.deliver(mailbox, {
      from: { address: lead.toLowerCase() },
      to: [{ address: mb.email }],
      subject: `Re: ${latest.subject.replace(/^re:\s*/i, '')}`,
      text,
      threadId: latest.threadId,
      inReplyTo: latest.messageIdHeader,
      references: [...(latest.references ?? []), latest.messageIdHeader],
      // Real time, after the message it answers was sent.
      date: new Date(),
    });
  }

  /** A permanent delivery failure report for an address, as a receiving server sends it. */
  bounce(mailbox: string, recipient: string): SimMessage {
    return this.deliver(mailbox, {
      from: { address: 'mailer-daemon@googlemail.com', name: 'Mail Delivery Subsystem' },
      subject: 'Delivery Status Notification (Failure)',
      text: `Address not found\nYour message wasn't delivered to ${recipient} because the address couldn't be found.\n550 5.1.1 The email account that you tried to reach does not exist.`,
      headers: [{ name: 'X-Failed-Recipients', value: recipient }],
      date: new Date(),
    });
  }

  private loseResponse(res: ServerResponse): boolean {
    if (this.loseSendResponses <= 0) return false;
    this.loseSendResponses -= 1;
    res.socket?.destroy();
    return true;
  }

  private gmailSend(res: ServerResponse, grant: Grant, body: string): void {
    if (!grant.scopes.includes(GMAIL_SEND_SCOPE)) {
      send(res, 403, {
        error: { code: 403, status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] },
      });
      return;
    }
    const input = JSON.parse(body || '{}') as { raw?: string; threadId?: string };
    if (!input.raw) {
      send(res, 400, { error: { code: 400, message: 'Invalid raw message' } });
      return;
    }
    const raw = Buffer.from(input.raw, 'base64url').toString('utf8');
    const to = bareAddress(parseSimpleMime(raw).headers.to);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
      send(res, 400, { error: { code: 400, message: 'Invalid To header' } });
      return;
    }
    const msg = this.recordSent(grant.mailbox, raw, input.threadId ?? null);
    if (this.loseResponse(res)) return;
    send(res, 200, { id: msg.id, threadId: msg.threadId, labelIds: ['SENT'] });
  }

  private graphSendMail(res: ServerResponse, grant: Grant, body: string): void {
    if (!grant.scopes.some((s) => s.toLowerCase() === 'mail.send')) {
      send(res, 403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } });
      return;
    }
    const raw = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
    const to = bareAddress(parseSimpleMime(raw).headers.to);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
      send(res, 400, { error: { code: 'ErrorInvalidRecipients', message: 'Invalid recipient.' } });
      return;
    }
    this.recordSent(grant.mailbox, raw, null);
    if (this.loseResponse(res)) return;
    res.writeHead(202, { 'content-length': '0' });
    res.end();
  }

  /** A read-only page listing one simulated mailbox's messages, for checking a placement test by hand. */
  private mailboxPage(res: ServerResponse, email: string): void {
    const mb = this.mailboxes.get(email.toLowerCase());
    if (!mb) {
      send(res, 404, '<!doctype html><title>Not found</title><p>No such simulated mailbox.</p>');
      return;
    }
    const folderName = (id: string) => mb.folders.find((f) => f.id === id)?.name ?? 'Other';
    const rows = [...mb.messages.values()]
      .filter((m) => !m.deleted)
      .sort((a, b) => b.date.getTime() - a.date.getTime())
      .slice(0, 100)
      .map(
        (m) =>
          `<tr><td>${esc(folderName(m.folderId))}</td><td>${esc(m.from.address)}</td><td>${esc(m.subject)}</td><td>${esc(m.date.toISOString())}</td><td><code>${esc((m.headers ?? []).map((h) => `${h.name}: ${h.value}`).join('\n'))}</code></td></tr>`,
      )
      .join('');
    send(
      res,
      200,
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Simulated mailbox ${esc(mb.email)}</title><style>body{font:15px system-ui,sans-serif;margin:2rem}td,th{border-bottom:1px solid #ccc;padding:.3rem .5rem;text-align:left;vertical-align:top}code{white-space:pre-wrap;font-size:12px}</style></head><body><main><h1>Simulated mailbox ${esc(mb.email)}</h1><p>Local provider double. No real account.</p><table><thead><tr><th>Folder</th><th>From</th><th>Subject</th><th>Date</th><th>Headers</th></tr></thead><tbody>${rows}</tbody></table></main></body></html>`,
    );
  }

  // ----- Google -----------------------------------------------------------

  private async google(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname.slice('/google'.length);
    if (path === '/o/oauth2/v2/auth') {
      this.requests.push({ provider: 'google', method: 'GET', path, account: null });
      this.consent(res, 'google', url.searchParams);
      return;
    }
    if (path === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      this.requests.push({ provider: 'google', method: 'POST', path, account: null });
      if (this.fault('google', path, res)) return;
      if (form.get('grant_type') === 'authorization_code') {
        const redeemed = this.redeem(form, 'google');
        if ('error' in redeemed) {
          send(res, 400, { error: redeemed.error, error_description: 'Simulated refusal' });
          return;
        }
        const grant: Grant = {
          mailbox: redeemed.entry.mailbox,
          scopes: redeemed.entry.scopes,
          revoked: false,
          clientId: redeemed.entry.clientId,
        };
        const refreshToken = token('rt');
        this.refresh.set(refreshToken, grant);
        send(res, 200, {
          access_token: this.issue(grant),
          expires_in: this.accessTokenSeconds,
          refresh_token: refreshToken,
          scope: grant.scopes.join(' '),
          token_type: 'Bearer',
        });
        return;
      }
      if (form.get('grant_type') === 'refresh_token') {
        const grant = this.refresh.get(form.get('refresh_token') ?? '');
        if (form.get('client_secret') !== this.googleClient.clientSecret) {
          send(res, 401, { error: 'invalid_client' });
          return;
        }
        if (!grant || grant.revoked) {
          send(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
          return;
        }
        const last = this.requests.at(-1);
        if (last) last.account = grant.mailbox.email;
        send(res, 200, {
          access_token: this.issue(grant),
          expires_in: this.accessTokenSeconds,
          scope: grant.scopes.join(' '),
          token_type: 'Bearer',
        });
        return;
      }
      send(res, 400, { error: 'unsupported_grant_type' });
      return;
    }
    if (path === '/revoke' && req.method === 'POST') {
      const body = new URLSearchParams(await readBody(req));
      const value = url.searchParams.get('token') ?? body.get('token') ?? '';
      const grant = this.refresh.get(value) ?? this.access.get(value)?.grant;
      this.requests.push({ provider: 'google', method: 'POST', path, account: grant?.mailbox.email ?? null });
      if (!grant) {
        send(res, 400, { error: 'invalid_token' });
        return;
      }
      // Revoking one token ends the whole grant of that account to the client, as Google does.
      for (const g of this.refresh.values())
        if (g.mailbox === grant.mailbox && g.clientId === grant.clientId) g.revoked = true;
      send(res, 200, {});
      return;
    }
    send(res, 404, { error: { code: 404, message: 'Not found' } });
  }

  private gmail(req: IncomingMessage, res: ServerResponse, url: URL, rest: string, body = ''): void {
    const grant = this.bearer(req, 'google');
    this.requests.push({
      provider: 'google',
      method: req.method ?? 'GET',
      path: `/gmail/${rest}`,
      account: grant?.mailbox.email ?? null,
      query: url.search,
    });
    if (!grant) {
      send(res, 401, { error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' } });
      return;
    }
    if (this.fault('google', `/gmail/${rest}`, res)) return;
    if (rest === 'messages/send' && req.method === 'POST') {
      this.gmailSend(res, grant, body);
      return;
    }
    if (!grant.scopes.includes(GMAIL_SCOPE)) {
      send(res, 403, {
        error: { code: 403, status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] },
      });
      return;
    }
    const mb = grant.mailbox;
    const live = [...mb.messages.values()].filter((m) => !m.deleted);
    if (rest === 'profile') {
      send(res, 200, { emailAddress: mb.email, historyId: String(mb.historyId), messagesTotal: live.length });
      return;
    }
    if (rest === 'settings/sendAs') {
      send(res, 200, {
        sendAs: [
          { sendAsEmail: mb.email, displayName: mb.displayName, isPrimary: true },
          ...mb.aliases.map((a) => ({ sendAsEmail: a, displayName: mb.displayName, isPrimary: false })),
        ],
      });
      return;
    }
    if (rest === 'messages') {
      const after = /after:(\d+)/.exec(url.searchParams.get('q') ?? '')?.[1];
      const spamTrash = url.searchParams.get('includeSpamTrash') === 'true';
      const all = live
        .filter((m) => !after || m.date.getTime() / 1000 > Number(after))
        .filter((m) => spamTrash || !m.labels.some((l) => l === 'SPAM' || l === 'TRASH'))
        .sort((a, b) => b.date.getTime() - a.date.getTime());
      const size = Number(url.searchParams.get('maxResults') ?? '100');
      const offset = Number(url.searchParams.get('pageToken') ?? '0');
      const page = all.slice(offset, offset + size);
      send(res, 200, {
        messages: page.map((m) => ({ id: m.id, threadId: m.threadId })),
        ...(offset + size < all.length ? { nextPageToken: String(offset + size) } : {}),
        resultSizeEstimate: all.length,
      });
      return;
    }
    const one = /^messages\/([^/]+)$/.exec(rest);
    if (one) {
      const m = mb.messages.get(decodeURIComponent(one[1] ?? ''));
      if (!m || m.deleted) {
        send(res, 404, { error: { code: 404, message: 'Requested entity was not found.' } });
        return;
      }
      const list = (a: SimAddress[]) => a.map((x) => (x.name ? `"${x.name}" <${x.address}>` : x.address)).join(', ');
      const headers = [
        { name: 'From', value: list([m.from]) },
        { name: 'To', value: list(m.to) },
        ...(m.cc.length ? [{ name: 'Cc', value: list(m.cc) }] : []),
        { name: 'Subject', value: m.subject },
        { name: 'Date', value: m.date.toUTCString() },
        { name: 'Message-ID', value: m.messageIdHeader },
        ...(m.inReplyTo ? [{ name: 'In-Reply-To', value: m.inReplyTo }] : []),
        ...(m.references?.length ? [{ name: 'References', value: m.references.join(' ') }] : []),
        ...(m.headers ?? []),
      ];
      const base = {
        id: m.id,
        threadId: m.threadId,
        labelIds: m.labels,
        historyId: String(m.version),
        internalDate: String(m.date.getTime()),
        snippet: '',
      };
      if (url.searchParams.get('format') === 'full') {
        const parts = [
          ...(m.text !== undefined
            ? [{ mimeType: 'text/plain', filename: '', body: { size: m.text.length, data: b64url(m.text) } }]
            : []),
          ...(m.html !== undefined
            ? [{ mimeType: 'text/html', filename: '', body: { size: m.html.length, data: b64url(m.html) } }]
            : []),
          { mimeType: 'application/pdf', filename: 'attachment.pdf', body: { size: 10, attachmentId: 'att1' } },
        ];
        send(res, 200, { ...base, payload: { mimeType: 'multipart/mixed', headers, parts } });
        return;
      }
      const wanted = url.searchParams.getAll('metadataHeaders').map((h) => h.toLowerCase());
      send(res, 200, {
        ...base,
        payload: { headers: headers.filter((h) => wanted.length === 0 || wanted.includes(h.name.toLowerCase())) },
      });
      return;
    }
    if (rest === 'history') {
      const start = Number(url.searchParams.get('startHistoryId') ?? '0');
      if (start < mb.minHistoryId) {
        send(res, 404, { error: { code: 404, message: 'Requested entity was not found.' } });
        return;
      }
      const records = mb.history.filter((h) => h.id > start);
      const size = Number(url.searchParams.get('maxResults') ?? '100');
      const offset = Number(url.searchParams.get('pageToken') ?? '0');
      const page = records.slice(offset, offset + size);
      send(res, 200, {
        history: page.map((h) => ({
          id: String(h.id),
          ...(h.kind === 'added' ? { messagesAdded: [{ message: { id: h.messageId } }] } : {}),
          ...(h.kind === 'deleted' ? { messagesDeleted: [{ message: { id: h.messageId } }] } : {}),
          ...(h.kind === 'labels' ? { labelsAdded: [{ message: { id: h.messageId }, labelIds: [] }] } : {}),
        })),
        historyId: String(mb.historyId),
        ...(offset + size < records.length ? { nextPageToken: String(offset + size) } : {}),
      });
      return;
    }
    send(res, 404, { error: { code: 404, message: 'Not found' } });
  }

  // ----- Microsoft identity ----------------------------------------------

  private async microsoftLogin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname.slice('/microsoft/login'.length);
    const tenant = path.split('/')[1] ?? 'organizations';
    if (path.endsWith('/discovery/instance')) {
      send(res, 200, {
        tenant_discovery_endpoint: `${MS_LOGIN}/${tenant}/v2.0/.well-known/openid-configuration`,
        'api-version': '1.1',
        metadata: [
          {
            preferred_network: 'login.microsoftonline.com',
            preferred_cache: 'login.windows.net',
            aliases: ['login.microsoftonline.com', 'login.windows.net', 'login.microsoft.com', 'sts.windows.net'],
          },
        ],
      });
      return;
    }
    if (path.endsWith('/.well-known/openid-configuration')) {
      send(res, 200, {
        authorization_endpoint: `${MS_LOGIN}/${tenant}/oauth2/v2.0/authorize`,
        token_endpoint: `${MS_LOGIN}/${tenant}/oauth2/v2.0/token`,
        end_session_endpoint: `${MS_LOGIN}/${tenant}/oauth2/v2.0/logout`,
        jwks_uri: `${MS_LOGIN}/${tenant}/discovery/v2.0/keys`,
        issuer: `${MS_LOGIN}/{tenantid}/v2.0`,
        response_modes_supported: ['query', 'fragment', 'form_post'],
        scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
      });
      return;
    }
    if (path.endsWith('/oauth2/v2.0/authorize')) {
      this.requests.push({ provider: 'microsoft', method: 'GET', path: '/authorize', account: null });
      this.consent(res, 'microsoft', url.searchParams);
      return;
    }
    if (path.endsWith('/oauth2/v2.0/token') && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      this.requests.push({ provider: 'microsoft', method: 'POST', path: '/token', account: null });
      if (this.fault('microsoft', '/token', res)) return;
      const refusal = (code: number) => {
        send(res, 400, {
          error: 'invalid_grant',
          error_description: `AADSTS${String(code)}: Simulated refusal.`,
          error_codes: [code],
          suberror: code === 50173 ? 'bad_token' : undefined,
        });
      };
      if (form.get('grant_type') === 'authorization_code') {
        const redeemed = this.redeem(form, 'microsoft');
        if ('error' in redeemed) {
          if (redeemed.error === 'invalid_client') send(res, 401, { error: 'invalid_client' });
          else refusal(70008);
          return;
        }
        const scopes = redeemed.entry.scopes
          .map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//, ''))
          .filter((s) => !['openid', 'profile', 'offline_access'].includes(s));
        const grant: Grant = {
          mailbox: redeemed.entry.mailbox,
          scopes,
          revoked: false,
          clientId: redeemed.entry.clientId,
        };
        // As Entra does, a token carries only the scopes this request asked for; the consent covers the rest.
        send(res, 200, this.microsoftTokens(grant, form.get('scope')));
        return;
      }
      if (form.get('grant_type') === 'refresh_token') {
        const grant = this.refresh.get(form.get('refresh_token') ?? '');
        if (form.get('client_secret') !== this.microsoftClient.clientSecret) {
          send(res, 401, { error: 'invalid_client' });
          return;
        }
        if (!grant || grant.revoked) {
          refusal(50173);
          return;
        }
        const last = this.requests.at(-1);
        if (last) last.account = grant.mailbox.email;
        send(res, 200, this.microsoftTokens(grant, form.get('scope')));
        return;
      }
      send(res, 400, { error: 'unsupported_grant_type' });
      return;
    }
    send(res, 404, { error: 'not_found' });
  }

  private microsoftTokens(grant: Grant, requested: string | null = null) {
    const mb = grant.mailbox;
    const asked = (requested ?? '')
      .split(/\s+/)
      .map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//, '').toLowerCase());
    const scopes = requested ? grant.scopes.filter((s) => asked.includes(s.toLowerCase())) : grant.scopes;
    // Inherits from the grant, so a later revocation reaches this access token too.
    const narrowed =
      scopes.length === grant.scopes.length ? grant : (Object.create(grant, { scopes: { value: scopes } }) as Grant);
    const refreshToken = token('rt');
    // Each use returns a new refresh token (rotation); the old one stays valid for a while, as Microsoft's does.
    this.refresh.set(refreshToken, grant);
    const now = Math.floor(Date.now() / 1000);
    const idToken = [
      b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'simulated' })),
      b64url(
        JSON.stringify({
          aud: grant.clientId,
          iss: `${MS_LOGIN}/${mb.tenantId}/v2.0`,
          iat: now,
          nbf: now,
          exp: now + 3600,
          name: mb.displayName,
          oid: mb.objectId,
          preferred_username: mb.email,
          sub: `sub-${mb.objectId}`,
          tid: mb.tenantId,
          ver: '2.0',
        }),
      ),
      b64url('simulated-signature'),
    ].join('.');
    return {
      token_type: 'Bearer',
      scope: [...scopes, 'openid', 'profile', 'offline_access'].join(' '),
      expires_in: this.accessTokenSeconds,
      ext_expires_in: this.accessTokenSeconds,
      access_token: this.issue(narrowed),
      refresh_token: refreshToken,
      id_token: idToken,
      client_info: b64url(JSON.stringify({ uid: mb.objectId, utid: mb.tenantId })),
    };
  }

  // ----- Microsoft Graph --------------------------------------------------

  private graph(req: IncomingMessage, res: ServerResponse, url: URL, body = ''): void {
    const path = url.pathname.slice('/microsoft/graph/v1.0'.length);
    const grant = this.bearer(req, 'microsoft');
    this.requests.push({
      provider: 'microsoft',
      method: req.method ?? 'GET',
      path: `/graph${path}`,
      account: grant?.mailbox.email ?? null,
      query: url.search,
    });
    if (!grant) {
      send(res, 401, {
        error: { code: 'InvalidAuthenticationToken', message: 'Access token is empty or invalid.' },
      });
      return;
    }
    if (this.fault('microsoft', `/graph${path}`, res)) return;
    const mb = grant.mailbox;
    const prefer = String(req.headers.prefer ?? '');
    const immutable = /IdType="ImmutableId"/i.test(prefer);
    const pageSize = Number(/odata\.maxpagesize=(\d+)/.exec(prefer)?.[1] ?? '10');
    const idOf = (m: SimMessage) => (immutable ? m.id : `${m.folderId}~${m.id}`);
    if (path === '/me') {
      send(res, 200, {
        id: mb.objectId,
        mail: mb.email,
        userPrincipalName: mb.email,
        displayName: mb.displayName,
        proxyAddresses: [`SMTP:${mb.email}`, ...mb.aliases.map((a) => `smtp:${a}`)],
      });
      return;
    }
    if (path === '/me/sendMail' && req.method === 'POST') {
      this.graphSendMail(res, grant, body);
      return;
    }
    if (!grant.scopes.some((s) => s.toLowerCase() === 'mail.read')) {
      send(res, 403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } });
      return;
    }
    const sentSearch = /^\/me\/mailFolders\/sentitems\/messages$/.exec(path);
    if (sentSearch) {
      const wanted = /internetMessageId eq '([^']+)'/.exec(url.searchParams.get('$filter') ?? '')?.[1];
      const sentFolder = mb.folders.find((f) => f.wellKnown === 'sentitems')?.id;
      const found = [...mb.messages.values()].filter(
        (m) => !m.deleted && m.folderId === sentFolder && wanted !== undefined && m.messageIdHeader === wanted,
      );
      send(res, 200, {
        value: found.slice(0, 1).map((m) => ({
          id: idOf(m),
          conversationId: m.threadId,
          internetMessageId: m.messageIdHeader,
          toRecipients: m.to.map((a) => ({ emailAddress: { name: a.name ?? '', address: a.address } })),
        })),
      });
      return;
    }
    const folderView = (f: Folder) => ({
      id: f.id,
      displayName: f.name,
      childFolderCount: mb.folders.filter((c) => c.parentId === f.id).length,
    });
    if (path === '/me/mailFolders') {
      send(res, 200, { value: mb.folders.filter((f) => f.parentId === null).map(folderView) });
      return;
    }
    const children = /^\/me\/mailFolders\/([^/]+)\/childFolders$/.exec(path);
    if (children) {
      const parent = decodeURIComponent(children[1] ?? '');
      send(res, 200, { value: mb.folders.filter((f) => f.parentId === parent).map(folderView) });
      return;
    }
    const delta = /^\/me\/mailFolders\/([^/]+)\/messages\/delta$/.exec(path);
    if (delta) {
      this.graphDelta(res, url, mb, decodeURIComponent(delta[1] ?? ''), pageSize, idOf);
      return;
    }
    const folder = /^\/me\/mailFolders\/([^/]+)$/.exec(path);
    if (folder) {
      const key = decodeURIComponent(folder[1] ?? '');
      const f = mb.folders.find((x) => x.wellKnown === key || x.id === key);
      if (f) send(res, 200, folderView(f));
      else send(res, 404, { error: { code: 'ErrorFolderNotFound' } });
      return;
    }
    const message = /^\/me\/messages\/([^/]+)$/.exec(path);
    if (message) {
      const raw = decodeURIComponent(message[1] ?? '');
      const m = mb.messages.get(raw.includes('~') ? (raw.split('~')[1] ?? '') : raw);
      if (!m || m.deleted) {
        send(res, 404, { error: { code: 'ErrorItemNotFound' } });
        return;
      }
      const select = url.searchParams.get('$select') ?? '';
      const text = /outlook\.body-content-type="text"/i.test(prefer);
      const headers = [
        { name: 'Message-ID', value: m.messageIdHeader },
        ...(m.inReplyTo ? [{ name: 'In-Reply-To', value: m.inReplyTo }] : []),
        ...(m.references?.length ? [{ name: 'References', value: m.references.join(' ') }] : []),
        ...(m.headers ?? []),
      ];
      send(res, 200, {
        id: idOf(m),
        ...(select.includes('internetMessageHeaders') ? { internetMessageHeaders: headers } : {}),
        ...(select.includes('toRecipients')
          ? {
              toRecipients: m.to.map((a) => ({ emailAddress: { name: a.name ?? '', address: a.address } })),
              ccRecipients: m.cc.map((a) => ({ emailAddress: { name: a.name ?? '', address: a.address } })),
              internetMessageId: m.messageIdHeader,
            }
          : {}),
        // The message's own fields, when a request selects them (a retry reads one message again).
        ...(select.includes('conversationId')
          ? {
              conversationId: m.threadId,
              internetMessageId: m.messageIdHeader,
              subject: m.subject,
              from: { emailAddress: { name: m.from.name ?? '', address: m.from.address } },
              toRecipients: m.to.map((a) => ({ emailAddress: { name: a.name ?? '', address: a.address } })),
              ccRecipients: m.cc.map((a) => ({ emailAddress: { name: a.name ?? '', address: a.address } })),
              receivedDateTime: m.date.toISOString(),
              sentDateTime: m.date.toISOString(),
              isRead: !m.unread,
              isDraft: m.draft,
              lastModifiedDateTime: new Date(m.version).toISOString(),
              parentFolderId: m.folderId,
            }
          : {}),
        ...(select.includes('body')
          ? {
              body:
                text || m.html === undefined
                  ? { contentType: 'text', content: m.text ?? cleanBodyText(htmlToText(m.html ?? '')) }
                  : { contentType: 'html', content: m.html },
            }
          : {}),
      });
      return;
    }
    send(res, 404, { error: { code: 'ResourceNotFound' } });
  }

  private graphDelta(
    res: ServerResponse,
    url: URL,
    mb: SimMailbox,
    folderKey: string,
    pageSize: number,
    idOf: (m: SimMessage) => string,
  ): void {
    const folder = mb.folders.find((f) => f.id === folderKey || f.wellKnown === folderKey);
    if (!folder) {
      send(res, 404, { error: { code: 'ErrorFolderNotFound' } });
      return;
    }
    const base = `${this.url}/microsoft/graph/v1.0/me/mailFolders/${encodeURIComponent(folder.id)}/messages/delta`;
    const skip = url.searchParams.get('$skiptoken');
    const deltaToken = url.searchParams.get('$deltatoken');
    type State = { mode: 'initial' | 'delta'; since: number; offset: number; startSeq: number; filter: number };
    let st: State;
    if (skip || deltaToken) {
      st = JSON.parse(Buffer.from(skip ?? deltaToken ?? '', 'base64url').toString('utf8')) as State;
      const reset = mb.resetBefore.get(folder.id) ?? 0;
      if (st.startSeq < reset) {
        send(res, 410, {
          error: { code: 'SyncStateNotFound', message: 'The sync state generation is not found.' },
        });
        return;
      }
      if (deltaToken) st = { mode: 'delta', since: st.startSeq, offset: 0, startSeq: mb.seq, filter: st.filter };
    } else {
      const filter = /receivedDateTime ge (\S+)/.exec(url.searchParams.get('$filter') ?? '')?.[1];
      st = { mode: 'initial', since: 0, offset: 0, startSeq: mb.seq, filter: filter ? Date.parse(filter) : 0 };
    }
    const view = (m: SimMessage) => ({
      '@odata.type': '#microsoft.graph.message',
      id: idOf(m),
      conversationId: m.threadId,
      internetMessageId: m.messageIdHeader,
      subject: m.subject,
      from: { emailAddress: { name: m.from.name ?? '', address: m.from.address } },
      toRecipients: m.to.map((a) => ({ emailAddress: { name: a.name ?? '', address: a.address } })),
      ccRecipients: m.cc.map((a) => ({ emailAddress: { name: a.name ?? '', address: a.address } })),
      receivedDateTime: m.date.toISOString(),
      sentDateTime: m.date.toISOString(),
      isRead: !m.unread,
      isDraft: m.draft,
      lastModifiedDateTime: new Date(m.version).toISOString(),
      parentFolderId: m.folderId,
    });
    let items: unknown[];
    if (st.mode === 'initial') {
      items = [...mb.messages.values()]
        .filter((m) => m.folderId === folder.id && !m.deleted && m.date.getTime() >= st.filter)
        .sort((a, b) => b.date.getTime() - a.date.getTime())
        .map(view);
    } else {
      const latest = new Map<string, Change>();
      for (const c of mb.changes)
        if (c.folderId === folder.id && c.seq > st.since && c.seq <= st.startSeq) latest.set(c.messageId, c);
      items = [...latest.values()].map((c) => {
        const m = mb.messages.get(c.messageId);
        if (!m || c.kind === 'remove' || m.folderId !== folder.id || m.deleted) {
          return {
            '@odata.type': '#microsoft.graph.message',
            id: m ? idOf({ ...m, folderId: folder.id }) : c.messageId,
            '@removed': { reason: m?.deleted ? 'deleted' : 'changed' },
          };
        }
        return view(m);
      });
    }
    const page = items.slice(st.offset, st.offset + pageSize);
    const more = st.offset + pageSize < items.length;
    const next = (s: State) => b64url(JSON.stringify(s));
    send(res, 200, {
      '@odata.context': `${this.url}/microsoft/graph/v1.0/$metadata#Collection(message)`,
      value: page,
      ...(more
        ? { '@odata.nextLink': `${base}?$skiptoken=${next({ ...st, offset: st.offset + pageSize })}` }
        : {
            '@odata.deltaLink': `${base}?$deltatoken=${next({ mode: 'delta', since: st.startSeq, offset: 0, startSeq: st.startSeq, filter: st.filter })}`,
          }),
    });
  }
}

/**
 * Nine synthetic mailboxes on three reserved domains (1.01, 1.02): three
 * Google Workspace mailboxes on alpha.test and beta.test each, three
 * Microsoft 365 mailboxes on gamma.test.
 */
export const NINE_MAILBOXES: { provider: SimProvider; email: string }[] = [
  ...['ana', 'ben', 'cy'].map((n) => ({ provider: 'google' as const, email: `${n}@alpha.test` })),
  ...['dee', 'eli', 'fay'].map((n) => ({ provider: 'google' as const, email: `${n}@beta.test` })),
  ...['gus', 'hal', 'ivy'].map((n) => ({ provider: 'microsoft' as const, email: `${n}@gamma.test` })),
];
