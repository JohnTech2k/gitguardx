import * as path from 'node:path';
import { parseServerConfig } from '../config/env';
import { createPgPool } from '../repositories/postgresTeamRepository';
import { runMigrations } from './migrator';

async function main(): Promise<void> {
  const config = parseServerConfig(process.env, { requireDatabaseUrl: true });
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is required.');
  }

  const pool = createPgPool(config.databaseUrl, config.databaseSsl);
  try {
    const migrationsDir = path.resolve(__dirname, '../../../migrations');
    const applied = await runMigrations(pool, migrationsDir);
    console.log(
      applied.length > 0
        ? `Applied migrations: ${applied.join(', ')}`
        : 'All migrations are already up to date.',
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Migration failed.';
  console.error('Migration error:', message);
  process.exitCode = 1;
});
