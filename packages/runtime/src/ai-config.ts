import { z } from 'zod';
import { booleanFlag, type AppEnv } from './config.ts';
import { createKeyring, keyringProblems, type Keyring } from './sealed.ts';
import {
  hostedConfigProblems,
  hostedEnvShape,
  hostedSettings,
  type HostedAiEnv,
  type HostedAiSettings,
} from './hosted-config.ts';

/**
 * Optional AI and company research settings (S07), shared by the API and the
 * worker. Everything is off unless configured, and the manual path never
 * needs any of it.
 *
 * AI_DRAFTS
 * - off: no AI. Manual writing, pasted text, approvals and simulation work.
 * - simulated: a local writer on this server (no network call, no key, no
 *   cost) for demonstrations and tests. Refused in production.
 * - live: a workspace owner may save the workspace's own Wiro key; requests
 *   go to Wiro with that key only. Needs WIRO_MODEL and the external sealing
 *   keys (MAILBOX_TOKEN_KEYS and MAILBOX_TOKEN_KEY_ID). The hosted trial and
 *   purchased units (S08) are configured separately in hosted-config.ts.
 *
 * AI_EXTERNAL_MAILBOX_CONTENT (default false): whether reply text may be
 * sent to an external model for a label suggestion. Google treats mailbox
 * content as restricted data; keep this false until the processing path,
 * consent and provider terms are cleared. The local simulation never sends
 * anything anywhere and is not affected.
 *
 * COMPANY_RESEARCH
 * - off: research is unavailable and drafts never claim company facts.
 * - simulated: only reserved example domains are "read", from fixed pages.
 *   Refused in production.
 * - live: the worker reads public https pages a person named, with private,
 *   internal and metadata addresses refused on every redirect.
 */

export const AI_MODES = ['off', 'simulated', 'live'] as const;
export type AiMode = (typeof AI_MODES)[number];
export const RESEARCH_MODES = ['off', 'simulated', 'live'] as const;
export type ResearchMode = (typeof RESEARCH_MODES)[number];

const WIRO_MODEL = /^[a-z0-9][a-z0-9_.-]{0,60}\/[a-z0-9][a-z0-9_.-]{0,60}$/i;

export const aiEnvShape = {
  AI_DRAFTS: z.enum(AI_MODES).default('off'),
  /** The Wiro model to run, as owner-slug/model-slug. Required with AI_DRAFTS=live. */
  WIRO_MODEL: z.string().trim().optional(),
  /** Wiro's API origin. Only for tests against a local double; defaults to https://api.wiro.ai. */
  WIRO_API_BASE: z.string().trim().optional(),
  AI_EXTERNAL_MAILBOX_CONTENT: booleanFlag(false),
  COMPANY_RESEARCH: z.enum(RESEARCH_MODES).default('off'),
  /** S08: the hosted trial, purchased units and the operator's hosted budget. See hosted-config.ts. */
  ...hostedEnvShape,
};

interface AiEnv extends HostedAiEnv {
  AI_DRAFTS: AiMode;
  WIRO_MODEL?: string | undefined;
  WIRO_API_BASE?: string | undefined;
  AI_EXTERNAL_MAILBOX_CONTENT: boolean;
  COMPANY_RESEARCH: ResearchMode;
  MAILBOX_TOKEN_KEYS?: string | undefined;
  MAILBOX_TOKEN_KEY_ID?: string | undefined;
}

export function aiConfigProblems(c: AiEnv, appEnv: AppEnv): string[] {
  const problems: string[] = hostedConfigProblems(c, appEnv);
  if (c.AI_DRAFTS === 'simulated' && appEnv === 'production')
    problems.push('AI_DRAFTS: the simulated AI writer is refused in production');
  if (c.COMPANY_RESEARCH === 'simulated' && appEnv === 'production')
    problems.push('COMPANY_RESEARCH: simulated research is refused in production');
  if (c.AI_DRAFTS === 'live') {
    if (!c.WIRO_MODEL || !WIRO_MODEL.test(c.WIRO_MODEL))
      problems.push('WIRO_MODEL: AI_DRAFTS=live needs the Wiro model as owner-slug/model-slug');
    problems.push(
      ...keyringProblems(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID).map(
        (p) => `${p} (AI_DRAFTS=live seals each workspace's own provider key with these keys)`,
      ),
    );
  }
  if (c.WIRO_API_BASE !== undefined) {
    let ok: boolean;
    try {
      const u = new URL(c.WIRO_API_BASE);
      ok =
        u.protocol === 'https:' ||
        (appEnv !== 'production' && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname));
    } catch {
      ok = false;
    }
    if (!ok) problems.push('WIRO_API_BASE: must be an https URL (or a loopback http URL outside production)');
  }
  return problems;
}

export interface AiSettings {
  mode: AiMode;
  model: string | null;
  apiBase: string;
  keyring: Keyring | null;
  externalMailboxContent: boolean;
  research: ResearchMode;
  /** S08: hosted drafting (trial and purchased units) and its budget. */
  hosted: HostedAiSettings;
}

/** Settings from validated configuration. Call only after aiConfigProblems() returned nothing. */
export function aiSettings(c: AiEnv): AiSettings {
  const live = c.AI_DRAFTS === 'live' && c.MAILBOX_TOKEN_KEYS && c.MAILBOX_TOKEN_KEY_ID;
  return {
    mode: c.AI_DRAFTS === 'live' && !live ? 'off' : c.AI_DRAFTS,
    model: c.AI_DRAFTS === 'live' ? (c.WIRO_MODEL ?? null) : null,
    apiBase: (c.WIRO_API_BASE ?? 'https://api.wiro.ai').replace(/\/+$/, ''),
    keyring:
      live && c.MAILBOX_TOKEN_KEYS && c.MAILBOX_TOKEN_KEY_ID
        ? createKeyring(c.MAILBOX_TOKEN_KEYS, c.MAILBOX_TOKEN_KEY_ID)
        : null,
    externalMailboxContent: c.AI_EXTERNAL_MAILBOX_CONTENT,
    research: c.COMPANY_RESEARCH,
    hosted: hostedSettings(c),
  };
}
