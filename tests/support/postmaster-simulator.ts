import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { POSTMASTER_METRICS, addDays, dayRange, utcDay } from '@coldoutbox/core';
import { SIMULATED_POSTMASTER_CLIENT } from '@coldoutbox/runtime';

/**
 * A local double of the parts of Google that Postmaster Tools uses: the OAuth
 * consent screen, token and revocation endpoints, and the Postmaster Tools
 * API v2 `domains.domainStats.query` with Google's documented request and
 * response shapes (developers.google.com/workspace/gmail/postmaster). No real
 * Google account is involved and nothing leaves the machine.
 *
 * It checks what Google checks: client credentials, redirect URI, single-use
 * codes, PKCE (S256), the granted scope, the account's access to a domain,
 * the date range and page tokens. Statistics exist only for the days a test
 * or the demonstration put in, so gaps stay gaps. Faults (rate limits,
 * outages, malformed answers, refused breakdowns) are injected per test or
 * through the control endpoints for manual testing.
 */

export const SIM_TRAFFIC_SCOPE = 'https://www.googleapis.com/auth/postmaster.traffic.readonly';
const SIM_EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';

/** A value as Google would send it: a number, or a raw StatisticValue object (for malformed-answer tests). */
export type SimValue = number | Record<string, unknown>;

export interface SimAccount {
  email: string;
  subject: string;
  /** Domains this account verified or was given access to in Postmaster Tools. */
  domains: Set<string>;
}

export interface SimConsentChoice {
  account: string;
  deny?: boolean;
  /** Untick the statistics permission on the consent screen. */
  withoutStatistics?: boolean;
}

export interface SimFault {
  /** Path pattern of the request to fail, for example /domainStats:query/ or /token/. */
  pattern: RegExp;
  status: number;
  body?: unknown;
  /** Raw text instead of JSON, for a malformed answer. */
  raw?: string;
  retryAfter?: number;
  times: number;
  /** Only requests whose metric definitions use this standard metric filter (breakdown tests). */
  onlyFilter?: RegExp;
}

interface Grant {
  account: SimAccount;
  scopes: string[];
  revoked: boolean;
}

interface Code {
  grant: Grant;
  clientId: string;
  redirectUri: string;
  challenge: string;
  used: boolean;
  expires: number;
}

export interface SimLogEntry {
  method: string;
  path: string;
  account: string | null;
  body?: unknown;
}

const token = (prefix: string) => `${prefix}_${randomBytes(18).toString('base64url')}`;
const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const html = typeof body === 'string';
  res.writeHead(status, {
    'content-type': html ? 'text/html; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(html ? body : JSON.stringify(body));
}

/** An unsigned ID token: ColdOutbox reads it from the token endpoint over TLS and checks its claims only. */
function idToken(account: SimAccount, clientId: string): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return [
    part({ alg: 'RS256', kid: 'simulated', typ: 'JWT' }),
    part({
      iss: 'https://accounts.google.com',
      aud: clientId,
      sub: account.subject,
      email: account.email,
      email_verified: true,
      iat: now,
      exp: now + 3600,
    }),
    'simulated-signature',
  ].join('.');
}

const googleError = (code: number, status: string, reason?: string) => ({
  error: {
    code,
    message: `Simulated ${status}`,
    status,
    ...(reason ? { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason }] } : {}),
  },
});

