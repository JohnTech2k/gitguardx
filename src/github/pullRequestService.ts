import { BranchState } from '../types/git';
import {
  GitHubPullRequest,
  GitHubRemoteReference,
  PullRequestCheckStatus,
  PullRequestReviewStatus,
  PullRequestState,
} from '../types/github';
import { GitHubApiClient, GitHubApiError } from './githubApiClient';

interface GitHubPullApiItem {
  readonly number?: unknown;
  readonly title?: unknown;
  readonly state?: unknown;
  readonly draft?: unknown;
  readonly merged_at?: unknown;
  readonly updated_at?: unknown;
  readonly html_url?: unknown;
  readonly user?: {
    readonly login?: unknown;
  };
  readonly head?: {
    readonly ref?: unknown;
    readonly sha?: unknown;
  };
  readonly base?: {
    readonly ref?: unknown;
  };
  readonly requested_reviewers?: unknown;
}

interface GitHubReviewApiItem {
  readonly state?: unknown;
  readonly user?: {
    readonly login?: unknown;
  };
}

interface GitHubCheckRunsResponse {
  readonly check_runs?: Array<{
    readonly status?: unknown;
    readonly conclusion?: unknown;
  }>;
}

interface GitHubCombinedStatusResponse {
  readonly state?: unknown;
  readonly total_count?: unknown;
}

export interface PullRequestMonitorResult {
  readonly openPullRequests: readonly GitHubPullRequest[];
  readonly currentBranchPullRequests: readonly GitHubPullRequest[];
}

const MAX_ENRICHED_PRS = 5;

export function mapPullRequestState(rawState: unknown, mergedAt: unknown): PullRequestState {
  if (typeof mergedAt === 'string' && mergedAt.length > 0) {
    return 'merged';
  }
  return rawState === 'closed' ? 'closed' : 'open';
}

export function resolveReviewStatus(
  reviews: readonly GitHubReviewApiItem[],
  hasRequestedReviewers: boolean,
): PullRequestReviewStatus {
  const latestByReviewer = new Map<string, string>();
  for (const review of reviews) {
    const login = typeof review.user?.login === 'string' ? review.user.login : null;
    const state = typeof review.state === 'string' ? review.state.toUpperCase() : null;
    if (!login || !state || state === 'DISMISSED') {
      continue;
    }
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'COMMENTED') {
      latestByReviewer.set(login, state);
    }
  }

  const states = Array.from(latestByReviewer.values());
  if (states.includes('CHANGES_REQUESTED')) {
    return 'changes_requested';
  }
  if (states.includes('APPROVED')) {
    return 'approved';
  }
  if (states.includes('COMMENTED')) {
    return 'commented';
  }
  if (hasRequestedReviewers) {
    return 'review_required';
  }
  return 'pending';
}

export function resolveCheckRunStatus(data: GitHubCheckRunsResponse): PullRequestCheckStatus | null {
  const runs = Array.isArray(data.check_runs) ? data.check_runs : [];
  if (runs.length === 0) {
    return null;
  }

  let hasPending = false;
  let hasFailure = false;
  let hasSuccess = false;

  for (const run of runs) {
    const status = typeof run.status === 'string' ? run.status : '';
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion : '';

    if (status !== 'completed') {
      hasPending = true;
    } else if (
      conclusion === 'failure' ||
      conclusion === 'timed_out' ||
      conclusion === 'action_required' ||
      conclusion === 'cancelled'
    ) {
      hasFailure = true;
    } else if (conclusion === 'success') {
      hasSuccess = true;
    }
  }

  if (hasFailure) {
    return 'failure';
  }
  if (hasPending) {
    return 'pending';
  }
  if (hasSuccess) {
    return 'success';
  }
  return 'neutral';
}

/**
 * Monitors GitHub Pull Requests, matching current-branch PRs and summarizing review/CI check state.
 */
export class PullRequestService {
  public constructor(private readonly apiClient: GitHubApiClient) {}

  public async fetchPullRequests(
    remote: GitHubRemoteReference,
    currentBranchName: string,
    branchState: BranchState,
    token?: string,
  ): Promise<PullRequestMonitorResult> {
    const owner = encodeURIComponent(remote.owner);
    const repo = encodeURIComponent(remote.repo);

    const openRes = await this.apiClient.get<GitHubPullApiItem[]>(
      `/repos/${owner}/${repo}/pulls?state=open&per_page=20&sort=updated&direction=desc`,
      token,
    );

    const openItems = Array.isArray(openRes.data) ? openRes.data : [];
    const itemsByNumber = new Map<number, GitHubPullApiItem>();

    for (const item of openItems) {
      if (typeof item.number === 'number') {
        itemsByNumber.set(item.number, item);
      }
    }

    const activeBranch = branchState === 'branch' ? currentBranchName : null;
    const hasOpenMatch =
      activeBranch !== null &&
      openItems.some((item) => item.head?.ref === activeBranch);

    // If current branch has no open PR, check recently closed/merged PRs for that head branch.
    if (activeBranch && !hasOpenMatch) {
      const headFilter = encodeURIComponent(`${remote.owner}:${activeBranch}`);
      const branchRes = await this.apiClient.get<GitHubPullApiItem[]>(
        `/repos/${owner}/${repo}/pulls?state=all&head=${headFilter}&per_page=5&sort=updated&direction=desc`,
        token,
      );
      const branchItems = Array.isArray(branchRes.data) ? branchRes.data : [];
      for (const item of branchItems) {
        if (typeof item.number === 'number' && !itemsByNumber.has(item.number)) {
          itemsByNumber.set(item.number, item);
        }
      }
    }

    const allRawItems = Array.from(itemsByNumber.values());
    const prioritizedForEnrichment = [...allRawItems].sort((a, b) => {
      const aMatch = activeBranch && a.head?.ref === activeBranch ? 1 : 0;
      const bMatch = activeBranch && b.head?.ref === activeBranch ? 1 : 0;
      return bMatch - aMatch;
    });

    const enrichmentTargets = new Set(
      prioritizedForEnrichment
        .slice(0, MAX_ENRICHED_PRS)
        .map((item) => item.number)
        .filter((num): num is number => typeof num === 'number'),
    );

    const parsedPulls = await Promise.all(
      allRawItems.map((item) =>
        this.mapPullRequestItem(remote, item, activeBranch, enrichmentTargets.has(item.number as number), token),
      ),
    );

    const openPullRequests = parsedPulls.filter((pr) => pr.state === 'open');
    const currentBranchPullRequests = parsedPulls.filter((pr) => pr.matchesCurrentBranch);

    return {
      openPullRequests,
      currentBranchPullRequests,
    };
  }

