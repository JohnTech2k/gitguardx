import * as fs from 'node:fs';
import * as path from 'node:path';
import { PoolClient } from 'pg';

export interface SqlExecutor {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
}

export interface MigrationPool {
  connect(): Promise<PoolClient & SqlExecutor>;
}

/**
 * Applies SQL migrations from a directory in sorted filename order inside transactions.
 */
export async function runMigrations(
  pool: MigrationPool,
  migrationsDir: string = path.resolve(__dirname, '../../../migrations'),
): Promise<string[]> {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const appliedNow: string[] = [];
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const existingResult = await client.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations',
    );
    const alreadyApplied = new Set(existingResult.rows.map((r) => r.filename));

    for (const file of files) {
      if (alreadyApplied.has(file)) {
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        appliedNow.push(file);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    client.release();
  }

  return appliedNow;
}
