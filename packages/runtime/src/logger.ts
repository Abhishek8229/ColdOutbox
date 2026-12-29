import { pino, stdSerializers, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from './config.ts';
import { REDACT_PATHS, REDACTED, scrubDeep } from './redact.ts';

export type { Logger } from 'pino';

export interface LoggerOptions {
  service: 'api' | 'worker' | 'migrate' | 'setup' | 'ops' | 'test';
  level: LogLevel;
  version: string;
  /** Optional destination, used by tests to capture output. */
  destination?: DestinationStream;
}

/**
 * Serialised errors keep every enumerable field (pg adds detail, hint, where and
 * more, and causes nest), so every string in them is scrubbed, not only the message.
 */
function serializeError(err: unknown): Record<string, unknown> {
  const base = err instanceof Error ? stdSerializers.err(err) : { message: String(err) };
  return scrubDeep({ ...base }) as Record<string, unknown>;
}

/**
 * Query parameters whose values are credentials or one-time secrets: OAuth
 * callbacks carry an authorization code and state in the URL. Their values
 * never reach a log line.
 */
const SECRET_QUERY =
  /([?&](?:code|state|session_state|id_token|access_token|token|client_info|code_verifier)=)[^&#]*/gi;

/** S06: one-click opt-out links carry their token in the path. */
const SECRET_PATH = /(\/opt-out\/)[^/?#]+/gi;

export function scrubUrl(url: string): string {
  return url.replace(SECRET_QUERY, `$1${REDACTED}`).replace(SECRET_PATH, `$1${REDACTED}`);
}

/**
 * Request serializer: what Fastify logs for each request, with secret query
 * values removed. Other objects logged under `req` keep their fields, with
 * any `url` scrubbed the same way.
 */
function serializeRequest(req: unknown) {
  if (typeof req !== 'object' || req === null) return req;
  const r = req as { method?: string; url?: unknown; host?: string; ip?: string; socket?: { remotePort?: number } };
  const url = typeof r.url === 'string' ? scrubUrl(r.url) : r.url;
  if ('raw' in req) {
    return { method: r.method, url, host: r.host, remoteAddress: r.ip, remotePort: r.socket?.remotePort };
  }
  return { ...(req as Record<string, unknown>), url };
}
/** Structured JSON logger with secret redaction. One line per event. */
export function createLogger(options: LoggerOptions): Logger {
  const config = {
    level: options.level,
    base: { service: options.service, version: options.version },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: REDACTED },
    serializers: { err: serializeError, error: serializeError, req: serializeRequest },
    formatters: {
      level: (label: string) => ({ level: label }),
    },
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}
