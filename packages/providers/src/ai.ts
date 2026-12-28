import { createHmac, randomInt } from 'node:crypto';
import {
  REPLY_LABEL_TEXT,
  suggestLabelLocally,
  type DraftRequest,
  type LabelRequest,
  WEBSITE_LINK_PLACEHOLDER,
} from '@coldoutbox/core';

/**
 * AI text providers (S07, KEY). Two adapters behind one small interface:
 *
 * - simulated: a deterministic local writer for demonstrations and tests. It
 *   uses the same structured request (allowed facts, approved research,
 *   samples) and makes no network call and no charge.
 * - wiro: Wiro's run API with the workspace's own key (signature
 *   authentication: HMAC-SHA256 of secret + nonce, keyed with the API key).
 *   A run returns a task ID; the result is read with Task/Detail. Wiro
 *   documents that a timed-out call can continue, so an unclear submission is
 *   reported as unknown and never repeated.
 *
 * Library retries are not used. Errors leave an adapter only as a fixed code;
 * the provider's text, the prompt and the key never do.
 */

export type AiRefusal = 'auth_failed' | 'rate_limited' | 'insufficient_balance' | 'provider_error';

export type AiSubmitResult =
  | { kind: 'completed'; text: string; providerTaskId: string | null; costUsd: string | null }
  | { kind: 'submitted'; providerTaskId: string }
  | { kind: 'refused'; code: AiRefusal }
  | { kind: 'unknown' };

export type AiPollResult =
  | { kind: 'running' }
  | { kind: 'completed'; text: string; costUsd: string | null }
  | { kind: 'failed'; code: AiRefusal }
  | { kind: 'unknown' };

export interface AiTextRequest {
  prompt: string;
  draft?: DraftRequest;
  label?: LabelRequest;
}

export interface AiTextProvider {
  readonly name: 'simulated' | 'wiro';
  /** True when a request leaves this server. */
  readonly external: boolean;
  submit(request: AiTextRequest, signal?: AbortSignal): Promise<AiSubmitResult>;
  poll(providerTaskId: string, signal?: AbortSignal): Promise<AiPollResult>;
}

// ---------------------------------------------------------------------------
// Simulated
// ---------------------------------------------------------------------------

const firstSentence = (text: string): string => {
  const t = text.trim().replace(/\s+/g, ' ');
  const m = /^(.{20,240}?[.!?])(\s|$)/.exec(t);
  return (m?.[1] ?? t.slice(0, 200)).trim();
};

const lowerFirst = (s: string) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);

/** The local writer: short, plain, and built only from what the request contains. */
export function simulatedDraft(r: DraftRequest): { subject: string; body: string } {
  const field = (key: string) => r.recipient.find((f) => f.key === key)?.value ?? null;
  const name = field('first_name');
  const company = field('company');
  const greeting = name ? `Hi ${name},` : 'Hello,';
  const purpose = r.purpose.trim().replace(/[.!?]+$/, '');
  const lines: string[] = [greeting, ''];
  if (r.step === 'initial') {
    if (purpose) lines.push(`I’m getting in touch because ${lowerFirst(purpose)}.`);
    const fact = r.facts[0];
    if (fact) {
      const host = (() => {
        try {
          return new URL(fact.sourceUrl).hostname;
        } catch {
          return 'your website';
        }
      })();
      lines.push('', `I read on ${host}: “${fact.text}”`);
    }
    if (r.brief.trim()) lines.push('', firstSentence(r.brief));
    // The campaign's website attribution: the placeholder once, filled with the sending mailbox's link later.
    if (r.websiteLink) lines.push('', `My work: ${WEBSITE_LINK_PLACEHOLDER}`);
    lines.push(
      '',
      company ? `Would a short conversation about ${company} be useful?` : 'Would a short conversation be useful?',
    );
  } else if (r.step === 'follow_up_1') {
    lines.push(
      `I wanted to follow up on my earlier note${purpose ? ` about ${lowerFirst(purpose)}` : ''}, in case it got buried.`,
      '',
      'If now is not a good time, no problem at all.',
    );
  } else {
    lines.push(
      'This is my last note on this. If it ever becomes relevant, I’m happy to pick it up.',
      '',
      'Thank you for your time.',
    );
  }
  const subject =
    r.step === 'initial'
      ? (company
          ? `${purpose ? purpose.slice(0, 60) : 'A short question'} · ${company}`
          : purpose.slice(0, 80) || 'A short question'
        ).slice(0, 200)
      : '';
  return { subject, body: lines.join('\n').trim() };
}

