import { IGitExecutor, NodeGitExecutor } from '../git/gitExecutor';
import { BranchState } from '../types/git';
import {
  GitHubBranchInfo,
  GitHubRemoteDetectionResult,
  GitHubRemoteReference,
  GitHubRepositoryInfo,
} from '../types/github';
import { GitHubApiClient } from './githubApiClient';

interface GitHubRepoApiResponse {
  readonly name?: unknown;
  readonly full_name?: unknown;
  readonly html_url?: unknown;
  readonly default_branch?: unknown;
  readonly private?: unknown;
  readonly visibility?: unknown;
  readonly updated_at?: unknown;
  readonly pushed_at?: unknown;
  readonly owner?: {
    readonly login?: unknown;
  };
}

interface GitHubBranchApiItem {
  readonly name?: unknown;
  readonly protected?: unknown;
  readonly commit?: {
    readonly sha?: unknown;
  };
}

const SLUG_REGEX = /^[A-Za-z0-9._-]+$/;
const SCP_SSH_REGEX = /^([^@\s]+@)?github\.com:([^/\s]+)\/([^\s]+?)(?:\.git)?\/?$/i;

function isSafeRepoSegment(segment: string): boolean {
  return Boolean(segment) && segment !== '.' && segment !== '..' && SLUG_REGEX.test(segment);
}

/**
 * Parses a Git remote URL into a GitHubRemoteReference if and only if it points to github.com.
 * Strips embedded credentials from HTTPS/SSH URLs.
 */
export function parseGitHubRemoteUrl(
  remoteName: string,
  rawUrl: string,
): GitHubRemoteReference | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  // Handle SCP-style SSH URL: git@github.com:owner/repo.git
  const scpMatch = SCP_SSH_REGEX.exec(trimmed);
  if (scpMatch) {
    const owner = scpMatch[2];
    const repo = scpMatch[3].replace(/\.git$/i, '');
    if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
      return null;
    }
    return {
      remoteName,
      owner,
      repo,
      sanitizedUrl: `git@github.com:${owner}/${repo}.git`,
      protocol: 'ssh',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.hostname.toLowerCase() !== 'github.com') {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
    return null;
  }

  const segments = parsed.pathname
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((s) => s.length > 0);

  if (segments.length !== 2) {
    return null;
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
    return null;
  }

  const protocol: 'https' | 'ssh' = parsed.protocol === 'ssh:' ? 'ssh' : 'https';
  const sanitizedUrl =
    protocol === 'ssh'
      ? `ssh://github.com/${owner}/${repo}.git`
      : `https://github.com/${owner}/${repo}`;

  return {
    remoteName,
    owner,
    repo,
    sanitizedUrl,
    protocol,
  };
}

/**
 * Parses `git remote -v` output into ordered remote name -> URL pairs (preferring fetch URLs).
 */
export function parseGitRemotesVerbose(rawOutput: string): Array<{
  readonly name: string;
  readonly url: string;
}> {
  const byName = new Map<string, { url: string; isFetch: boolean }>();
  const lines = rawOutput.split(/\r?\n/);

  for (const line of lines) {
    const match = /^(\S+)\t(.+?)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!match) {
      continue;
    }
    const name = match[1];
    const url = match[2];
    const isFetch = match[3] === 'fetch';
    const existing = byName.get(name);
    if (!existing || (isFetch && !existing.isFetch)) {
      byName.set(name, { url, isFetch });
    }
  }

  return Array.from(byName.entries()).map(([name, entry]) => ({
    name,
    url: entry.url,
  }));
}

/**
 * Detects GitHub remotes and fetches repository/branch metadata via the GitHub REST API.
 */
export class GitHubRepositoryService {
  public constructor(
    private readonly apiClient: GitHubApiClient,
    private readonly gitExecutor: IGitExecutor = new NodeGitExecutor(),
  ) {}

