import { BranchState } from './git';

export type TeamWorkspaceRole = 'admin' | 'member';
export type TeamPresenceStatus = 'online' | 'idle' | 'offline';
export type TeamFileChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';
export type TeamActivityScope = 'working_tree' | 'unpushed_commit';
export type TeamOverlapSeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export interface TeamDeveloperProfile {
  readonly id: string;
  readonly username: string;
  readonly displayName: string | null;
}

export type TeamAuthState =
  | {
      readonly status: 'disconnected';
      readonly message?: string;
    }
  | {
      readonly status: 'connected';
      readonly developer: TeamDeveloperProfile;
      readonly clientInstanceId: string;
      readonly expiresAtIso: string;
      readonly serverUrl: string;
    }
  | {
      readonly status: 'expired';
      readonly message: string;
    };

export interface StoredTeamSession {
  readonly sessionToken: string;
  readonly expiresAtIso: string;
  readonly clientInstanceId: string;
  readonly serverUrl: string;
  readonly developer: TeamDeveloperProfile;
}

export interface TeamWorkspace {
  readonly id: string;
  readonly name: string;
  readonly repoCanonicalId: string;
  readonly defaultTargetBranch: string;
  readonly hashFilePaths: boolean;
  readonly presenceTtlSeconds: number;
  readonly activityRetentionHours: number;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface TeamMembership {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly role: TeamWorkspaceRole;
  readonly sharingPaused: boolean;
  readonly joinedAt: string;
}

export interface TeamWorkspaceBundle {
  readonly workspace: TeamWorkspace;
  readonly membership: TeamMembership;
}

export interface TeamMemberWithProfile extends TeamMembership {
  readonly username: string;
  readonly displayName: string | null;
}

export interface TeamWorkspaceInvite {
  readonly id: string;
  readonly workspaceId: string;
  readonly createdBy: string;
  readonly expiresAtIso: string;
  readonly maxUses: number;
  readonly useCount: number;
  readonly revokedAtIso: string | null;
  readonly createdAtIso: string;
}

export interface TeamDeveloperPresence {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly clientInstanceId: string;
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly baseBranch: string | null;
  readonly headCommitShort: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly status: TeamPresenceStatus;
  readonly lastHeartbeatAt: string;
  readonly username: string;
  readonly displayName: string | null;
}

export interface TeamFileActivity {
  readonly workspaceId: string;
  readonly developerId: string;
  readonly clientInstanceId: string;
  readonly branchName: string;
  readonly filePathKey: string;
  readonly isHashed: boolean;
  readonly changeKind: TeamFileChangeKind;
  readonly scope: TeamActivityScope;
  readonly updatedAt: string;
  readonly username: string;
  readonly displayName: string | null;
  readonly presenceStatus: TeamPresenceStatus;
}

export interface TeamOverlapDeveloperEntry {
  readonly developerId: string;
  readonly username: string;
  readonly displayName: string | null;
  readonly branchName: string;
  readonly changeKind: TeamFileChangeKind;
  readonly scope: TeamActivityScope;
  readonly updatedAtIso: string;
}

export interface TeamOverlapAlert {
  readonly filePathKey: string;
  readonly isHashed: boolean;
  readonly severity: 'HIGH' | 'MEDIUM';
  readonly reason: string;
  readonly developers: readonly TeamOverlapDeveloperEntry[];
  readonly branches: readonly string[];
  readonly scopes: readonly TeamActivityScope[];
  readonly lastActivityAtIso: string;
}

export interface TeamWorkspaceSnapshot {
  readonly workspace: TeamWorkspace;
  readonly membership: TeamMembership;
  readonly presence: readonly TeamDeveloperPresence[];
  readonly fileActivities: readonly TeamFileActivity[];
  readonly overlaps: readonly TeamOverlapAlert[];
  readonly heartbeatIntervalSeconds: number;
  readonly generatedAtIso: string;
}

export interface TeamPresenceUpdatePayload {
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly baseBranch: string | null;
  readonly headCommitShort: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly status: TeamPresenceStatus;
}

export interface TeamFileActivityInputItem {
  readonly pathKey: string;
  readonly isHashed: boolean;
  readonly changeKind: TeamFileChangeKind;
  readonly scope: TeamActivityScope;
}

export interface TeamFileActivitySyncPayload {
  readonly branchName: string;
  readonly files: readonly TeamFileActivityInputItem[];
}

export type TeamConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected-ws'
  | 'connected-polling'
  | 'reconnecting'
  | 'paused'
  | 'error';

export type TeamTransportMode = 'websocket' | 'polling' | 'none';

export interface TeamWorkspaceState {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly auth: TeamAuthState;
  readonly selectedWorkspace: TeamWorkspace | null;
  readonly membership: TeamMembership | null;
  readonly role: TeamWorkspaceRole | null;
  readonly availableWorkspaces: readonly TeamWorkspaceBundle[];
  readonly connectionStatus: TeamConnectionStatus;
  readonly transportMode: TeamTransportMode;
  readonly lastSyncAtIso: string | null;
  readonly snapshot: TeamWorkspaceSnapshot | null;
  readonly errorMessage: string | null;
}

/**
 * Stage 4 key-provisioning contract: per-workspace HMAC blind-index keys are stored
 * locally in vscode.SecretStorage and exchanged out-of-band (never sent to backend or webview).
 */
export interface ITeamBlindIndexKeyStore {
  getWorkspacePathKey(workspaceId: string): Promise<string | undefined>;
  setWorkspacePathKey(workspaceId: string, secretKey: string): Promise<void>;
  deleteWorkspacePathKey(workspaceId: string): Promise<void>;
}

export type TeamPathPrivacyMode = 'relative-path' | 'hmac-blind-index';

export interface TeamWorkspaceConsent {
  readonly workspaceId: string;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly pathPrivacyMode: TeamPathPrivacyMode;
  readonly consentGrantedAtIso: string | null;
  readonly updatedAtIso: string;
}

export type TeamSharingOperationalStatus =
  | 'off'
  | 'active'
  | 'paused'
  | 'hmac-unavailable';

export interface TeamSharingStatusSummary {
  readonly status: TeamSharingOperationalStatus;
  readonly workspaceName: string | null;
  readonly pathPrivacyMode: TeamPathPrivacyMode | null;
  readonly lastPublishedAtIso: string | null;
  readonly publishedFileCount: number;
  readonly lastError: string | null;
}

export interface TeamMemberInstanceView {
  readonly clientInstanceId: string;
  readonly shortInstanceLabel: string;
  readonly status: TeamPresenceStatus;
  readonly branchName: string;
  readonly lastHeartbeatAtIso: string;
}

export interface TeamMemberSummaryView {
  readonly developerId: string;
  readonly identityLabel: string;
  readonly status: TeamPresenceStatus;
  readonly activeBranches: readonly string[];
  readonly lastActivityAtIso: string;
  readonly instanceCount: number;
  readonly instances: readonly TeamMemberInstanceView[];
}

export interface TeamActiveBranchView {
  readonly developerId: string;
  readonly developerLabel: string;
  readonly clientInstanceId: string;
  readonly shortInstanceLabel: string;
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly baseBranch: string | null;
  readonly headCommitShort: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly status: TeamPresenceStatus;
  readonly lastActivityAtIso: string;
}

export interface TeamFileActivityView {
  readonly displayKey: string;
  readonly isHashed: boolean;
  readonly changeKind: TeamFileChangeKind;
  readonly branchName: string;
  readonly developerLabel: string;
  readonly scope: TeamActivityScope;
  readonly updatedAtIso: string;
}

export interface TeamOverlapAlertView {
  readonly severity: 'HIGH' | 'MEDIUM';
  readonly displayKey: string;
  readonly isHashed: boolean;
  readonly developers: readonly string[];
  readonly branches: readonly string[];
  readonly scopes: readonly TeamActivityScope[];
  readonly reason: string;
  readonly advisoryNotice: string;
  readonly lastActivityAtIso: string;
}

export interface TeamDashboardViewModel {
  readonly enabled: boolean;
  readonly authStatus: 'disconnected' | 'connected' | 'expired';
  readonly developerLabel: string | null;
  readonly authMessage: string | null;
  readonly connectionStatus: TeamConnectionStatus;
  readonly transportMode: TeamTransportMode;
  readonly selectedWorkspace: {
    readonly id: string;
    readonly name: string;
    readonly role: TeamWorkspaceRole | null;
    readonly defaultTargetBranch: string;
    readonly hashFilePaths: boolean;
  } | null;
  readonly availableWorkspaceCount: number;
  readonly lastSyncAtIso: string | null;
  readonly connectionError: string | null;
  readonly members: readonly TeamMemberSummaryView[];
  readonly activeBranches: readonly TeamActiveBranchView[];
  readonly fileActivities: readonly TeamFileActivityView[];
  readonly overlaps: readonly TeamOverlapAlertView[];
  readonly sharing: {
    readonly operationalStatus: TeamSharingOperationalStatus;
    readonly consentEnabled: boolean;
    readonly paused: boolean;
    readonly privacyMode: TeamPathPrivacyMode;
    readonly hmacKeyAvailable: boolean;
    readonly publishedFileCount: number;
    readonly lastPublishedAtIso: string | null;
    readonly lastError: string | null;
    readonly sharedFieldsSummary: readonly string[];
    readonly neverSharedSummary: readonly string[];
  };
}