export class PostmasterSimulator {
  readonly accounts = new Map<string, SimAccount>();
  /** domain → metric key → day → value. Days or metrics not present are not returned, as Google does. */
  readonly stats = new Map<string, Map<string, Map<string, SimValue>>>();
  readonly log: SimLogEntry[] = [];
  readonly faults: SimFault[] = [];
  nextConsent: SimConsentChoice | null = null;
  client = SIMULATED_POSTMASTER_CLIENT;
  private readonly codes = new Map<string, Code>();
  private readonly refresh = new Map<string, Grant>();
  private readonly access = new Map<string, Grant>();
  private server: Server | null = null;
  url = '';

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) send(res, 500, googleError(500, 'INTERNAL'));
        else res.end();
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(port, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.server) resolve();
      else {
        this.server.closeAllConnections();
        this.server.close(() => {
          resolve();
        });
      }
    });
  }

  addAccount(email: string, domains: string[] = []): SimAccount {
    const account: SimAccount = {
      email: email.toLowerCase(),
      subject: String(100_000_000_000 + this.accounts.size + 1),
      domains: new Set(domains),
    };
    this.accounts.set(account.email, account);
    return account;
  }

  /** Put daily values in for a domain. A value of null removes that day for that metric. */
  setStats(domain: string, metric: string, values: Record<string, SimValue | null>): void {
    const byMetric = this.stats.get(domain) ?? new Map<string, Map<string, SimValue>>();
    this.stats.set(domain, byMetric);
    const days = byMetric.get(metric) ?? new Map<string, SimValue>();
    byMetric.set(metric, days);
    for (const [day, v] of Object.entries(values)) {
      if (v === null) days.delete(day);
      else days.set(day, v);
    }
  }

  clearStats(domain: string): void {
    this.stats.delete(domain);
  }

  /**
   * A believable history for demonstrations: the given days back from
   * yesterday, with low-volume gaps every few days, one day of exact zeros and
   * one day where only the spam rate was published.
   */
  demoStats(domain: string, days = 120, seed = 7): void {
    const to = addDays(utcDay(new Date()), -1);
    let n = seed;
    const rand = () => {
      n = (n * 1_103_515_245 + 12_345) % 2_147_483_648;
      return n / 2_147_483_648;
    };
    dayRange(addDays(to, -(days - 1)), to).forEach((day, i) => {
      if (i % 9 === 4 || i % 23 === 11) return; // too little mail that day: nothing published
      const zero = i % 31 === 17;
      const spam = zero ? 0 : Math.round((0.0004 + rand() * 0.0022) * 100_000) / 100_000;
      this.setStats(domain, 'spam_rate', { [day]: spam });
      if (i % 29 === 20) return; // partial day: the delivery errors were not published
      const reject = zero ? 0 : Math.round(rand() * 0.006 * 100_000) / 100_000;
      const temp = zero ? 0 : Math.round(rand() * 0.004 * 100_000) / 100_000;
      this.setStats(domain, 'delivery_error_rate', { [day]: Math.round((reject + temp) * 100_000) / 100_000 });
      this.setStats(domain, 'reject_rate', { [day]: reject });
      this.setStats(domain, 'temp_fail_rate', { [day]: temp });
      this.setStats(domain, 'delivery_error_count', { [day]: zero ? 0 : Math.round(rand() * 40) });
      this.setStats(domain, 'reject_rate__low_ip_reputation', { [day]: Math.round(reject * 0.6 * 100_000) / 100_000 });
      this.setStats(domain, 'reject_rate__spammy_content', { [day]: Math.round(reject * 0.4 * 100_000) / 100_000 });
      this.setStats(domain, 'temp_fail_rate__anomalous_traffic_pattern', { [day]: temp });
    });
  }

  /** Fail the next `times` requests whose path matches. */
  fail(fault: Omit<SimFault, 'times'> & { times?: number }): void {
    this.faults.push({ times: 1, ...fault });
  }

  revoke(email: string): void {
    for (const g of [...this.refresh.values(), ...this.access.values()])
      if (g.account.email === email.toLowerCase()) g.revoked = true;
  }

  isRevoked(email: string): boolean {
    const grants = [...this.refresh.values()].filter((g) => g.account.email === email.toLowerCase());
    return grants.length > 0 && grants.every((g) => g.revoked);
  }

  queries(account?: string): SimLogEntry[] {
    return this.log.filter((l) => l.path.endsWith(':query') && (account === undefined || l.account === account));
  }

  // ---------------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const path = url.pathname;
    if (path === '/o/oauth2/v2/auth' && req.method === 'GET') {
      this.log.push({ method: 'GET', path, account: null, body: Object.fromEntries(url.searchParams) });
      this.consentPage(res, url.searchParams);
      return;
    }
    if (path === '/consent' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      this.answerConsent(res, form, {
        account: form.get('account') ?? '',
        deny: form.get('deny') === '1',
        withoutStatistics: form.get('statistics') !== '1',
      });
      return;
    }
    if (path === '/token' && req.method === 'POST') {
      await this.tokenEndpoint(req, res);
      return;
    }
    if (path === '/revoke' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      const value = url.searchParams.get('token') ?? form.get('token') ?? '';
      const grant = this.refresh.get(value) ?? this.access.get(value);
      this.log.push({ method: 'POST', path, account: grant?.account.email ?? null });
      if (!grant) {
        send(res, 400, { error: 'invalid_token' });
        return;
      }
      this.revoke(grant.account.email);
      send(res, 200, {});
      return;
    }
    const query = /^\/v2\/domains\/([^/]+)\/domainStats:query$/.exec(path);
    if (query && req.method === 'POST') {
      await this.queryEndpoint(req, res, decodeURIComponent(query[1] ?? ''));
      return;
    }
    if (path.startsWith('/__control/') && req.method === 'POST') {
      await this.control(req, res, path);
      return;
    }
    send(res, 404, googleError(404, 'NOT_FOUND'));
  }

  private fault(path: string, res: ServerResponse, body?: unknown): boolean {
    const filters = JSON.stringify(body ?? '');
    const i = this.faults.findIndex(
      (f) => f.times > 0 && f.pattern.test(path) && (!f.onlyFilter || f.onlyFilter.test(filters)),
    );
    const f = this.faults[i];
    if (!f) return false;
    f.times -= 1;
    if (f.times <= 0) this.faults.splice(i, 1);
    const headers: Record<string, string> = f.retryAfter ? { 'retry-after': String(f.retryAfter) } : {};
    if (f.raw !== undefined) {
      res.writeHead(f.status, { 'content-type': 'application/json', ...headers });
      res.end(f.raw);
    } else send(res, f.status, f.body ?? googleError(f.status, f.status >= 500 ? 'UNAVAILABLE' : 'ERROR'), headers);
    return true;
  }

  private consentPage(res: ServerResponse, params: URLSearchParams): void {
    const choice = this.nextConsent;
    if (choice) {
      this.nextConsent = null;
      this.answerConsent(res, params, choice);
      return;
    }
    const hidden = [...params.entries()]
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
      .join('');
    const accounts = [...this.accounts.values()];
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Simulated Google consent</title>
<style>body{font:16px system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem;margin:.25rem 0;display:block}fieldset{margin:1rem 0}</style></head>
<body><main><h1>Simulated Google consent</h1><p>This is ColdOutbox's local Postmaster Tools double. No real Google account is used.</p>
<form method="post" action="/consent">${hidden}
<fieldset><legend>Permissions requested by ColdOutbox</legend><label><input type="checkbox" name="statistics" value="1" checked> Get email traffic metrics for the domains you have registered with Postmaster Tools</label></fieldset>
<fieldset><legend>Choose an account</legend>${accounts
      .map((a) => `<button type="submit" name="account" value="${esc(a.email)}">Continue as ${esc(a.email)}</button>`)
      .join('')}</fieldset>
<button type="submit" name="deny" value="1">Cancel</button></form></main></body></html>`;
    send(res, 200, html);
  }

  private answerConsent(res: ServerResponse, params: URLSearchParams, choice: SimConsentChoice) {
    const redirectUri = params.get('redirect_uri') ?? '';
    const target = new URL(redirectUri);
    target.searchParams.set('state', params.get('state') ?? '');
    const account = this.accounts.get(choice.account.toLowerCase());
    if (choice.deny || !account) {
      target.searchParams.set('error', 'access_denied');
      res.writeHead(302, { location: target.toString() });
      res.end();
      return;
    }
    const requested = (params.get('scope') ?? '').split(/\s+/).filter(Boolean);
    const scopes = requested
      .filter((s) => !(choice.withoutStatistics && s === SIM_TRAFFIC_SCOPE))
      .map((s) => (s === 'email' ? SIM_EMAIL_SCOPE : s));
    const code = token('code');
    this.codes.set(code, {
      grant: { account, scopes, revoked: false },
      clientId: params.get('client_id') ?? '',
      redirectUri,
      challenge: params.get('code_challenge_method') === 'S256' ? (params.get('code_challenge') ?? '') : '',
      used: false,
      expires: Date.now() + 60_000,
    });
    target.searchParams.set('code', code);
    target.searchParams.set('scope', scopes.join(' '));
    res.writeHead(302, { location: target.toString() });
    res.end();
  }

  private async tokenEndpoint(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = new URLSearchParams(await readBody(req));
    this.log.push({ method: 'POST', path: '/token', account: null, body: { grant_type: form.get('grant_type') } });
    if (this.fault('/token', res)) return;
    if (form.get('client_id') !== this.client.clientId || form.get('client_secret') !== this.client.clientSecret) {
      send(res, 401, { error: 'invalid_client' });
      return;
    }
    if (form.get('grant_type') === 'authorization_code') {
      const entry = this.codes.get(form.get('code') ?? '');
      if (!entry || entry.used || entry.expires < Date.now()) {
        send(res, 400, { error: 'invalid_grant' });
        return;
      }
      entry.used = true;
      if (
        entry.redirectUri !== form.get('redirect_uri') ||
        !entry.challenge ||
        s256(form.get('code_verifier') ?? '') !== entry.challenge ||
        entry.clientId !== this.client.clientId
      ) {
        send(res, 400, { error: 'invalid_grant' });
        return;
      }
      const refreshToken = token('rt');
      const accessToken = token('at');
      this.refresh.set(refreshToken, entry.grant);
      this.access.set(accessToken, entry.grant);
      send(res, 200, {
        access_token: accessToken,
        expires_in: 3599,
        refresh_token: refreshToken,
        scope: entry.grant.scopes.join(' '),
        token_type: 'Bearer',
        ...(entry.grant.scopes.includes('openid')
          ? { id_token: idToken(entry.grant.account, this.client.clientId) }
          : {}),
      });
      return;
    }
    if (form.get('grant_type') === 'refresh_token') {
      const grant = this.refresh.get(form.get('refresh_token') ?? '');
      if (!grant || grant.revoked) {
        send(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        return;
      }
      const accessToken = token('at');
      this.access.set(accessToken, grant);
      const last = this.log.at(-1);
      if (last) last.account = grant.account.email;
      send(res, 200, {
        access_token: accessToken,
        expires_in: 3599,
        scope: grant.scopes.join(' '),
        token_type: 'Bearer',
      });
      return;
    }
    send(res, 400, { error: 'unsupported_grant_type' });
  }

  private async queryEndpoint(req: IncomingMessage, res: ServerResponse, domain: string): Promise<void> {
    const raw = await readBody(req);
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const grant = auth ? this.access.get(auth[1] ?? '') : undefined;
    let body: {
      metricDefinitions?: { name?: string; baseMetric?: { standardMetric?: string }; filter?: string }[];
      timeQuery?: { dateRanges?: { dateRanges?: { start?: SimDate; end?: SimDate }[] } };
      pageSize?: number;
      pageToken?: string;
      aggregationGranularity?: string;
    } = {};
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      // Answered as a bad request below.
    }
    const path = `/v2/domains/${domain}/domainStats:query`;
    this.log.push({ method: 'POST', path, account: grant?.account.email ?? null, body });
    if (!grant || grant.revoked) {
      send(res, 401, googleError(401, 'UNAUTHENTICATED'));
      return;
    }
    if (this.fault(path, res, body.metricDefinitions)) return;
    if (!grant.scopes.includes(SIM_TRAFFIC_SCOPE)) {
      send(res, 403, googleError(403, 'PERMISSION_DENIED', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'));
      return;
    }
    if (!grant.account.domains.has(domain)) {
      send(res, 403, googleError(403, 'PERMISSION_DENIED'));
      return;
    }
    const range = body.timeQuery?.dateRanges?.dateRanges?.[0];
    const from = simDay(range?.start);
    const to = simDay(range?.end);
    const defs = body.metricDefinitions ?? [];
    if (!from || !to || from > to || defs.length === 0 || (body.aggregationGranularity ?? 'DAILY') !== 'DAILY') {
      send(res, 400, googleError(400, 'INVALID_ARGUMENT'));
      return;
    }
    // Each requested definition is matched by Google's standard metric and filter, not by its custom name.
    const wanted: { name: string; key: string }[] = [];
    for (const d of defs) {
      const known = POSTMASTER_METRICS.find(
        (m) => m.standardMetric === d.baseMetric?.standardMetric && (m.filter ?? '') === (d.filter ?? ''),
      );
      if (!known || !d.name) {
        send(res, 400, googleError(400, 'INVALID_ARGUMENT'));
        return;
      }
      wanted.push({ name: d.name, key: known.key });
    }
    const byMetric = this.stats.get(domain);
    const all: unknown[] = [];
    for (const day of dayRange(from, to)) {
      for (const w of wanted) {
        const v = byMetric?.get(w.key)?.get(day);
        if (v === undefined) continue;
        const [year, month, d] = day.split('-').map(Number);
        all.push({
          name: `domains/${domain}/domainStats/${randomBytes(6).toString('hex')}`,
          metric: w.name,
          date: { year, month, day: d },
          value: typeof v === 'number' ? (w.key.includes('count') ? { intValue: String(v) } : { doubleValue: v }) : v,
        });
      }
    }
    const size = Math.min(200, Math.max(1, body.pageSize ?? 10));
    const start = body.pageToken ? Number(Buffer.from(body.pageToken, 'base64url').toString('utf8')) : 0;
    if (!Number.isInteger(start) || start < 0 || start > all.length) {
      send(res, 400, googleError(400, 'INVALID_ARGUMENT'));
      return;
    }
    const page = all.slice(start, start + size);
    const next = start + size < all.length ? Buffer.from(String(start + size)).toString('base64url') : '';
    send(res, 200, { ...(page.length > 0 ? { domainStats: page } : {}), ...(next ? { nextPageToken: next } : {}) });
  }

  private async control(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
    const str = (k: string) => (typeof body[k] === 'string' ? body[k] : '');
    switch (path) {
      case '/__control/revoke':
        this.revoke(str('email'));
        break;
      case '/__control/access': {
        const account = this.accounts.get(str('email').toLowerCase());
        if (account) {
          if (body.granted === false) account.domains.delete(str('domain'));
          else account.domains.add(str('domain'));
        }
        break;
      }
      case '/__control/fail':
        this.fail({
          pattern: /domainStats:query/,
          status: typeof body.status === 'number' ? body.status : 503,
          times: typeof body.times === 'number' ? body.times : 1,
          ...(typeof body.retryAfter === 'number' ? { retryAfter: body.retryAfter } : {}),
        });
        break;
      case '/__control/account':
        this.addAccount(str('email'), Array.isArray(body.domains) ? body.domains.map(String) : []);
        break;
      case '/__control/demo':
        this.demoStats(str('domain'), typeof body.days === 'number' ? body.days : 120);
        break;
      case '/__control/clear':
        this.clearStats(str('domain'));
        break;
      default:
        send(res, 404, { error: 'unknown control' });
        return;
    }
    send(res, 200, { ok: true });
  }
}

interface SimDate {
  year?: number;
  month?: number;
  day?: number;
}

function simDay(d: SimDate | undefined): string | null {
  if (!d || typeof d.year !== 'number' || typeof d.month !== 'number' || typeof d.day !== 'number') return null;
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}
