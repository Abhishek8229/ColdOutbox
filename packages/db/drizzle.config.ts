import { defineConfig } from 'drizzle-kit';

/**
 * Generates reviewed SQL migrations from src/schema.ts. Generation needs no
 * database connection. Applied migrations are never edited; add a new one.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
  schemaFilter: ['coldoutbox'],
  strict: true,
  verbose: true,
});
