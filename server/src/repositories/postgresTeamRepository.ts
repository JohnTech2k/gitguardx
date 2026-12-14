import { Pool, PoolClient, PoolConfig } from 'pg';
import { DatabaseSslMode } from '../config/env';
import {
  CreateInviteInput,
  CreateWorkspaceInput,
  DeveloperRecord,
  ITeamRepository,
  RedeemInviteInput,
  RepositoryError,
  TeamSessionRecord,
  WorkspaceInviteRecord,
  WorkspaceMemberRecord,
  WorkspaceMemberWithProfile,
  WorkspaceMembershipBundle,
  WorkspaceRecord,
  WorkspaceRole,
} from './types';

export interface PgQueryable {
  query<R = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PoolClient>;
  end(): Promise<void>;
}

export function createPgPool(databaseUrl: string, sslMode: DatabaseSslMode): Pool {
  const poolConfig: PoolConfig = {
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  };

  if (sslMode === 'require') {
    poolConfig.ssl = { rejectUnauthorized: false };
  } else if (sslMode === 'verify-full') {
    poolConfig.ssl = { rejectUnauthorized: true };
  }

  return new Pool(poolConfig);
}

function mapDeveloper(row: Record<string, unknown>): DeveloperRecord {
  return {
    id: String(row.id),
    githubUserId: row.github_user_id === null ? null : Number(row.github_user_id),
    username: String(row.username),
    displayName: row.display_name === null ? null : String(row.display_name),
    createdAt: new Date(String(row.created_at)),
    lastSeenAt: new Date(String(row.last_seen_at)),
  };
}

function mapSession(row: Record<string, unknown>): TeamSessionRecord {
  return {
    id: String(row.id),
    developerId: String(row.developer_id),
    tokenHash: String(row.token_hash),
    clientInstanceId: String(row.client_instance_id),
    expiresAt: new Date(String(row.expires_at)),
    revokedAt: row.revoked_at === null ? null : new Date(String(row.revoked_at)),
    createdAt: new Date(String(row.created_at)),
  };
}

function mapWorkspace(row: Record<string, unknown>): WorkspaceRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    repoCanonicalId: String(row.repo_canonical_id),
    defaultTargetBranch: String(row.default_target_branch),
    hashFilePaths: Boolean(row.hash_file_paths),
    presenceTtlSeconds: Number(row.presence_ttl_seconds),
    activityRetentionHours: Number(row.activity_retention_hours),
    createdBy: String(row.created_by),
    createdAt: new Date(String(row.created_at)),
  };
}

function mapMember(row: Record<string, unknown>): WorkspaceMemberRecord {
  return {
    workspaceId: String(row.workspace_id),
    developerId: String(row.developer_id),
    role: row.role === 'admin' ? 'admin' : 'member',
    sharingPaused: Boolean(row.sharing_paused),
    joinedAt: new Date(String(row.joined_at)),
  };
}

function mapInvite(row: Record<string, unknown>): WorkspaceInviteRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    tokenHash: String(row.token_hash),
    createdBy: String(row.created_by),
    expiresAt: new Date(String(row.expires_at)),
    maxUses: Number(row.max_uses),
    useCount: Number(row.use_count),
    revokedAt: row.revoked_at === null ? null : new Date(String(row.revoked_at)),
    createdAt: new Date(String(row.created_at)),
  };
}

/**
 * PostgreSQL implementation of ITeamRepository using parameterized queries and row locks.
 */
export class PostgresTeamRepository implements ITeamRepository {
  public constructor(private readonly pool: PgPoolLike) {}

  public async upsertGitHubDeveloper(input: {
    readonly githubUserId: number;
    readonly username: string;
    readonly displayName: string | null;
  }): Promise<DeveloperRecord> {
    const res = await this.pool.query(
      `INSERT INTO developers (github_user_id, username, display_name, last_seen_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (github_user_id) DO UPDATE
         SET username = EXCLUDED.username,
             display_name = EXCLUDED.display_name,
             last_seen_at = now()
       RETURNING *`,
      [input.githubUserId, input.username, input.displayName],
    );
    return mapDeveloper(res.rows[0]);
  }