  public async detectRemotes(
    repositoryRoot: string,
    preferredRemoteName: string | null = null,
  ): Promise<GitHubRemoteDetectionResult> {
    const result = await this.gitExecutor.run(['remote', '-v'], repositoryRoot);
    if (result.exitCode !== 0) {
      return {
        status: 'error',
        message: result.stderr.trim() || 'Failed to inspect Git remotes.',
      };
    }

    const remotes = parseGitRemotesVerbose(result.stdout);
    if (remotes.length === 0) {
      return {
        status: 'no-remotes',
        message: 'No Git remotes are configured for this repository.',
      };
    }

    const gitHubRemotes: GitHubRemoteReference[] = [];
    for (const remote of remotes) {
      const parsed = parseGitHubRemoteUrl(remote.name, remote.url);
      if (parsed) {
        gitHubRemotes.push(parsed);
      }
    }

    if (gitHubRemotes.length === 0) {
      return {
        status: 'non-github-remotes',
        remoteNames: remotes.map((r) => r.name),
        message: `Configured remote(s) (${remotes.map((r) => r.name).join(', ')}) are not hosted on github.com.`,
      };
    }

    const primary =
      (preferredRemoteName
        ? gitHubRemotes.find((r) => r.remoteName === preferredRemoteName)
        : undefined) ??
      gitHubRemotes.find((r) => r.remoteName === 'origin') ??
      gitHubRemotes.find((r) => r.remoteName === 'upstream') ??
      gitHubRemotes[0];

    return {
      status: 'detected',
      primary,
      allGitHubRemotes: gitHubRemotes,
    };
  }

  public async fetchRepositoryInfo(
    remote: GitHubRemoteReference,
    currentBranchName: string,
    branchState: BranchState,
    token?: string,
  ): Promise<GitHubRepositoryInfo> {
    const owner = encodeURIComponent(remote.owner);
    const repo = encodeURIComponent(remote.repo);

    const [repoRes, branchesRes] = await Promise.all([
      this.apiClient.get<GitHubRepoApiResponse>(`/repos/${owner}/${repo}`, token),
      this.apiClient.get<GitHubBranchApiItem[]>(
        `/repos/${owner}/${repo}/branches?per_page=50&page=1`,
        token,
      ),
    ]);

    const repoData = repoRes.data;
    const rawVisibility = repoData.visibility;
    const visibility: GitHubRepositoryInfo['visibility'] =
      rawVisibility === 'public' || rawVisibility === 'private' || rawVisibility === 'internal'
        ? rawVisibility
        : typeof repoData.private === 'boolean'
          ? repoData.private
            ? 'private'
            : 'public'
          : 'unknown';

    const remoteBranches: GitHubBranchInfo[] = Array.isArray(branchesRes.data)
      ? branchesRes.data
          .filter((item): item is GitHubBranchApiItem => Boolean(item && typeof item.name === 'string'))
          .map((item) => {
            const sha = typeof item.commit?.sha === 'string' ? item.commit.sha : '';
            return {
              name: item.name as string,
              commitShaShort: sha ? sha.slice(0, 7) : 'unknown',
              isProtected: item.protected === true,
            };
          })
      : [];

    const matchingRemoteBranch =
      branchState === 'branch'
        ? remoteBranches.find((b) => b.name === currentBranchName) ?? null
        : null;

    const linkHeader = branchesRes.headers.link ?? '';
    const hasMoreBranches = linkHeader.includes('rel="next"');

    const resolvedOwner =
      typeof repoData.owner?.login === 'string' ? repoData.owner.login : remote.owner;
    const resolvedName = typeof repoData.name === 'string' ? repoData.name : remote.repo;

    return {
      owner: resolvedOwner,
      name: resolvedName,
      fullName:
        typeof repoData.full_name === 'string'
          ? repoData.full_name
          : `${resolvedOwner}/${resolvedName}`,
      htmlUrl:
        typeof repoData.html_url === 'string'
          ? repoData.html_url
          : `https://github.com/${resolvedOwner}/${resolvedName}`,
      defaultBranch:
        typeof repoData.default_branch === 'string' ? repoData.default_branch : 'main',
      visibility,
      updatedAtIso: typeof repoData.updated_at === 'string' ? repoData.updated_at : null,
      pushedAtIso: typeof repoData.pushed_at === 'string' ? repoData.pushed_at : null,
      remoteBranches,
      matchingRemoteBranch,
      hasMoreBranches,
    };
  }
}
