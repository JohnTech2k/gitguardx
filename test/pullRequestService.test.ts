import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  GitHubApiClient,
  GitHubApiError,
  HttpRequestOptions,
  HttpResponse,
  IHttpTransport,
} from '../src/github/githubApiClient';
import { PullRequestService } from '../src/github/pullRequestService';
import { GitHubRemoteReference } from '../src/types/github';

const SAMPLE_REMOTE: GitHubRemoteReference = {
  remoteName: 'origin',
  owner: 'octo-org',
  repo: 'gitguard',
  sanitizedUrl: 'https://github.com/octo-org/gitguard',
  protocol: 'https',
};

class MockHttpTransport implements IHttpTransport {
  public constructor(
    private readonly handler: (options: HttpRequestOptions) => HttpResponse,
  ) {}

  public async request(options: HttpRequestOptions): Promise<HttpResponse> {
    return this.handler(options);
  }
}

describe('Stage 3: PullRequestService', () => {
  it('parses open, draft, and current-branch pull requests with reviews and check status', async () => {
    const transport = new MockHttpTransport((req) => {
      if (req.url.includes('/pulls?state=open')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify([
            {
              number: 42,
              title: 'feat: conflict engine prep',
              state: 'open',
              draft: false,
              merged_at: null,
              updated_at: '2026-12-13T12:00:00Z',
              html_url: 'https://github.com/octo-org/gitguard/pull/42',
              user: { login: 'alice' },
              head: { ref: 'feat/phase-3', sha: 'sha42' },
              base: { ref: 'main' },
              requested_reviewers: [],
            },
            {
              number: 43,
              title: 'wip: dashboard styling',
              state: 'open',
              draft: true,
              merged_at: null,
              updated_at: '2026-12-13T11:30:00Z',
              html_url: 'https://github.com/octo-org/gitguard/pull/43',
              user: { login: 'bob' },
              head: { ref: 'feat/ui', sha: 'sha43' },
              base: { ref: 'main' },
              requested_reviewers: [{ login: 'alice' }],
            },
          ]),
        };
      }
      if (req.url.endsWith('/pulls/42/reviews?per_page=20')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify([{ user: { login: 'bob' }, state: 'APPROVED' }]),
        };
      }
      if (req.url.endsWith('/pulls/43/reviews?per_page=20')) {
        return { statusCode: 200, headers: {}, body: '[]' };
      }
      if (req.url.includes('/commits/sha42/check-runs')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({
            check_runs: [{ status: 'completed', conclusion: 'success' }],
          }),
        };
      }
      if (req.url.includes('/commits/sha43/check-runs')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({
            check_runs: [{ status: 'in_progress', conclusion: null }],
          }),
        };
      }
      return { statusCode: 404, headers: {}, body: '{}' };
    });

    const service = new PullRequestService(new GitHubApiClient(transport));
    const result = await service.fetchPullRequests(
      SAMPLE_REMOTE,
      'feat/phase-3',
      'branch',
      'ghp_token',
    );

    assert.equal(result.openPullRequests.length, 2);
    assert.equal(result.currentBranchPullRequests.length, 1);

    const pr42 = result.openPullRequests[0];
    assert.equal(pr42.number, 42);
    assert.equal(pr42.state, 'open');
    assert.equal(pr42.isDraft, false);
    assert.equal(pr42.reviewStatus, 'approved');
    assert.equal(pr42.checkStatus, 'success');
    assert.equal(pr42.matchesCurrentBranch, true);

    const pr43 = result.openPullRequests[1];
    assert.equal(pr43.isDraft, true);
    assert.equal(pr43.reviewStatus, 'review_required');
    assert.equal(pr43.checkStatus, 'pending');
    assert.equal(pr43.matchesCurrentBranch, false);
  });

  it('handles empty open pull request list and detects merged/closed current-branch PRs', async () => {
    const transport = new MockHttpTransport((req) => {
      if (req.url.includes('/pulls?state=open')) {
        return { statusCode: 200, headers: {}, body: '[]' };
      }
      if (req.url.includes('/pulls?state=all')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify([
            {
              number: 39,
              title: 'fix: merged feature',
              state: 'closed',
              draft: false,
              merged_at: '2026-12-12T18:00:00Z',
              updated_at: '2026-12-12T18:00:00Z',
              html_url: 'https://github.com/octo-org/gitguard/pull/39',
              user: { login: 'alice' },
              head: { ref: 'feat/done', sha: 'sha39' },
              base: { ref: 'main' },
            },
            {
              number: 38,
              title: 'chore: closed draft',
              state: 'closed',
              draft: false,
              merged_at: null,
              updated_at: '2026-12-11T10:00:00Z',
              html_url: 'https://github.com/octo-org/gitguard/pull/38',
              user: { login: 'alice' },
              head: { ref: 'feat/done', sha: 'sha38' },
              base: { ref: 'main' },
            },
          ]),
        };
      }
      return { statusCode: 200, headers: {}, body: '[]' };
    });

    const service = new PullRequestService(new GitHubApiClient(transport));
    const result = await service.fetchPullRequests(SAMPLE_REMOTE, 'feat/done', 'branch');

    assert.equal(result.openPullRequests.length, 0);
    assert.equal(result.currentBranchPullRequests.length, 2);
    assert.equal(result.currentBranchPullRequests[0].state, 'merged');
    assert.equal(result.currentBranchPullRequests[1].state, 'closed');
  });

  it('surfaces rate limit errors with reset timestamp', async () => {
    const transport = new MockHttpTransport(() => ({
      statusCode: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1797168000',
      },
      body: JSON.stringify({ message: 'API rate limit exceeded' }),
    }));

    const service = new PullRequestService(new GitHubApiClient(transport));
    await assert.rejects(
      () => service.fetchPullRequests(SAMPLE_REMOTE, 'main', 'branch'),
      (err: unknown) => err instanceof GitHubApiError && err.kind === 'rate-limited',
    );
  });
});
