/**
 * Sensitive-data redaction for logs. Structured fields are removed by path in
 * the logger; free text (error messages, stacks, other string fields of errors)
 * is scrubbed here.
 */

export const REDACTED = '[REDACTED]';

const SECRET_KEYS = [
  'password',
  'Password',
  'passwd',
  'secret',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'apiKey',
  'authorization',
  'cookie',
  'connectionString',
  'databaseUrl',
  'adminUrl',
  'migrationUrl',
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'DATABASE_ADMIN_URL',
  'POSTGRES_ADMIN_PASSWORD',
];

/** Pino redaction paths. Keys are matched at the top level and up to two levels deep. */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  ...SECRET_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
];

const PATTERNS: readonly [RegExp, string][] = [
  // postgres://user:secret@host -> postgres://user:[REDACTED]@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  // Query parameters in database error messages (Drizzle: "Failed query: ...\nparams: a,b").
  // They can hold email addresses, names, hashes and other personal data.
  [/(\bparams:\s*)[^\n]*/gi, `$1${REDACTED}`],
  // Email addresses anywhere in free text, for example PostgreSQL's "Key (email)=(...)" detail.
  // The domain must end in a letters-only top-level label, so package paths such as
  // vitest@5.1.2_x/dist/... in stack traces are left alone.
  [/[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?![\w./-])/g, '[REDACTED-EMAIL]'],
  // Bearer tokens in headers or messages
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, `$1${REDACTED}`],
  // key=value or key: value for secret names, including prefixed names such as
  // POSTGRES_ADMIN_PASSWORD or db_token
  [
    /\b([A-Za-z0-9_]*?(?:password|passwd|secret|token|api[_-]?key))(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    `$1$2${REDACTED}`,
  ],
];

export function scrubSecrets(text: string): string {
  return PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);
}

/**
 * Error fields that carry the values of a failed statement (Drizzle's `params`,
 * PostgreSQL's `detail` and `where`). Removed whole, whatever they contain.
 */
const VALUE_KEYS = new Set(['params', 'parameters', 'values', 'detail', 'where']);

/** Scrub every string inside a plain value (objects and arrays, bounded depth). */
export function scrubDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubSecrets(value);
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, VALUE_KEYS.has(key) ? REDACTED : scrubDeep(item, depth + 1)]),
  );
}
