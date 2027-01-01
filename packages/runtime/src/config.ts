import { z } from 'zod';

/**
 * Environment configuration helpers shared by every ColdOutbox process.
 *
 * Rules:
 * - Values are validated once at startup. An invalid setting stops the process
 *   with a message that names the variable but never echoes its value.
 * - Production refuses placeholder or weak database credentials.
 * - Optional capabilities default to disabled.
 */

export const APP_ENVS = ['development', 'test', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const PLACEHOLDER = /replace[-_]?with|change[-_]?me|placeholder|example|^password$|^postgres$|^secret$/i;
const MIN_PRODUCTION_SECRET_LENGTH = 16;

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** True when `value` is a postgres:// URL naming a user, host and database. */
export function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'postgres:' || url.protocol === 'postgresql:') &&
      url.hostname.length > 0 &&
      url.username.length > 0 &&
      url.pathname.length > 1
    );
  } catch {
    return false;
  }
}

export const postgresUrl = () =>
  z
    .string()
    .trim()
    .min(1, 'is required')
    .refine(isPostgresUrl, 'must be a postgres:// URL that names a user, host and database');

export const port = (fallback: number) => z.coerce.number().int().min(1).max(65_535).default(fallback);

export const positiveInt = (fallback: number, max: number) => z.coerce.number().int().min(1).max(max).default(fallback);

/** Accepts "true"/"false" (case-insensitive). Anything else is rejected rather than guessed. */
export const booleanFlag = (fallback: boolean) =>
  z
    .enum(['true', 'false', 'TRUE', 'FALSE', 'True', 'False'])
    .optional()
    .transform((value) => (value === undefined ? fallback : value.toLowerCase() === 'true'));

export const commonEnvShape = {
  APP_ENV: z.enum(APP_ENVS, { error: `must be one of ${APP_ENVS.join(', ')}` }),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  COLDOUTBOX_VERSION: z.string().trim().min(1).max(64).default('0.0.0-dev'),
  SHUTDOWN_TIMEOUT_MS: positiveInt(25_000, 120_000),
};

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const key = issue.path.join('.') || '(environment)';
    return `${key}: ${issue.message}`;
  });
}

/** Problems with a database URL that production must refuse. Never includes the secret itself. */
export function productionDatabaseUrlProblems(name: string, value: string): string[] {
  const url = new URL(value);
  const password = decodeURIComponent(url.password);
  if (password.length === 0) return [`${name}: production requires a database password`];
  if (PLACEHOLDER.test(password)) return [`${name}: production refuses a placeholder or default database password`];
  if (password.length < MIN_PRODUCTION_SECRET_LENGTH) {
    return [`${name}: production requires a database password of at least ${MIN_PRODUCTION_SECRET_LENGTH} characters`];
  }
  return [];
}

export interface ParseOptions<T> {
  /** Extra checks that apply after the shape validates. Return problem strings. */
  refine?: (config: T) => string[];
}

/**
 * Validate `env` against `shape`. Unknown variables are ignored. Throws
 * ConfigError listing every problem at once.
 */
export function parseEnv<S extends z.ZodRawShape>(
  shape: S,
  env: Record<string, string | undefined>,
  options: ParseOptions<z.output<z.ZodObject<S>>> = {},
): z.output<z.ZodObject<S>> {
  const normalized: Record<string, string | undefined> = {};
  for (const key of Object.keys(shape)) {
    const value = env[key];
    normalized[key] = value === '' ? undefined : value;
  }
  const result = z.object(shape).safeParse(normalized);
  if (!result.success) throw new ConfigError(formatIssues(result.error));
  const problems = options.refine?.(result.data) ?? [];
  if (problems.length > 0) throw new ConfigError(problems);
  return result.data;
}

/** Shared production checks for any config holding database URLs. */
export function databaseUrlRules(appEnv: AppEnv, urls: Record<string, string | undefined>): string[] {
  if (appEnv !== 'production') return [];
  return Object.entries(urls).flatMap(([name, value]) => (value ? productionDatabaseUrlProblems(name, value) : []));
}

const SIMULATED_SETTINGS = [
  'MAILBOX_PROVIDERS',
  'OUTBOUND_SENDING',
  'BLOCKLIST_MONITOR',
  'AI_DRAFTS',
  'COMPANY_RESEARCH',
  'HOSTED_AI',
  'PAYMENTS',
  'POSTMASTER_TOOLS',
  'WEBSITE_ANALYTICS',
] as const;

/**
 * S09: production refuses every simulated provider, fixed test answer and test
 * sign-in key up front, with the setting named. Callers pass the raw
 * environment, so a process refuses settings it does not use itself.
 */
export function productionSafetyProblems(appEnv: AppEnv, config: Record<string, unknown>): string[] {
  if (appEnv !== 'production') return [];
  const problems = SIMULATED_SETTINGS.filter((key) => config[key] === 'simulated').map(
    (key) => `${key}: simulated providers are for development and tests; production refuses them`,
  );
  if (config.DOMAIN_CHECKS === 'fixture')
    problems.push('DOMAIN_CHECKS: fixed test answers are for development and tests; production refuses them');
  if (config.AUTH_TEST_IDP_KEYS)
    problems.push('AUTH_TEST_IDP_KEYS: test sign-in keys are for automated tests; production refuses them');
  return problems;
}
