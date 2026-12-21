export * from './drafting.ts';
export * from './labels.ts';
export * from './research.ts';

/**
 * Who pays for an AI request (ARCHITECTURE.md, "Wiro and the hosted trial",
 * step 1). S07 offers the local simulation and the workspace's own provider
 * key. The hosted trial and purchased draft units arrive in S08. A request
 * names its payer; ColdOutbox never falls back to another payer, provider or
 * key, and manual writing never needs any of them.
 */
export const AI_PAYERS = ['simulated', 'personal_key'] as const;
export type AiPayer = (typeof AI_PAYERS)[number];

export const AI_PAYER_TEXT: Record<AiPayer, { label: string; explanation: string }> = {
  simulated: {
    label: 'Local simulation',
    explanation:
      'A built-in writer on this server for demonstrations and tests. It uses the same facts and rules, makes no network call and costs nothing.',
  },
  personal_key: {
    label: 'Your own Wiro key',
    explanation:
      'The request goes to Wiro with the API key your workspace owner saved. Wiro charges that account. ColdOutbox never uses another key or account if it fails.',
  },
};

export const AI_TASK_KINDS = ['draft', 'reply_label'] as const;
export type AiTaskKind = (typeof AI_TASK_KINDS)[number];

export const AI_TASK_STATES = ['queued', 'running', 'submitted', 'succeeded', 'failed', 'unknown'] as const;
export type AiTaskState = (typeof AI_TASK_STATES)[number];

export const AI_TASK_STATE_TEXT: Record<AiTaskState, string> = {
  queued: 'Waiting to start',
  running: 'Writing',
  submitted: 'Waiting for the provider',
  succeeded: 'Ready to review',
  failed: 'Not written',
  unknown: 'Outcome unknown',
};

export const AI_FAILURES = [
  'ai_off',
  'payer_unavailable',
  'credential_missing',
  'credential_unreadable',
  'auth_failed',
  'rate_limited',
  'insufficient_balance',
  'provider_error',
  'invalid_output',
  'not_eligible',
  'campaign_changed',
  'interrupted',
  'timeout',
  'content_not_cleared',
] as const;
export type AiFailure = (typeof AI_FAILURES)[number];

export const AI_FAILURE_TEXT: Record<AiFailure, string> = {
  ai_off: 'AI writing is turned off on this server.',
  payer_unavailable: 'The chosen way to pay is not available. Nothing was sent to a provider.',
  credential_missing: 'No provider key is saved for this workspace. An owner can add one under Writing and AI.',
  credential_unreadable: 'The saved provider key could not be opened. An owner can save it again.',
  auth_failed: 'The provider refused the key. No other key or account was tried.',
  rate_limited: 'The provider asked to slow down. Try again in a few minutes.',
  insufficient_balance: 'The provider account has no balance left. No other account was used.',
  provider_error: 'The provider could not write the draft. Nothing was charged by ColdOutbox.',
  invalid_output: 'The provider’s answer did not pass the checks, so it was not used.',
  not_eligible: 'This person or step can no longer receive a draft.',
  campaign_changed: 'The campaign changed while the draft was being written, so it was not saved.',
  interrupted:
    'The request was interrupted after it may have reached the provider. It is never sent again automatically; check the provider account and write the draft by hand or start a new request.',
  timeout: 'The provider did not finish in time. The result is checked again later; it is never requested twice.',
  content_not_cleared: 'Mailbox content may not be sent to an external model on this server. Label the reply by hand.',
};

/** A user-supplied writing sample's limits. Samples are added by a person; nothing is learned from the inbox. */
export const SAMPLE_LIMITS = { title: 80, body: 6_000, perWorkspace: 30 } as const;
