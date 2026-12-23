import { ConfigError, bindProcessSignals, createLogger, createShutdown } from '@coldoutbox/runtime';
import { loadWorkerConfig } from './config.ts';
import { jobStopBudgetMs, startWorker } from './worker.ts';

let config;
try {
  config = loadWorkerConfig(process.env);
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Could not read configuration.');
  process.exit(2);
}
// S09: `--check-config` validates the settings and exits (used by ops doctor). Never prints a value.
if (process.argv.includes('--check-config')) {
  console.log('Configuration is valid.');
  process.exit(0);
}

const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL, version: config.COLDOUTBOX_VERSION });
const shutdown = createShutdown({ logger, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
bindProcessSignals(shutdown, logger);

const starting = startWorker(config, logger);
const jobTimeout = jobStopBudgetMs(config.SHUTDOWN_TIMEOUT_MS);
// Registered before start-up finishes, so a stop request during start-up still
// waits for the worker and stops it instead of leaving claimed jobs behind.
shutdown.register('worker', async () => {
  const worker = await starting.catch(() => null);
  await worker?.stop(jobTimeout);
});

try {
  const worker = await starting;
  process.send?.({ type: 'coldoutbox:ready', service: 'worker', instanceId: worker.instanceId });
} catch (err) {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
}
