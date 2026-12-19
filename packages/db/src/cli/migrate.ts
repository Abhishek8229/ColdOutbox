/**
 * `pnpm db:migrate`: apply migrations as the owner role and grant the runtime
 * role (taken from DATABASE_URL's user name) its data access.
 */
import {
  ConfigError,
  commonEnvShape,
  createLogger,
  databaseUrlRules,
  parseEnv,
  postgresUrl,
} from '@coldoutbox/runtime';
import { connectionParts } from '../identifiers.ts';
import { MigrationIntegrityError, runMigrations } from '../migrate.ts';

const shape = { ...commonEnvShape, DATABASE_MIGRATION_URL: postgresUrl(), DATABASE_URL: postgresUrl() };

let config;
try {
  config = parseEnv(shape, process.env, {
    refine: (c) => {
      const problems = databaseUrlRules(c.APP_ENV, {
        DATABASE_MIGRATION_URL: c.DATABASE_MIGRATION_URL,
        DATABASE_URL: c.DATABASE_URL,
      });
      const owner = connectionParts(c.DATABASE_MIGRATION_URL);
      const runtime = connectionParts(c.DATABASE_URL);
      if (owner.database !== runtime.database || owner.host !== runtime.host || owner.port !== runtime.port) {
        problems.push('DATABASE_MIGRATION_URL and DATABASE_URL must point at the same host, port and database');
      }
      if (owner.user === runtime.user)
        problems.push('DATABASE_MIGRATION_URL and DATABASE_URL must use different roles');
      return problems;
    },
  });
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : 'Could not read configuration.');
  process.exit(2);
}

const logger = createLogger({ service: 'migrate', level: config.LOG_LEVEL, version: config.COLDOUTBOX_VERSION });

try {
  const report = await runMigrations({
    migrationUrl: config.DATABASE_MIGRATION_URL,
    runtimeRole: connectionParts(config.DATABASE_URL).user,
    logger,
  });
  logger.info(report, 'migration finished');
} catch (err) {
  logger.fatal(
    { err },
    err instanceof MigrationIntegrityError
      ? 'migration history check failed; applied migrations must never be edited (see README, "When a migration fails")'
      : 'migration failed; fix the cause and run db:migrate again, every step is safe to repeat',
  );
  process.exitCode = 1;
}
