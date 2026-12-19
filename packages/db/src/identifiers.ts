import pg from 'pg';

const ROLE_OR_DATABASE = /^[a-z_][a-z0-9_]{0,62}$/;

/** Accept only simple lower-case identifiers so generated SQL stays predictable. */
export function assertIdentifier(kind: string, value: string): string {
  if (!ROLE_OR_DATABASE.test(value)) {
    throw new Error(
      `${kind} must be 1-63 characters of lower-case letters, digits or underscores, starting with a letter or underscore`,
    );
  }
  return value;
}

export const quoteIdent = (value: string): string => pg.escapeIdentifier(value);
export const quoteLiteral = (value: string): string => pg.escapeLiteral(value);

export interface ConnectionParts {
  user: string;
  password: string;
  host: string;
  port: string;
  database: string;
}

export function connectionParts(url: string): ConnectionParts {
  const parsed = new URL(url);
  return {
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    host: parsed.hostname,
    port: parsed.port || '5432',
    database: decodeURIComponent(parsed.pathname.slice(1)),
  };
}

/** Return a copy of `url` pointing at a different database. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
}

/** Build a connection URL with credentials safely encoded. */
export function buildUrl(base: string, user: string, password: string, database: string): string {
  const parsed = new URL(base);
  parsed.username = encodeURIComponent(user);
  parsed.password = encodeURIComponent(password);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
}
