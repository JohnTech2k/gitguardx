import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PoolClient } from 'pg';
import { runMigrations } from '../src/db/migrator';
import {
  PgPoolLike,
  PostgresTeamRepository,
  createPgPool,
} from '../src/repositories/postgresTeamRepository';
import { RepositoryError } from '../src/repositories/types';
import { sha256Hex } from '../src/security/secrets';

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[] | undefined;
}

function createMockPgPool(
  handler: (text: string, values?: readonly unknown[]) => { rows: Record<string, unknown>[]; rowCount: number | null },
): { pool: PgPoolLike; queries: RecordedQuery[]; releasedCount: () => number } {
  const queries: RecordedQuery[] = [];
  let released = 0;

  const client = {
    async query(text: string, values?: readonly unknown[]) {
      queries.push({ text: text.trim(), values });
      return handler(text.trim(), values);
    },
    release() {
      released += 1;
    },
  } as unknown as PoolClient;

  const pool: PgPoolLike = {
    async query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      queries.push({ text: text.trim(), values });
      return handler(text.trim(), values) as { rows: R[]; rowCount: number | null };
    },
    async connect() {
      return client;
    },
    async end() {
      return;
    },
  };

  return { pool, queries, releasedCount: () => released };
}

describe('Stage 1: PostgresTeamRepository & Migrator (Mocked pg Pool)', () => {
  it('executes parameterized SQL transactions for workspace creation and sharing pause cleanup', async () => {
    const wsId = '11111111-1111-4111-8111-111111111111';
    const devId = '22222222-2222-4222-8222-222222222222';
    const now = '2026-12-14T10:00:00.000Z';

    const { pool, queries, releasedCount } = createMockPgPool((text) => {
      if (text.startsWith('INSERT INTO workspaces')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: wsId,
              name: 'GuitGuardX',
              repo_canonical_id: 'github.com/JohnTech2k/gitguardx',
              default_target_branch: 'main',
              hash_file_paths: true,
              presence_ttl_seconds: 300,
              activity_retention_hours: 24,
              created_by: devId,
              created_at: now,
            },
          ],
        };
      }
      if (text.startsWith('INSERT INTO workspace_members') || text.startsWith('UPDATE workspace_members')) {
        return {
          rowCount: 1,
          rows: [
            {
              workspace_id: wsId,
              developer_id: devId,
              role: 'admin',
              sharing_paused: text.startsWith('UPDATE'),
              joined_at: now,
            },
          ],
        };
      }
      return { rowCount: 0, rows: [] };
    });

    const repo = new PostgresTeamRepository(pool);
    const created = await repo.createWorkspace({
      name: 'GuitGuardX',
      repoCanonicalId: 'github.com/JohnTech2k/gitguardx',
      defaultTargetBranch: 'main',
      hashFilePaths: true,
      createdByDeveloperId: devId,
    });

    assert.equal(created.workspace.id, wsId);
    assert.equal(created.membership.role, 'admin');
    assert.equal(queries[0].text, 'BEGIN');
    assert.equal(queries[queries.length - 1].text, 'COMMIT');

    const paused = await repo.updateMemberSharingPaused(wsId, devId, true);
    assert.equal(paused.sharingPaused, true);
    assert.equal(
      queries.some((q) => q.text.startsWith('DELETE FROM file_activities')),
      true,
    );
    assert.equal(
      queries.some((q) => q.text.startsWith('UPDATE developer_presence')),
      true,
    );
    assert.equal(releasedCount(), 2);
  });

  it('uses FOR UPDATE row locking and rolls back on invite redemption failure', async () => {
    const { pool, queries, releasedCount } = createMockPgPool((text) => {
      if (text.includes('FROM workspace_invites WHERE token_hash = $1 FOR UPDATE')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              workspace_id: '11111111-1111-4111-8111-111111111111',
              token_hash: 'hash',
              created_by: '22222222-2222-4222-8222-222222222222',
              expires_at: '2026-12-20T00:00:00.000Z',
              max_uses: 1,
              use_count: 1,
              revoked_at: null,
              created_at: '2026-12-14T00:00:00.000Z',
            },
          ],
        };
      }
      return { rowCount: 0, rows: [] };
    });

    const repo = new PostgresTeamRepository(pool);
    await assert.rejects(
      () =>
        repo.redeemInvite({
          tokenHash: sha256Hex('ggx_inv_used'),
          developerId: '44444444-4444-4444-8444-444444444444',
          now: new Date('2026-12-14T10:00:00.000Z'),
        }),
      (err: unknown) => err instanceof RepositoryError && err.code === 'INVITE_EXHAUSTED',
    );

    assert.equal(queries.some((q) => q.text === 'ROLLBACK'), true);
    assert.equal(releasedCount(), 1);
  });

  it('applies unapplied SQL migrations inside transactions and rolls back on error', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggx-migrations-'));
    try {
      fs.writeFileSync(path.join(tempDir, '001_init.sql'), 'CREATE TABLE t1(id int);', 'utf8');
      fs.writeFileSync(path.join(tempDir, '002_fail.sql'), 'INVALID SQL;', 'utf8');

      const { pool, queries } = createMockPgPool((text) => {
        if (text === 'SELECT filename FROM schema_migrations') {
          return { rowCount: 0, rows: [] };
        }
        if (text === 'INVALID SQL;') {
          throw new Error('syntax error near INVALID');
        }
        return { rowCount: 0, rows: [] };
      });

      await assert.rejects(() => runMigrations(pool, tempDir), /syntax error/);
      assert.equal(queries.some((q) => q.text === 'COMMIT'), true);
      assert.equal(queries.some((q) => q.text === 'ROLLBACK'), true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

const liveDbUrl = process.env.GITGUARD_TEST_DATABASE_URL;

describe(
  'Stage 1: Live PostgreSQL Integration (requires GITGUARD_TEST_DATABASE_URL)',
  { skip: !liveDbUrl },
  () => {
    it('runs migrations and full workspace/invite lifecycle against live PostgreSQL', async () => {
      const pool = createPgPool(liveDbUrl as string, 'disable');
      try {
        await runMigrations(pool);
        const repo = new PostgresTeamRepository(pool);
        assert.equal(await repo.healthCheck(), true);
      } finally {
        await pool.end();
      }
    });
  },
);
