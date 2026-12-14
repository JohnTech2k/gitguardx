export type GitHubAuthMethod = 'device-flow' | 'personal-access-token';

export type GitHubInvalidReason =
  | 'expired'
  | 'revoked'
  | 'invalid'
  | 'network'
  | 'rate-limited';

export type GitHubConnectionState =
  | {
      readonly status: 'disconnected';
      readonly message?: string;
    }
  | {
      readonly status: 'connecting';
      readonly message: string;
    }
  | {
      readonly status: 'connected';
      readonly username: string;
      readonly displayName: string | null;
      readonly avatarUrl: string | null;
      readonly authMethod: GitHubAuthMethod;
      readonly scopes: readonly string[];
      readonly checkedAtIso: string;
    }
  | {
      readonly status: 'invalid';
      readonly reason: GitHubInvalidReason;
      readonly message: string;
    };

export interface GitHubRemoteReference {
  readonly remoteName: string;
  readonly owner: string;
  readonly repo: string;
  readonly sanitizedUrl: string;
  readonly protocol: 'https' | 'ssh';
}

export type GitHubRemoteDetectionResult =
  | {
      readonly status: 'detected';
      readonly primary: GitHubRemoteReference;
      readonly allGitHubRemotes: readonly GitHubRemoteReference[];
    }
  | {
      readonly status: 'no-remotes';
      readonly message: string;
    }
  | {
      readonly status: 'non-github-remotes';
      readonly remoteNames: readonly string[];
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly message: string;
    };

export interface GitHubBranchInfo {
  readonly name: string;
  readonly commitShaShort: string;
  readonly isProtected: boolean;
}

export interface GitHubRepositoryInfo {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly htmlUrl: string;
  readonly defaultBranch: string;
  readonly visibility: 'public' | 'private' | 'internal' | 'unknown';
  readonly updatedAtIso: string | null;
  readonly pushedAtIso: string | null;
  readonly remoteBranches: readonly GitHubBranchInfo[];
  readonly matchingRemoteBranch: GitHubBranchInfo | null;
  readonly hasMoreBranches: boolean;
}

export type PullRequestState = 'open' | 'closed' | 'merged';

export type PullRequestReviewStatus =
  | 'approved'
  | 'changes_requested'
  | 'review_required'
  | 'commented'
  | 'pending'
  | 'unknown';

export type PullRequestCheckStatus =
  | 'success'
  | 'failure'
  | 'pending'
  | 'neutral'
  | 'unknown';

export interface GitHubPullRequest {
  readonly number: number;
  readonly title: string;
  readonly author: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  readonly reviewStatus: PullRequestReviewStatus;
  readonly checkStatus: PullRequestCheckStatus;
  readonly updatedAtIso: string;
  readonly htmlUrl: string;
  readonly matchesCurrentBranch: boolean;
}

export interface GitHubCommitItem {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly authorName: string;
  readonly authorLogin: string | null;
  readonly authoredAtIso: string;
  readonly htmlUrl: string;
  readonly branchName: string | null;
}

export interface GitHubCommitHistoryPage {
  readonly commits: readonly GitHubCommitItem[];
  readonly page: number;
  readonly perPage: number;
  readonly hasNextPage: boolean;
  readonly branchName: string | null;
}

export interface GitHubDashboardData {
  readonly auth: GitHubConnectionState;
  readonly remoteDetection: GitHubRemoteDetectionResult;
  readonly isLoading: boolean;
  readonly errorMessage: string | null;
  readonly rateLimitRemaining: number | null;
  readonly rateLimitResetIso: string | null;
  readonly repository: GitHubRepositoryInfo | null;
  readonly openPullRequests: readonly GitHubPullRequest[];
  readonly currentBranchPullRequests: readonly GitHubPullRequest[];
  readonly commitHistory: GitHubCommitHistoryPage | null;
  readonly lastRefreshedIso: string | null;
}
