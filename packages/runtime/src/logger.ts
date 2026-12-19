import { pino, stdSerializers, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from './config.ts';
import { REDACT_PATHS, REDACTED, scrubSecrets } from './redact.ts';

export type { Logger } from 'pino';

export interface LoggerOptions {
  service: 'api' | 'worker' | 'migrate' | 'setup' | 'test';
  level: LogLevel;
  version: string;
  /** Optional destination, used by tests to capture output. */
  destination?: DestinationStream;
}

function serializeError(err: unknown): Record<string, unknown> {
  const base = err instanceof Error ? stdSerializers.err(err) : { message: String(err) };
  const safe: Record<string, unknown> = { ...base };
  if (typeof safe.message === 'string') safe.message = scrubSecrets(safe.message);
  if (typeof safe.stack === 'string') safe.stack = scrubSecrets(safe.stack);
  return safe;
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
