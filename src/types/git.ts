import { GitHubDashboardData } from './github';
import { TeamDashboardViewModel, TeamSharingStatusSummary } from './team';

export type BranchState = 'branch' | 'detached' | 'unborn';

export type FileChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted'
  | 'typechange';

export interface WorkingTreeFileChange {
  readonly path: string;
  readonly originalPath?: string;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly conflicted: boolean;
  readonly kind: FileChangeKind;
}

export interface WorkingTreeSummary {
  readonly isClean: boolean;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly modifiedCount: number;
  readonly addedCount: number;
  readonly deletedCount: number;
  readonly renamedCount: number;
  readonly untrackedCount: number;
  readonly conflictedCount: number;
  readonly totalChangedCount: number;
  readonly files: readonly WorkingTreeFileChange[];
}

export interface CommitEntry {
  readonly hash: string;
  readonly shortHash: string;
  readonly subject: string;
  readonly authorName: string;
  readonly authoredAtIso: string;
}

export type FetchState = 'idle' | 'succeeded' | 'failed' | 'skipped';

export interface FetchStatus {
  readonly state: FetchState;
  readonly lastAttemptIso: string | null;
  readonly lastSuccessIso: string | null;
  readonly errorMessage: string | null;
}

export interface RemoteSummary {
  readonly hasRemote: boolean;
  readonly remoteName: string | null;
  readonly upstreamName: string | null;
  readonly aheadCount: number | null;
  readonly behindCount: number | null;
  readonly outgoingCommits: readonly CommitEntry[];
  readonly incomingCommits: readonly CommitEntry[];
  readonly fetchStatus: FetchStatus;
}

export type ReminderSeverity = 'info' | 'warning' | 'alert';

export type ReminderCategory =
  | 'unpushed-commits'
  | 'long-pending-changes'
  | 'branch-sync'
  | 'no-upstream';

export interface PushReminder {
  readonly id: string;
  readonly category: ReminderCategory;
  readonly severity: ReminderSeverity;
  readonly title: string;
  readonly message: string;
  readonly recommendedAction: string;
}

export interface ReminderSettings {
  readonly enabled: boolean;
  readonly frequencyMinutes: number;
  readonly pendingChangesThresholdMinutes: number;
  readonly unpushedCommitThreshold: number;
}

export interface RepositorySnapshot {
  readonly repositoryName: string;
  readonly repositoryRoot: string;
  readonly workspaceFolderPath: string;
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly headCommitShort: string | null;
  readonly workingTree: WorkingTreeSummary;
  readonly remote: RemoteSummary;
  readonly recentCommits: readonly CommitEntry[];
  readonly detectedAtIso: string;
}

export interface DashboardViewModel {
  readonly state: WorkspaceGitState;
  readonly reminders: readonly PushReminder[];
  readonly remindersEnabled: boolean;
  readonly github?: GitHubDashboardData;
  readonly teamSharing?: TeamSharingStatusSummary;
  readonly teamDashboard?: TeamDashboardViewModel;
}

export type WorkspaceGitState =
  | {
      readonly kind: 'ready';
      readonly repository: RepositorySnapshot;
    }
  | {
      readonly kind: 'no-workspace';
      readonly message: string;
    }
  | {
      readonly kind: 'not-a-git-repo';
      readonly workspaceFolderPath: string;
      readonly message: string;
    }
  | {
      readonly kind: 'git-unavailable';
      readonly message: string;
    }
  | {
      readonly kind: 'error';
      readonly workspaceFolderPath?: string;
      readonly message: string;
    };
