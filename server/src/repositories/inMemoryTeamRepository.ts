import { randomUUID } from 'node:crypto';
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

function memberKey(workspaceId: string, developerId: string): string {
  return `${workspaceId}::${developerId}`;
}

/**
 * In-memory implementation of ITeamRepository for deterministic automated testing without PostgreSQL.
 */
export class InMemoryTeamRepository implements ITeamRepository {
  private readonly developersById = new Map<string, DeveloperRecord>();
  private readonly developerIdByGitHubId = new Map<number, string>();
  private readonly sessionsByTokenHash = new Map<string, TeamSessionRecord>();
  private readonly workspacesById = new Map<string, WorkspaceRecord>();
  private readonly membersByKey = new Map<string, WorkspaceMemberRecord>();
  private readonly invitesById = new Map<string, WorkspaceInviteRecord>();
  private readonly inviteIdByTokenHash = new Map<string, string>();

  public async upsertGitHubDeveloper(input: {
    readonly githubUserId: number;
    readonly username: string;
    readonly displayName: string | null;
  }): Promise<DeveloperRecord> {
    const now = new Date();
    const existingId = this.developerIdByGitHubId.get(input.githubUserId);

    if (existingId) {
      const existing = this.developersById.get(existingId);
      if (existing) {
        const updated: DeveloperRecord = {
          ...existing,
          username: input.username,
          displayName: input.displayName,
          lastSeenAt: now,
        };
        this.developersById.set(existingId, updated);
        return updated;
      }
    }

    const created: DeveloperRecord = {
      id: randomUUID(),
      githubUserId: input.githubUserId,
      username: input.username,
      displayName: input.displayName,
      createdAt: now,
      lastSeenAt: now,
    };
    this.developersById.set(created.id, created);
    this.developerIdByGitHubId.set(input.githubUserId, created.id);
    return created;
  }

  public async findDeveloperById(developerId: string): Promise<DeveloperRecord | null> {
    return this.developersById.get(developerId) ?? null;
  }

  public async createSession(input: {
    readonly developerId: string;
    readonly tokenHash: string;
    readonly clientInstanceId: string;
    readonly expiresAt: Date;
  }): Promise<TeamSessionRecord> {
    const session: TeamSessionRecord = {
      id: randomUUID(),
      developerId: input.developerId,
      tokenHash: input.tokenHash,
      clientInstanceId: input.clientInstanceId,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt: new Date(),
    };
    this.sessionsByTokenHash.set(input.tokenHash, session);
    return session;
  }

  public async findActiveSessionByTokenHash(
    tokenHash: string,
    now: Date = new Date(),
  ): Promise<TeamSessionRecord | null> {
    const session = this.sessionsByTokenHash.get(tokenHash);
    if (!session) {
      return null;
    }
    if (session.revokedAt !== null || session.expiresAt.getTime() <= now.getTime()) {
      return null;
    }
    return session;
  }

  public async revokeSessionByTokenHash(tokenHash: string): Promise<boolean> {
    const session = this.sessionsByTokenHash.get(tokenHash);
    if (!session || session.revokedAt !== null) {
      return false;
    }
    this.sessionsByTokenHash.set(tokenHash, {
      ...session,
      revokedAt: new Date(),
    });
    return true;
  }

  public async createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceMembershipBundle> {
    const creator = this.developersById.get(input.createdByDeveloperId);
    if (!creator) {
      throw new RepositoryError('NOT_FOUND', 'Creator developer account not found.');
    }

    const now = new Date();
    const workspace: WorkspaceRecord = {
      id: randomUUID(),
      name: input.name,
      repoCanonicalId: input.repoCanonicalId,
      defaultTargetBranch: input.defaultTargetBranch,
      hashFilePaths: input.hashFilePaths,
      presenceTtlSeconds: 300,
      activityRetentionHours: 24,
      createdBy: input.createdByDeveloperId,
      createdAt: now,
    };

    const membership: WorkspaceMemberRecord = {
      workspaceId: workspace.id,
      developerId: input.createdByDeveloperId,
      role: 'admin',
      sharingPaused: false,
      joinedAt: now,
    };

    this.workspacesById.set(workspace.id, workspace);
    this.membersByKey.set(memberKey(workspace.id, input.createdByDeveloperId), membership);

    return { workspace, membership };
  }

  public async listWorkspacesForDeveloper(
    developerId: string,
  ): Promise<WorkspaceMembershipBundle[]> {
    const results: WorkspaceMembershipBundle[] = [];
    for (const membership of this.membersByKey.values()) {
      if (membership.developerId !== developerId) {
        continue;
      }
      const workspace = this.workspacesById.get(membership.workspaceId);
      if (workspace) {
        results.push({ workspace, membership });
      }
    }
    return results.sort((a, b) => a.workspace.createdAt.getTime() - b.workspace.createdAt.getTime());
  }

  public async getWorkspaceForMember(
    workspaceId: string,
    developerId: string,
  ): Promise<WorkspaceMembershipBundle | null> {
    const membership = this.membersByKey.get(memberKey(workspaceId, developerId));
    if (!membership) {
      return null;
    }
    const workspace = this.workspacesById.get(workspaceId);
    if (!workspace) {
      return null;
    }
    return { workspace, membership };
  }

