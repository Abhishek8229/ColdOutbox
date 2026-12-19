/**
 * Sensitive-data redaction for logs. Structured fields are removed by path in
 * the logger; free text (error messages, stacks) is scrubbed here.
 */

export const REDACTED = '[REDACTED]';

/** Pino redaction paths. Keys are matched at the top level and one level deep. */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  ...[
    'password',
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
    'DATABASE_URL',
    'DATABASE_MIGRATION_URL',
    'DATABASE_ADMIN_URL',
  ].flatMap((key) => [key, `*.${key}`]),
];

const PATTERNS: readonly [RegExp, string][] = [
  // postgres://user:secret@host -> postgres://user:[REDACTED]@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  // Bearer tokens in headers or messages
  [/\b(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, `$1${REDACTED}`],
  // key=value or key: value for well-known secret names
  [
    /\b(password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    `$1$2${REDACTED}`,
  ],
];

export function scrubSecrets(text: string): string {
  return PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);
}
