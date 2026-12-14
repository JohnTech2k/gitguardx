import { RepositorySnapshot } from '../types/git';
import {
  GitHubConnectionState,
  GitHubDashboardData,
  GitHubRemoteDetectionResult,
} from '../types/github';
import { GitHubApiClient, GitHubApiError, redactSensitiveTokens } from './githubApiClient';
import { GitHubAuthService } from './githubAuthService';
import { GitHubCommitService } from './githubCommitService';
import { GitHubRepositoryService } from './githubRepositoryService';
import { PullRequestService } from './pullRequestService';

export interface GitHubSyncOptions {
  readonly force?: boolean;
  readonly commitPage?: number;
  readonly autoRefreshIntervalMs?: number;
  readonly commitHistoryLimit?: number;
}

const DEFAULT_NO_REMOTE: GitHubRemoteDetectionResult = {
  status: 'no-remotes',
  message: 'Open a Git repository to inspect GitHub integration.',
};

/**
 * Coordinates GitHub authentication, repository metadata, PR monitoring, and commit history
 * while throttling API requests and keeping tokens isolated from dashboard state.
 */
export class GitHubCoordinator {
  private currentData: GitHubDashboardData = {
    auth: { status: 'disconnected' },
    remoteDetection: DEFAULT_NO_REMOTE,
    isLoading: false,
    errorMessage: null,
    rateLimitRemaining: null,
    rateLimitResetIso: null,
    repository: null,
    openPullRequests: [],
    currentBranchPullRequests: [],
    commitHistory: null,
    lastRefreshedIso: null,
  };

  private lastSyncKey: string | null = null;
  private lastSyncTimeMs = 0;
  private lastAuthCheckMs = 0;
  private currentCommitPage = 1;
  private activeSyncToken = 0;

  public constructor(
    private readonly apiClient: GitHubApiClient,
    public readonly authService: GitHubAuthService,
    private readonly repoService: GitHubRepositoryService,
    private readonly pullRequestService: PullRequestService,
    private readonly commitService: GitHubCommitService,
    private readonly onDidChange: (data: GitHubDashboardData) => void,
  ) {}

  public get data(): GitHubDashboardData {
    return this.currentData;
  }

  public setAuthState(auth: GitHubConnectionState): void {
    this.lastAuthCheckMs = Date.now();
    this.currentData = {
      ...this.currentData,
      auth,
      errorMessage: auth.status === 'connected' ? null : this.currentData.errorMessage,
    };
    if (auth.status === 'disconnected') {
      this.lastSyncKey = null;
      this.lastSyncTimeMs = 0;
      this.currentCommitPage = 1;
      this.currentData = {
        ...this.currentData,
        repository: null,
        openPullRequests: [],
        currentBranchPullRequests: [],
        commitHistory: null,
        lastRefreshedIso: null,
      };
    }
    this.onDidChange(this.currentData);
  }

  public async checkAuth(): Promise<GitHubConnectionState> {
    const auth = await this.authService.checkConnection();
    this.lastAuthCheckMs = Date.now();
    this.setAuthState(auth);
    return auth;
  }

