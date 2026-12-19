import { ConfigError, bindProcessSignals, createLogger, createShutdown } from '@coldoutbox/runtime';
import { loadApiConfig } from './config.ts';
import { startServer } from './server.ts';

let config;
try {
  config = loadApiConfig(process.env);
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Could not read configuration.');
  process.exit(2);
}

const logger = createLogger({ service: 'api', level: config.LOG_LEVEL, version: config.COLDOUTBOX_VERSION });
const shutdown = createShutdown({ logger, timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
bindProcessSignals(shutdown, logger);

try {
  const server = await startServer(config, logger);
  shutdown.register('http', () => server.stop());
  logger.info({ address: server.address, environment: config.APP_ENV }, 'api listening');
  process.send?.({ type: 'coldoutbox:ready', service: 'api', address: server.address });
} catch (err) {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
}
