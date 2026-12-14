import {
  GitHubCommitHistoryPage,
  GitHubCommitItem,
  GitHubRemoteReference,
} from '../types/github';
import { GitHubApiClient, GitHubApiError } from './githubApiClient';

interface GitHubCommitApiItem {
  readonly sha?: unknown;
  readonly html_url?: unknown;
  readonly commit?: {
    readonly message?: unknown;
    readonly author?: {
      readonly name?: unknown;
      readonly date?: unknown;
    };
    readonly committer?: {
      readonly date?: unknown;
    };
  };
  readonly author?: {
    readonly login?: unknown;
  } | null;
}

export interface FetchCommitHistoryOptions {
  readonly branchName?: string | null;
  readonly page?: number;
  readonly perPage?: number;
}

const DEFAULT_PER_PAGE = 10;
const MAX_PER_PAGE = 50;

function extractCommitSubject(rawMessage: unknown): string {
  if (typeof rawMessage !== 'string') {
    return '(no commit message)';
  }
  const firstLine = rawMessage.split(/\r?\n/, 1)[0]?.trim();
  return firstLine || '(no commit message)';
}

/**
 * Fetches paginated commit history from the GitHub REST API (distinct from local Git log).
 */
export class GitHubCommitService {
  public constructor(private readonly apiClient: GitHubApiClient) {}

  public async fetchCommitHistory(
    remote: GitHubRemoteReference,
    options: FetchCommitHistoryOptions = {},
    token?: string,
  ): Promise<GitHubCommitHistoryPage> {
    const page = Math.max(1, options.page ?? 1);
    const perPage = Math.min(MAX_PER_PAGE, Math.max(1, options.perPage ?? DEFAULT_PER_PAGE));
    const branchName = options.branchName?.trim() ? options.branchName.trim() : null;

    const owner = encodeURIComponent(remote.owner);
    const repo = encodeURIComponent(remote.repo);
    const params = new URLSearchParams({
      per_page: String(perPage),
      page: String(page),
    });
    if (branchName) {
      params.set('sha', branchName);
    }

    try {
      const response = await this.apiClient.get<GitHubCommitApiItem[]>(
        `/repos/${owner}/${repo}/commits?${params.toString()}`,
        token,
      );

      const items = Array.isArray(response.data) ? response.data : [];
      const commits: GitHubCommitItem[] = items
        .filter((item): item is GitHubCommitApiItem => typeof item?.sha === 'string')
        .map((item) => {
          const sha = item.sha as string;
          const authoredAtIso =
            typeof item.commit?.author?.date === 'string'
              ? item.commit.author.date
              : typeof item.commit?.committer?.date === 'string'
                ? item.commit.committer.date
                : '';

          return {
            sha,
            shortSha: sha.slice(0, 7),
            message: extractCommitSubject(item.commit?.message),
            authorName:
              typeof item.commit?.author?.name === 'string'
                ? item.commit.author.name
                : typeof item.author?.login === 'string'
                  ? item.author.login
                  : 'unknown',
            authorLogin: typeof item.author?.login === 'string' ? item.author.login : null,
            authoredAtIso,
            htmlUrl:
              typeof item.html_url === 'string'
                ? item.html_url
                : `https://github.com/${remote.owner}/${remote.repo}/commit/${sha}`,
            branchName,
          };
        });

      const linkHeader = response.headers.link ?? '';
      const hasNextPage = linkHeader.includes('rel="next"');

      return {
        commits,
        page,
        perPage,
        hasNextPage,
        branchName,
      };
    } catch (error) {
      // Empty GitHub repositories return HTTP 409 ("Git Repository is empty.").
      if (error instanceof GitHubApiError && error.statusCode === 409) {
        return {
          commits: [],
          page,
          perPage,
          hasNextPage: false,
          branchName,
        };
      }
      throw error;
    }
  }
}