  public async findDeveloperById(developerId: string): Promise<DeveloperRecord | null> {
    const res = await this.pool.query('SELECT * FROM developers WHERE id = $1', [developerId]);
    return res.rows.length > 0 ? mapDeveloper(res.rows[0]) : null;
  }

  public async createSession(input: {
    readonly developerId: string;
    readonly tokenHash: string;
    readonly clientInstanceId: string;
    readonly expiresAt: Date;
  }): Promise<TeamSessionRecord> {
    const res = await this.pool.query(
      `INSERT INTO team_sessions (developer_id, token_hash, client_instance_id, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [input.developerId, input.tokenHash, input.clientInstanceId, input.expiresAt.toISOString()],
    );
    return mapSession(res.rows[0]);
  }

  public async findActiveSessionByTokenHash(
    tokenHash: string,
    now: Date = new Date(),
  ): Promise<TeamSessionRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM team_sessions
       WHERE token_hash = $1
         AND revoked_at IS NULL
         AND expires_at > $2`,
      [tokenHash, now.toISOString()],
    );
    return res.rows.length > 0 ? mapSession(res.rows[0]) : null;
  }

  public async revokeSessionByTokenHash(tokenHash: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE team_sessions
       SET revoked_at = now()
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash],
    );
    return (res.rowCount ?? 0) > 0;
  }

  public async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceMembershipBundle> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const wsRes = await client.query(
        `INSERT INTO workspaces (name, repo_canonical_id, default_target_branch, hash_file_paths, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [
          input.name,
          input.repoCanonicalId,
          input.defaultTargetBranch,
          input.hashFilePaths,
          input.createdByDeveloperId,
        ],
      );

      const workspace = mapWorkspace(wsRes.rows[0]);
      const memRes = await client.query(
        `INSERT INTO workspace_members (workspace_id, developer_id, role, sharing_paused)
         VALUES ($1, $2, 'admin', false)
         RETURNING *`,
        [workspace.id, input.createdByDeveloperId],
      );

      await client.query('COMMIT');
      return {
        workspace,
        membership: mapMember(memRes.rows[0]),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async listWorkspacesForDeveloper(
    developerId: string,
  ): Promise<WorkspaceMembershipBundle[]> {
    const res = await this.pool.query(
      `SELECT
         w.id AS w_id, w.name AS w_name, w.repo_canonical_id AS w_repo_canonical_id,
         w.default_target_branch AS w_default_target_branch, w.hash_file_paths AS w_hash_file_paths,
         w.presence_ttl_seconds AS w_presence_ttl_seconds,
         w.activity_retention_hours AS w_activity_retention_hours,
         w.created_by AS w_created_by, w.created_at AS w_created_at,
         m.workspace_id, m.developer_id, m.role, m.sharing_paused, m.joined_at
       FROM workspace_members m
       INNER JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.developer_id = $1
       ORDER BY w.created_at ASC`,
      [developerId],
    );

    return res.rows.map((row) => ({
      workspace: mapWorkspace({
        id: row.w_id,
        name: row.w_name,
        repo_canonical_id: row.w_repo_canonical_id,
        default_target_branch: row.w_default_target_branch,
        hash_file_paths: row.w_hash_file_paths,
        presence_ttl_seconds: row.w_presence_ttl_seconds,
        activity_retention_hours: row.w_activity_retention_hours,
        created_by: row.w_created_by,
        created_at: row.w_created_at,
      }),
      membership: mapMember(row),
    }));
  }

  public async getWorkspaceForMember(
    workspaceId: string,
    developerId: string,
  ): Promise<WorkspaceMembershipBundle | null> {
    const res = await this.pool.query(
      `SELECT
         w.id AS w_id, w.name AS w_name, w.repo_canonical_id AS w_repo_canonical_id,
         w.default_target_branch AS w_default_target_branch, w.hash_file_paths AS w_hash_file_paths,
         w.presence_ttl_seconds AS w_presence_ttl_seconds,
         w.activity_retention_hours AS w_activity_retention_hours,
         w.created_by AS w_created_by, w.created_at AS w_created_at,
         m.workspace_id, m.developer_id, m.role, m.sharing_paused, m.joined_at
       FROM workspace_members m
       INNER JOIN workspaces w ON w.id = m.workspace_id
       WHERE m.workspace_id = $1 AND m.developer_id = $2`,
      [workspaceId, developerId],
    );

    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    return {
      workspace: mapWorkspace({
        id: row.w_id,
        name: row.w_name,
        repo_canonical_id: row.w_repo_canonical_id,
        default_target_branch: row.w_default_target_branch,
        hash_file_paths: row.w_hash_file_paths,
        presence_ttl_seconds: row.w_presence_ttl_seconds,
        activity_retention_hours: row.w_activity_retention_hours,
        created_by: row.w_created_by,
        created_at: row.w_created_at,
      }),
      membership: mapMember(row),
    };
  }

  public async listMembersForWorkspace(
    workspaceId: string,
  ): Promise<WorkspaceMemberWithProfile[]> {
    const res = await this.pool.query(
      `SELECT m.*, d.username, d.display_name
       FROM workspace_members m
       INNER JOIN developers d ON d.id = m.developer_id
       WHERE m.workspace_id = $1
       ORDER BY m.joined_at ASC`,
      [workspaceId],
    );

    return res.rows.map((row) => ({
      ...mapMember(row),
      username: String(row.username),
      displayName: row.display_name === null ? null : String(row.display_name),
    }));
  }

  public async updateMemberSharingPaused(
    workspaceId: string,
    developerId: string,
    sharingPaused: boolean,
  ): Promise<WorkspaceMemberRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `UPDATE workspace_members
         SET sharing_paused = $3
         WHERE workspace_id = $1 AND developer_id = $2
         RETURNING *`,
        [workspaceId, developerId, sharingPaused],
      );
      if (res.rows.length === 0) {
        throw new RepositoryError('NOT_FOUND', 'Workspace membership not found.');
      }

      if (sharingPaused) {
        await client.query(
          'DELETE FROM file_activities WHERE workspace_id = $1 AND developer_id = $2',
          [workspaceId, developerId],
        );
        await client.query(
          `UPDATE developer_presence
           SET status = 'offline'
           WHERE workspace_id = $1 AND developer_id = $2`,
          [workspaceId, developerId],
        );
      }

      await client.query('COMMIT');
      return mapMember(res.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async updateMemberRole(
    workspaceId: string,
    targetDeveloperId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const membersRes = await client.query(
        `SELECT * FROM workspace_members WHERE workspace_id = $1 FOR UPDATE`,
        [workspaceId],
      );
      const members = membersRes.rows.map(mapMember);
      const target = members.find((m) => m.developerId === targetDeveloperId);
      if (!target) {
        throw new RepositoryError('NOT_FOUND', 'Target workspace member not found.');
      }

      if (target.role === 'admin' && role !== 'admin') {
        const otherAdmins = members.filter(
          (m) => m.role === 'admin' && m.developerId !== targetDeveloperId,
        );
        if (otherAdmins.length === 0) {
          throw new RepositoryError(
            'LAST_ADMIN',
            'Cannot demote the only remaining workspace administrator.',
          );
        }
      }

      const updatedRes = await client.query(
        `UPDATE workspace_members
         SET role = $3
         WHERE workspace_id = $1 AND developer_id = $2
         RETURNING *`,
        [workspaceId, targetDeveloperId, role],
      );

      await client.query('COMMIT');
      return mapMember(updatedRes.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async removeMember(workspaceId: string, targetDeveloperId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const membersRes = await client.query(
        `SELECT * FROM workspace_members WHERE workspace_id = $1 FOR UPDATE`,
        [workspaceId],
      );
      const members = membersRes.rows.map(mapMember);
      const target = members.find((m) => m.developerId === targetDeveloperId);
      if (!target) {
        throw new RepositoryError('NOT_FOUND', 'Workspace membership not found.');
      }

      if (target.role === 'admin') {
        const otherMembers = members.filter((m) => m.developerId !== targetDeveloperId);
        const otherAdmins = otherMembers.filter((m) => m.role === 'admin');
        if (otherMembers.length > 0 && otherAdmins.length === 0) {
          throw new RepositoryError(
            'LAST_ADMIN',
            'Promote another member to admin before leaving this workspace.',
          );
        }
      }

      await client.query(
        'DELETE FROM file_activities WHERE workspace_id = $1 AND developer_id = $2',
        [workspaceId, targetDeveloperId],
      );
      await client.query(
        'DELETE FROM developer_presence WHERE workspace_id = $1 AND developer_id = $2',
        [workspaceId, targetDeveloperId],
      );
      await client.query(
        'DELETE FROM workspace_members WHERE workspace_id = $1 AND developer_id = $2',
        [workspaceId, targetDeveloperId],
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async createInvite(input: CreateInviteInput): Promise<WorkspaceInviteRecord> {
    const res = await this.pool.query(
      `INSERT INTO workspace_invites (workspace_id, token_hash, created_by, expires_at, max_uses)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        input.workspaceId,
        input.tokenHash,
        input.createdByDeveloperId,
        input.expiresAt.toISOString(),
        input.maxUses,
      ],
    );
    return mapInvite(res.rows[0]);
  }

  public async listInvitesForWorkspace(workspaceId: string): Promise<WorkspaceInviteRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM workspace_invites
       WHERE workspace_id = $1
       ORDER BY created_at DESC`,
      [workspaceId],
    );
    return res.rows.map(mapInvite);
  }

  public async revokeInvite(
    workspaceId: string,
    inviteId: string,
  ): Promise<WorkspaceInviteRecord> {
    const res = await this.pool.query(
      `UPDATE workspace_invites
       SET revoked_at = COALESCE(revoked_at, now())
       WHERE id = $1 AND workspace_id = $2
       RETURNING *`,
      [inviteId, workspaceId],
    );
    if (res.rows.length === 0) {
      throw new RepositoryError('NOT_FOUND', 'Invite not found in this workspace.');
    }
    return mapInvite(res.rows[0]);
  }

  public async redeemInvite(input: RedeemInviteInput): Promise<WorkspaceMembershipBundle> {
    const now = input.now ?? new Date();
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');

      const invRes = await client.query(
        `SELECT * FROM workspace_invites WHERE token_hash = $1 FOR UPDATE`,
        [input.tokenHash],
      );
      if (invRes.rows.length === 0) {
        throw new RepositoryError('INVITE_INVALID', 'Invalid workspace invite code.');
      }

      const invite = mapInvite(invRes.rows[0]);
      if (invite.revokedAt !== null) {
        throw new RepositoryError('INVITE_REVOKED', 'This workspace invite has been revoked.');
      }
      if (invite.expiresAt.getTime() <= now.getTime()) {
        throw new RepositoryError('INVITE_EXPIRED', 'This workspace invite has expired.');
      }
      if (invite.useCount >= invite.maxUses) {
        throw new RepositoryError(
          'INVITE_EXHAUSTED',
          'This workspace invite has reached its maximum number of uses.',
        );
      }

      const wsRes = await client.query('SELECT * FROM workspaces WHERE id = $1', [
        invite.workspaceId,
      ]);
      if (wsRes.rows.length === 0) {
        throw new RepositoryError('NOT_FOUND', 'Workspace associated with invite no longer exists.');
      }
      const workspace = mapWorkspace(wsRes.rows[0]);

      if (
        input.expectedRepoCanonicalId &&
        input.expectedRepoCanonicalId !== workspace.repoCanonicalId
      ) {
        throw new RepositoryError(
          'REPO_MISMATCH',
          'Invite belongs to a different Git repository than the active workspace.',
        );
      }

      const existingMem = await client.query(
        `SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND developer_id = $2`,
        [workspace.id, input.developerId],
      );
      if (existingMem.rows.length > 0) {
        throw new RepositoryError('CONFLICT', 'Developer is already a member of this workspace.');
      }

      await client.query(
        `UPDATE workspace_invites SET use_count = use_count + 1 WHERE id = $1`,
        [invite.id],
      );

      const memRes = await client.query(
        `INSERT INTO workspace_members (workspace_id, developer_id, role, sharing_paused, joined_at)
         VALUES ($1, $2, 'member', false, $3)
         RETURNING *`,
        [workspace.id, input.developerId, now.toISOString()],
      );

      await client.query('COMMIT');
      return {
        workspace,
        membership: mapMember(memRes.rows[0]),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  public async healthCheck(): Promise<boolean> {
    await this.pool.query('SELECT 1');
    return true;
  }
}
