import type { Logger } from 'pino';

/**
 * Graceful shutdown coordinator.
 *
 * - Hooks run in reverse registration order (last started, first stopped).
 * - Each hook is awaited. A failing hook is logged and the rest still run.
 * - If the whole sequence exceeds the timeout, the process exits with code 1.
 * - A second signal during shutdown forces an immediate exit with code 1.
 *
 * Triggers: SIGINT, SIGTERM, and on any platform an IPC message
 * `{ type: "coldoutbox:shutdown" }` from a supervising parent. Windows has no
 * POSIX SIGTERM delivery to child processes, so the IPC message gives tests and
 * supervisors one portable way to request a clean stop.
 */

export const SHUTDOWN_MESSAGE = 'coldoutbox:shutdown';

type Hook = { name: string; run: () => Promise<void> | void };

export interface ShutdownOptions {
  logger: Logger;
  timeoutMs: number;
  exit?: (code: number) => void;
}

export interface Shutdown {
  register(name: string, run: Hook['run']): void;
  /** Run every hook once. Later calls return the same promise. */
  run(reason: string, exitCode?: number): Promise<void>;
  readonly signal: AbortSignal;
}

export function createShutdown({ logger, timeoutMs, exit = (code) => process.exit(code) }: ShutdownOptions): Shutdown {
  const hooks: Hook[] = [];
  const controller = new AbortController();
  let running: Promise<void> | undefined;

  const runHooks = async (): Promise<boolean> => {
    let clean = true;
    for (const hook of [...hooks].reverse()) {
      try {
        await hook.run();
        logger.info({ hook: hook.name }, 'shutdown step completed');
      } catch (err) {
        clean = false;
        logger.error({ err, hook: hook.name }, 'shutdown step failed');
      }
    }
    return clean;
  };

  return {
    signal: controller.signal,
    register(name, run) {
      hooks.push({ name, run });
    },
    run(reason, exitCode = 0) {
      if (running) {
        logger.warn({ reason }, 'shutdown already in progress');
        return running;
      }
      logger.info({ reason, timeoutMs }, 'shutdown started');
      controller.abort(reason);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          resolve('timeout');
        }, timeoutMs);
        timer.unref();
      });
      running = Promise.race([runHooks(), timeout]).then((outcome) => {
        clearTimeout(timer);
        if (outcome === 'timeout') {
          logger.error({ timeoutMs }, 'shutdown timed out');
          exit(1);
          return;
        }
        const code = outcome ? exitCode : 1;
        logger.info({ exitCode: code }, 'shutdown finished');
        exit(code);
      });
      return running;
    },
  };
}

export interface ProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** Wire process signals, IPC shutdown messages and fatal errors to `shutdown`. */
export function bindProcessSignals(
  shutdown: Shutdown,
  logger: Logger,
  proc: ProcessLike = process,
  forceExit: (code: number) => void = (code) => process.exit(code),
): void {
  let requested = false;
  const request = (reason: string, code = 0) => {
    if (requested) {
      logger.error({ reason }, 'second shutdown request received, exiting immediately');
      forceExit(1);
      return;
    }
    requested = true;
    void shutdown.run(reason, code);
  };

  proc.on('SIGINT', () => {
    request('SIGINT');
  });
  proc.on('SIGTERM', () => {
    request('SIGTERM');
  });
  proc.on('message', (message: unknown) => {
    if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === SHUTDOWN_MESSAGE) {
      request('ipc');
    }
  });
  proc.on('uncaughtException', (err: unknown) => {
    logger.fatal({ err }, 'uncaught exception');
    request('uncaughtException', 1);
  });
  proc.on('unhandledRejection', (err: unknown) => {
    logger.fatal({ err }, 'unhandled promise rejection');
    request('unhandledRejection', 1);
  });
}