  public async listMembersForWorkspace(
    workspaceId: string,
  ): Promise<WorkspaceMemberWithProfile[]> {
    const results: WorkspaceMemberWithProfile[] = [];
    for (const membership of this.membersByKey.values()) {
      if (membership.workspaceId !== workspaceId) {
        continue;
      }
      const dev = this.developersById.get(membership.developerId);
      if (dev) {
        results.push({
          ...membership,
          username: dev.username,
          displayName: dev.displayName,
        });
      }
    }
    return results.sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime());
  }

  public async updateMemberSharingPaused(
    workspaceId: string,
    developerId: string,
    sharingPaused: boolean,
  ): Promise<WorkspaceMemberRecord> {
    const key = memberKey(workspaceId, developerId);
    const existing = this.membersByKey.get(key);
    if (!existing) {
      throw new RepositoryError('NOT_FOUND', 'Workspace membership not found.');
    }
    const updated: WorkspaceMemberRecord = {
      ...existing,
      sharingPaused,
    };
    this.membersByKey.set(key, updated);
    return updated;
  }

  public async updateMemberRole(
    workspaceId: string,
    targetDeveloperId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberRecord> {
    const key = memberKey(workspaceId, targetDeveloperId);
    const existing = this.membersByKey.get(key);
    if (!existing) {
      throw new RepositoryError('NOT_FOUND', 'Target workspace member not found.');
    }

    if (existing.role === 'admin' && role !== 'admin') {
      const members = await this.listMembersForWorkspace(workspaceId);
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

    const updated: WorkspaceMemberRecord = {
      ...existing,
      role,
    };
    this.membersByKey.set(key, updated);
    return updated;
  }

  public async removeMember(workspaceId: string, targetDeveloperId: string): Promise<void> {
    const key = memberKey(workspaceId, targetDeveloperId);
    const existing = this.membersByKey.get(key);
    if (!existing) {
      throw new RepositoryError('NOT_FOUND', 'Workspace membership not found.');
    }

    if (existing.role === 'admin') {
      const members = await this.listMembersForWorkspace(workspaceId);
      const otherMembers = members.filter((m) => m.developerId !== targetDeveloperId);
      const otherAdmins = otherMembers.filter((m) => m.role === 'admin');
      if (otherMembers.length > 0 && otherAdmins.length === 0) {
        throw new RepositoryError(
          'LAST_ADMIN',
          'Promote another member to admin before leaving this workspace.',
        );
      }
    }

    this.membersByKey.delete(key);
  }

  public async createInvite(input: CreateInviteInput): Promise<WorkspaceInviteRecord> {
    if (!this.workspacesById.has(input.workspaceId)) {
      throw new RepositoryError('NOT_FOUND', 'Workspace not found.');
    }
    if (this.inviteIdByTokenHash.has(input.tokenHash)) {
      throw new RepositoryError('CONFLICT', 'Invite token hash collision.');
    }

    const invite: WorkspaceInviteRecord = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      tokenHash: input.tokenHash,
      createdBy: input.createdByDeveloperId,
      expiresAt: input.expiresAt,
      maxUses: input.maxUses,
      useCount: 0,
      revokedAt: null,
      createdAt: new Date(),
    };

    this.invitesById.set(invite.id, invite);
    this.inviteIdByTokenHash.set(invite.tokenHash, invite.id);
    return invite;
  }

  public async listInvitesForWorkspace(workspaceId: string): Promise<WorkspaceInviteRecord[]> {
    const list: WorkspaceInviteRecord[] = [];
    for (const invite of this.invitesById.values()) {
      if (invite.workspaceId === workspaceId) {
        list.push(invite);
      }
    }
    return list.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  public async revokeInvite(
    workspaceId: string,
    inviteId: string,
  ): Promise<WorkspaceInviteRecord> {
    const existing = this.invitesById.get(inviteId);
    if (!existing || existing.workspaceId !== workspaceId) {
      throw new RepositoryError('NOT_FOUND', 'Invite not found in this workspace.');
    }

    const updated: WorkspaceInviteRecord = {
      ...existing,
      revokedAt: existing.revokedAt ?? new Date(),
    };
    this.invitesById.set(inviteId, updated);
    return updated;
  }

  public async redeemInvite(input: RedeemInviteInput): Promise<WorkspaceMembershipBundle> {
    const now = input.now ?? new Date();
    const inviteId = this.inviteIdByTokenHash.get(input.tokenHash);
    if (!inviteId) {
      throw new RepositoryError('INVITE_INVALID', 'Invalid workspace invite code.');
    }

    const invite = this.invitesById.get(inviteId);
    if (!invite) {
      throw new RepositoryError('INVITE_INVALID', 'Invalid workspace invite code.');
    }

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

    const workspace = this.workspacesById.get(invite.workspaceId);
    if (!workspace) {
      throw new RepositoryError('NOT_FOUND', 'Workspace associated with invite no longer exists.');
    }

    if (
      input.expectedRepoCanonicalId &&
      input.expectedRepoCanonicalId !== workspace.repoCanonicalId
    ) {
      throw new RepositoryError(
        'REPO_MISMATCH',
        'Invite belongs to a different Git repository than the active workspace.',
      );
    }

    const key = memberKey(workspace.id, input.developerId);
    if (this.membersByKey.has(key)) {
      throw new RepositoryError('CONFLICT', 'Developer is already a member of this workspace.');
    }

    this.invitesById.set(invite.id, {
      ...invite,
      useCount: invite.useCount + 1,
    });

    const membership: WorkspaceMemberRecord = {
      workspaceId: workspace.id,
      developerId: input.developerId,
      role: 'member',
      sharingPaused: false,
      joinedAt: now,
    };
    this.membersByKey.set(key, membership);

    return { workspace, membership };
  }

  public async healthCheck(): Promise<boolean> {
    return true;
  }
}
