export type WorkspaceRole = 'admin' | 'member';

export interface DeveloperRecord {
  readonly id: string;
  readonly githubUserId: number | null;
  readonly username: string;
  readonly displayName: string | null;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
}

export interface TeamSessionRecord {
  readonly id: string;
  readonly developerId: string;
  readonly tokenHash: string;
  readonly clientInstanceId: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}

export interface WorkspaceRecord {
  readonly id: string;
  readonly name: string;
  readonly repoCanonicalId: string;
  readonly defaultTargetBranch: string;
  readonly hashFilePaths: boolean;
  readonly presenceTtlSeconds: number;
  readonly activityRetentionHours: number;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface WorkspaceMemberRecord {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly role: WorkspaceRole;
  readonly sharingPaused: boolean;
  readonly joinedAt: Date;
}

export interface WorkspaceMemberWithProfile extends WorkspaceMemberRecord {
  readonly username: string;
  readonly displayName: string | null;
}

export interface WorkspaceInviteRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly tokenHash: string;
  readonly createdBy: string;
  readonly expiresAt: Date;
  readonly maxUses: number;
  readonly useCount: number;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}

export type RepositoryErrorCode =
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'INVITE_INVALID'
  | 'INVITE_EXPIRED'
  | 'INVITE_EXHAUSTED'
  | 'INVITE_REVOKED'
  | 'REPO_MISMATCH'
  | 'LAST_ADMIN';

export class RepositoryError extends Error {
  public constructor(
    public readonly code: RepositoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RepositoryError';
  }
}

export interface CreateWorkspaceInput {
  readonly name: string;
  readonly repoCanonicalId: string;
  readonly defaultTargetBranch: string;
  readonly hashFilePaths: boolean;
  readonly createdByDeveloperId: string;
}

export interface CreateInviteInput {
  readonly workspaceId: string;
  readonly tokenHash: string;
  readonly createdByDeveloperId: string;
  readonly expiresAt: Date;
  readonly maxUses: number;
}

export interface RedeemInviteInput {
  readonly tokenHash: string;
  readonly developerId: string;
  readonly expectedRepoCanonicalId?: string;
  readonly now?: Date;
}

export interface WorkspaceMembershipBundle {
  readonly workspace: WorkspaceRecord;
  readonly membership: WorkspaceMemberRecord;
}

export interface ITeamRepository {
  upsertGitHubDeveloper(input: {
    readonly githubUserId: number;
    readonly username: string;
    readonly displayName: string | null;
  }): Promise<DeveloperRecord>;

  findDeveloperById(developerId: string): Promise<DeveloperRecord | null>;

  createSession(input: {
    readonly developerId: string;
    readonly tokenHash: string;
    readonly clientInstanceId: string;
    readonly expiresAt: Date;
  }): Promise<TeamSessionRecord>;

  findActiveSessionByTokenHash(tokenHash: string, now?: Date): Promise<TeamSessionRecord | null>;

  revokeSessionByTokenHash(tokenHash: string): Promise<boolean>;

  createWorkspace(input: CreateWorkspaceInput): Promise<WorkspaceMembershipBundle>;

  listWorkspacesForDeveloper(developerId: string): Promise<WorkspaceMembershipBundle[]>;

  getWorkspaceForMember(
    workspaceId: string,
    developerId: string,
  ): Promise<WorkspaceMembershipBundle | null>;

  listMembersForWorkspace(workspaceId: string): Promise<WorkspaceMemberWithProfile[]>;

  updateMemberSharingPaused(
    workspaceId: string,
    developerId: string,
    sharingPaused: boolean,
  ): Promise<WorkspaceMemberRecord>;

  updateMemberRole(
    workspaceId: string,
    targetDeveloperId: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMemberRecord>;

  removeMember(workspaceId: string, targetDeveloperId: string): Promise<void>;

  createInvite(input: CreateInviteInput): Promise<WorkspaceInviteRecord>;

  listInvitesForWorkspace(workspaceId: string): Promise<WorkspaceInviteRecord[]>;

  revokeInvite(workspaceId: string, inviteId: string): Promise<WorkspaceInviteRecord>;

  redeemInvite(input: RedeemInviteInput): Promise<WorkspaceMembershipBundle>;

  healthCheck(): Promise<boolean>;
}
