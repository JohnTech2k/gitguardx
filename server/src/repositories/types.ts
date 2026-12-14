export type WorkspaceRole = 'admin' | 'member';
export type PresenceStatus = 'online' | 'idle' | 'offline';
export type BranchState = 'branch' | 'detached' | 'unborn';
export type FileChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';
export type ActivityScope = 'working_tree' | 'unpushed_commit';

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

export interface DeveloperPresenceRecord {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly clientInstanceId: string;
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly baseBranch: string | null;
  readonly headCommitShort: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly status: PresenceStatus;
  readonly lastHeartbeatAt: Date;
}

export interface DeveloperPresenceWithProfile extends DeveloperPresenceRecord {
  readonly username: string;
  readonly displayName: string | null;
}

export interface FileActivityInputItem {
  readonly pathKey: string;
  readonly isHashed: boolean;
  readonly changeKind: FileChangeKind;
  readonly scope: ActivityScope;
}

export interface FileActivityRecord {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly clientInstanceId: string;
  readonly branchName: string;
  readonly filePathKey: string;
  readonly isHashed: boolean;
  readonly changeKind: FileChangeKind;
  readonly scope: ActivityScope;
  readonly updatedAt: Date;
}

export interface FileActivityWithProfile extends FileActivityRecord {
  readonly username: string;
  readonly displayName: string | null;
  readonly presenceStatus: PresenceStatus;
}

export interface UpsertPresenceInput {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly clientInstanceId: string;
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly baseBranch: string | null;
  readonly headCommitShort: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly status: PresenceStatus;
  readonly now?: Date;
}

export interface ReplaceFileActivitiesInput {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly clientInstanceId: string;
  readonly branchName: string;
  readonly files: readonly FileActivityInputItem[];
  readonly now?: Date;
}

export interface CleanupOptions {
  readonly now?: Date;
  readonly presenceIdleSeconds: number;
  readonly presenceTtlSeconds: number;
  readonly activityRetentionHours: number;
}

export interface CleanupResult {
  readonly affectedWorkspaceIds: readonly string[];
  readonly markedIdleCount: number;
  readonly markedOfflineCount: number;
  readonly purgedActivitiesCount: number;
  readonly purgedPresenceCount: number;
}

export type RepositoryErrorCode =
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'SHARING_PAUSED'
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

  upsertPresence(input: UpsertPresenceInput): Promise<DeveloperPresenceWithProfile>;

  touchPresenceHeartbeat(
    workspaceId: string,
    developerId: string,
    clientInstanceId: string,
    now?: Date,
  ): Promise<DeveloperPresenceWithProfile | null>;

  markPresenceOffline(
    workspaceId: string,
    developerId: string,
    clientInstanceId: string,
  ): Promise<DeveloperPresenceWithProfile | null>;

  listPresenceForWorkspace(workspaceId: string): Promise<DeveloperPresenceWithProfile[]>;

  replaceClientFileActivities(
    input: ReplaceFileActivitiesInput,
  ): Promise<FileActivityWithProfile[]>;

  clearClientActivity(
    workspaceId: string,
    developerId: string,
    clientInstanceId: string,
  ): Promise<void>;

  listFileActivitiesForWorkspace(workspaceId: string): Promise<FileActivityWithProfile[]>;

  runRetentionCleanup(options: CleanupOptions): Promise<CleanupResult>;

  healthCheck(): Promise<boolean>;
}