  public async sync(
    repository: RepositorySnapshot | null,
    options: GitHubSyncOptions = {},
  ): Promise<GitHubDashboardData> {
    const syncToken = ++this.activeSyncToken;
    const force = options.force === true;
    const intervalMs = options.autoRefreshIntervalMs ?? 5 * 60_000;
    const perPage = options.commitHistoryLimit ?? 10;

    if (options.commitPage !== undefined && options.commitPage >= 1) {
      this.currentCommitPage = options.commitPage;
    }

    const nowMs = Date.now();
    let auth = this.currentData.auth;
    if (force || this.lastAuthCheckMs === 0 || nowMs - this.lastAuthCheckMs >= intervalMs) {
      auth = await this.authService.checkConnection();
      this.lastAuthCheckMs = nowMs;
      if (syncToken !== this.activeSyncToken) {
        return this.currentData;
      }
    }

    if (!repository) {
      this.currentData = {
        ...this.currentData,
        auth,
        remoteDetection: DEFAULT_NO_REMOTE,
        isLoading: false,
        repository: null,
        openPullRequests: [],
        currentBranchPullRequests: [],
        commitHistory: null,
      };
      this.onDidChange(this.currentData);
      return this.currentData;
    }

    const remoteDetection = await this.repoService.detectRemotes(
      repository.repositoryRoot,
      repository.remote.remoteName,
    );
    if (syncToken !== this.activeSyncToken) {
      return this.currentData;
    }

    if (remoteDetection.status !== 'detected') {
      this.currentData = {
        ...this.currentData,
        auth,
        remoteDetection,
        isLoading: false,
        errorMessage: null,
        repository: null,
        openPullRequests: [],
        currentBranchPullRequests: [],
        commitHistory: null,
      };
      this.onDidChange(this.currentData);
      return this.currentData;
    }

    if (auth.status !== 'connected') {
      this.currentData = {
        ...this.currentData,
        auth,
        remoteDetection,
        isLoading: false,
        errorMessage: null,
        repository: null,
        openPullRequests: [],
        currentBranchPullRequests: [],
        commitHistory: null,
      };
      this.onDidChange(this.currentData);
      return this.currentData;
    }

    const primary = remoteDetection.primary;
    const syncKey = `${primary.owner}/${primary.repo}::${repository.branchName}::p${this.currentCommitPage}::n${perPage}`;

    if (
      !force &&
      this.lastSyncKey === syncKey &&
      nowMs - this.lastSyncTimeMs < intervalMs &&
      this.currentData.repository !== null
    ) {
      this.currentData = {
        ...this.currentData,
        auth,
        remoteDetection,
      };
      this.onDidChange(this.currentData);
      return this.currentData;
    }

    if (this.lastSyncKey && !this.lastSyncKey.startsWith(`${primary.owner}/${primary.repo}::${repository.branchName}::`)) {
      this.currentCommitPage = options.commitPage ?? 1;
    }

    this.currentData = {
      ...this.currentData,
      auth,
      remoteDetection,
      isLoading: true,
      errorMessage: null,
    };
    this.onDidChange(this.currentData);

    const token = await this.authService.getStoredToken();
    try {
      const [repoInfo, prResult] = await Promise.all([
        this.repoService.fetchRepositoryInfo(
          primary,
          repository.branchName,
          repository.branchState,
          token,
        ),
        this.pullRequestService.fetchPullRequests(
          primary,
          repository.branchName,
          repository.branchState,
          token,
        ),
      ]);

      const commitBranch = repoInfo.matchingRemoteBranch?.name ?? repoInfo.defaultBranch;
      const commitHistory = await this.commitService.fetchCommitHistory(
        primary,
        {
          branchName: commitBranch,
          page: this.currentCommitPage,
          perPage,
        },
        token,
      );

      if (syncToken !== this.activeSyncToken) {
        return this.currentData;
      }

      this.lastSyncKey = `${primary.owner}/${primary.repo}::${repository.branchName}::p${this.currentCommitPage}::n${perPage}`;
      this.lastSyncTimeMs = Date.now();

      this.currentData = {
        auth,
        remoteDetection,
        isLoading: false,
        errorMessage: null,
        rateLimitRemaining: this.apiClient.latestRateLimit.remaining,
        rateLimitResetIso: this.apiClient.latestRateLimit.resetIso,
        repository: repoInfo,
        openPullRequests: prResult.openPullRequests,
        currentBranchPullRequests: prResult.currentBranchPullRequests,
        commitHistory,
        lastRefreshedIso: new Date().toISOString(),
      };
      this.onDidChange(this.currentData);
      return this.currentData;
    } catch (error) {
      if (syncToken !== this.activeSyncToken) {
        return this.currentData;
      }

      let nextAuth: GitHubConnectionState = auth;
      let message = 'Failed to fetch GitHub repository data.';

      if (error instanceof GitHubApiError) {
        message = redactSensitiveTokens(error.message, token ? [token] : []);
        if (error.kind === 'unauthorized') {
          nextAuth = {
            status: 'invalid',
            reason: 'revoked',
            message: 'GitHub credentials expired or were revoked. Please reconnect.',
          };
        }
      } else if (error instanceof Error) {
        message = redactSensitiveTokens(error.message, token ? [token] : []);
      }

      this.currentData = {
        ...this.currentData,
        auth: nextAuth,
        remoteDetection,
        isLoading: false,
        errorMessage: message,
        rateLimitRemaining: this.apiClient.latestRateLimit.remaining,
        rateLimitResetIso: this.apiClient.latestRateLimit.resetIso,
      };
      this.onDidChange(this.currentData);
      return this.currentData;
    }
  }
}
