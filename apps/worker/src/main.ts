import { ConfigError, bindProcessSignals, createLogger, createShutdown } from '@coldoutbox/runtime';
import { loadWorkerConfig } from './config.ts';
import { startWorker } from './worker.ts';

let config;
try {
  config = loadWorkerConfig(process.env);
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Could not read configuration.');
  process.exit(2);
}

const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL, version: config.COLDOUTBOX_VERSION });
const shutdown = createShutdown({ logger, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
bindProcessSignals(shutdown, logger);

try {
  const worker = await startWorker(config, logger);
  // Leave five seconds of the overall budget for recording the stop and closing connections.
  const jobTimeout = Math.max(1_000, config.SHUTDOWN_TIMEOUT_MS - 5_000);
  shutdown.register('worker', () => worker.stop(jobTimeout));
  process.send?.({ type: 'coldoutbox:ready', service: 'worker', instanceId: worker.instanceId });
} catch (err) {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
}