  private async mapPullRequestItem(
    remote: GitHubRemoteReference,
    item: GitHubPullApiItem,
    activeBranch: string | null,
    enrichDetails: boolean,
    token?: string,
  ): Promise<GitHubPullRequest> {
    const prNumber = typeof item.number === 'number' ? item.number : 0;
    const sourceBranch = typeof item.head?.ref === 'string' ? item.head.ref : 'unknown';
    const targetBranch = typeof item.base?.ref === 'string' ? item.base.ref : 'unknown';
    const headSha = typeof item.head?.sha === 'string' ? item.head.sha : null;
    const state = mapPullRequestState(item.state, item.merged_at);
    const hasRequestedReviewers =
      Array.isArray(item.requested_reviewers) && item.requested_reviewers.length > 0;

    let reviewStatus: PullRequestReviewStatus = 'unknown';
    let checkStatus: PullRequestCheckStatus = 'unknown';

    if (enrichDetails && prNumber > 0) {
      reviewStatus = await this.fetchReviewStatus(
        remote,
        prNumber,
        hasRequestedReviewers,
        token,
      );
      if (headSha) {
        checkStatus = await this.fetchCheckStatus(remote, headSha, token);
      }
    }

    return {
      number: prNumber,
      title: typeof item.title === 'string' ? item.title : `Pull Request #${prNumber}`,
      author: typeof item.user?.login === 'string' ? item.user.login : 'unknown',
      sourceBranch,
      targetBranch,
      state,
      isDraft: item.draft === true,
      reviewStatus,
      checkStatus,
      updatedAtIso:
        typeof item.updated_at === 'string' ? item.updated_at : new Date().toISOString(),
      htmlUrl:
        typeof item.html_url === 'string'
          ? item.html_url
          : `https://github.com/${remote.owner}/${remote.repo}/pull/${prNumber}`,
      matchesCurrentBranch: activeBranch !== null && sourceBranch === activeBranch,
    };
  }

  private async fetchReviewStatus(
    remote: GitHubRemoteReference,
    prNumber: number,
    hasRequestedReviewers: boolean,
    token?: string,
  ): Promise<PullRequestReviewStatus> {
    try {
      const owner = encodeURIComponent(remote.owner);
      const repo = encodeURIComponent(remote.repo);
      const res = await this.apiClient.get<GitHubReviewApiItem[]>(
        `/repos/${owner}/${repo}/pulls/${prNumber}/reviews?per_page=20`,
        token,
      );
      return resolveReviewStatus(Array.isArray(res.data) ? res.data : [], hasRequestedReviewers);
    } catch (error) {
      if (error instanceof GitHubApiError && error.kind === 'rate-limited') {
        throw error;
      }
      return 'unknown';
    }
  }

  private async fetchCheckStatus(
    remote: GitHubRemoteReference,
    headSha: string,
    token?: string,
  ): Promise<PullRequestCheckStatus> {
    const owner = encodeURIComponent(remote.owner);
    const repo = encodeURIComponent(remote.repo);
    const sha = encodeURIComponent(headSha);

    try {
      const checkRunsRes = await this.apiClient.get<GitHubCheckRunsResponse>(
        `/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=20`,
        token,
      );
      const resolved = resolveCheckRunStatus(checkRunsRes.data);
      if (resolved !== null) {
        return resolved;
      }
    } catch (error) {
      if (error instanceof GitHubApiError && error.kind === 'rate-limited') {
        throw error;
      }
    }

    try {
      const statusRes = await this.apiClient.get<GitHubCombinedStatusResponse>(
        `/repos/${owner}/${repo}/commits/${sha}/status`,
        token,
      );
      if (typeof statusRes.data.total_count === 'number' && statusRes.data.total_count > 0) {
        const raw = statusRes.data.state;
        if (raw === 'success') {
          return 'success';
        }
        if (raw === 'failure' || raw === 'error') {
          return 'failure';
        }
        if (raw === 'pending') {
          return 'pending';
        }
      }
    } catch (error) {
      if (error instanceof GitHubApiError && error.kind === 'rate-limited') {
        throw error;
      }
    }

    return 'unknown';
  }
}
