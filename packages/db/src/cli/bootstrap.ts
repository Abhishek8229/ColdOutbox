/**
 * `pnpm db:bootstrap`: with an administrator connection, create (or update) the
 * owner and runtime roles and the application database described by
 * DATABASE_MIGRATION_URL and DATABASE_URL. Intended for local and CI databases.
 * Production operators create roles through their own reviewed process.
 */
import { ConfigError, commonEnvShape, createLogger, parseEnv, postgresUrl } from '@coldoutbox/runtime';
import { bootstrapDatabase } from '../bootstrap.ts';
import { connectionParts } from '../identifiers.ts';

const shape = {
  ...commonEnvShape,
  DATABASE_ADMIN_URL: postgresUrl(),
  DATABASE_MIGRATION_URL: postgresUrl(),
  DATABASE_URL: postgresUrl(),
};

let config;
try {
  config = parseEnv(shape, process.env, {
    refine: (c) => {
      const problems: string[] = [];
      if (c.APP_ENV === 'production') problems.push('APP_ENV: db:bootstrap is for development and test databases only');
      const owner = connectionParts(c.DATABASE_MIGRATION_URL);
      const runtime = connectionParts(c.DATABASE_URL);
      if (owner.database !== runtime.database)
        problems.push('DATABASE_MIGRATION_URL and DATABASE_URL must name the same database');
      if (owner.user === runtime.user)
        problems.push('DATABASE_MIGRATION_URL and DATABASE_URL must use different roles');
      return problems;
    },
  });
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Could not read configuration.');
  process.exit(2);
}

const logger = createLogger({ service: 'setup', level: config.LOG_LEVEL, version: config.COLDOUTBOX_VERSION });
const owner = connectionParts(config.DATABASE_MIGRATION_URL);
const runtime = connectionParts(config.DATABASE_URL);

try {
  const { created } = await bootstrapDatabase({
    adminUrl: config.DATABASE_ADMIN_URL,
    database: owner.database,
    owner: { name: owner.user, password: owner.password },
    runtime: { name: runtime.user, password: runtime.password },
  });
  logger.info(
    { database: owner.database, owner: owner.user, runtime: runtime.user, created },
    'database roles and database ready',
  );
} catch (err) {
  logger.fatal({ err }, 'database bootstrap failed');
  process.exitCode = 1;
}
