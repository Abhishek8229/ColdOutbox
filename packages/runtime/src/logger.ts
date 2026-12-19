import { pino, stdSerializers, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from './config.ts';
import { REDACT_PATHS, REDACTED, scrubDeep } from './redact.ts';

export type { Logger } from 'pino';

export interface LoggerOptions {
  service: 'api' | 'worker' | 'migrate' | 'setup' | 'test';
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

/** Structured JSON logger with secret redaction. One line per event. */
export function createLogger(options: LoggerOptions): Logger {
  const config = {
    level: options.level,
    base: { service: options.service, version: options.version },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: REDACTED },
    serializers: { err: serializeError, error: serializeError },
    formatters: {
      level: (label: string) => ({ level: label }),
    },
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}