export function simulatedAi(options: { costUsd?: string } = {}): AiTextProvider {
  const cost = options.costUsd ?? '0';
  return {
    name: 'simulated',
    external: false,
    submit(request) {
      if (request.draft) {
        const d = simulatedDraft(request.draft);
        return Promise.resolve({ kind: 'completed', text: JSON.stringify(d), providerTaskId: null, costUsd: cost });
      }
      if (request.label) {
        const label = suggestLabelLocally(request.label);
        return Promise.resolve({
          kind: 'completed',
          text: JSON.stringify({ label, why: REPLY_LABEL_TEXT[label].label }),
          providerTaskId: null,
          costUsd: '0',
        });
      }
      return Promise.resolve({ kind: 'refused', code: 'provider_error' });
    },
    poll() {
      return Promise.resolve({ kind: 'unknown' });
    },
  };
}

// ---------------------------------------------------------------------------
// Wiro
// ---------------------------------------------------------------------------

export interface WiroCredential {
  apiKey: string;
  apiSecret: string | null;
}

export interface WiroOptions {
  credential: WiroCredential;
  model: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

function wiroHeaders(c: WiroCredential): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-api-key': c.apiKey };
  if (c.apiSecret) {
    const nonce = String(Math.floor(Date.now() / 1000)) + String(randomInt(1000, 9999));
    headers['x-nonce'] = nonce;
    headers['x-signature'] = createHmac('sha256', c.apiKey).update(`${c.apiSecret}${nonce}`).digest('hex');
  }
  return headers;
}

function refusalFor(status: number, body: unknown): AiRefusal {
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 429) return 'rate_limited';
  const text = JSON.stringify(body ?? '').toLowerCase();
  if (text.includes('balance') || text.includes('insufficient') || status === 402) return 'insufficient_balance';
  return 'provider_error';
}

interface WiroTask {
  status?: string;
  pexit?: string;
  debugoutput?: string;
  totalcost?: string;
  outputs?: { content?: { raw?: string; segments?: { type?: string; text?: string }[] } }[];
}

function textOf(task: WiroTask): string {
  for (const o of task.outputs ?? []) {
    const segments = o.content?.segments?.filter((s) => s.type === 'answer' && typeof s.text === 'string') ?? [];
    if (segments.length > 0) return segments.map((s) => s.text ?? '').join('');
    if (typeof o.content?.raw === 'string') return o.content.raw;
  }
  return typeof task.debugoutput === 'string' ? task.debugoutput : '';
}

const COST = /^\d{1,6}(\.\d{1,12})?$/;

export function wiroAi(options: WiroOptions): AiTextProvider {
  const base = (options.baseUrl ?? 'https://api.wiro.ai').replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 20_000;
  const call = options.fetch ?? fetch;
  const post = async (path: string, body: unknown, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return call(`${base}/v1/${path}`, {
      method: 'POST',
      headers: wiroHeaders(options.credential),
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    });
  };
  return {
    name: 'wiro',
    external: true,
    async submit(request, signal) {
      let response: Response;
      try {
        response = await post(`Run/${options.model}`, { prompt: request.prompt }, signal);
      } catch {
        // The request may have reached Wiro and may still run. Never resubmit.
        return { kind: 'unknown' };
      }
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        // A server error after the request arrived is unclear: it may have started a task.
        if (response.status >= 500) return { kind: 'unknown' };
        return { kind: 'refused', code: refusalFor(response.status, body) };
      }
      const o = (body ?? {}) as { result?: boolean; taskid?: string | number; errors?: unknown };
      if (o.result === false) return { kind: 'refused', code: refusalFor(400, o.errors) };
      const id = o.taskid === undefined ? '' : String(o.taskid);
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return { kind: 'unknown' };
      return { kind: 'submitted', providerTaskId: id };
    },
    async poll(providerTaskId, signal) {
      let response: Response;
      try {
        response = await post('Task/Detail', { taskid: providerTaskId }, signal);
      } catch {
        return { kind: 'unknown' };
      }
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) return { kind: 'failed', code: 'auth_failed' };
        return { kind: 'unknown' };
      }
      const task = ((body as { tasklist?: WiroTask[] } | null)?.tasklist ?? [])[0];
      if (!task) return { kind: 'unknown' };
      if (task.status === 'task_cancel') return { kind: 'failed', code: 'provider_error' };
      if (task.status !== 'task_postprocess_end') return { kind: 'running' };
      if (task.pexit !== '0') return { kind: 'failed', code: 'provider_error' };
      const cost = typeof task.totalcost === 'string' && COST.test(task.totalcost) ? task.totalcost : null;
      return { kind: 'completed', text: textOf(task).slice(0, 40_000), costUsd: cost };
    },
  };
}

/** Parse a saved key. Accepts "apiKey" or "apiKey:apiSecret" for signature authentication. */
export function parseWiroCredential(raw: string): WiroCredential | null {
  const v = raw.trim();
  const [key, secret] = v.split(':', 2);
  if (!key || !/^[A-Za-z0-9_-]{8,200}$/.test(key)) return null;
  if (secret !== undefined && !/^[A-Za-z0-9_-]{8,200}$/.test(secret)) return null;
  return { apiKey: key, apiSecret: secret ?? null };
}
