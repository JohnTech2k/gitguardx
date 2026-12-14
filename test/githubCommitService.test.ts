import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  GitHubApiClient,
  HttpRequestOptions,
  HttpResponse,
  IHttpTransport,
} from '../src/github/githubApiClient';
import { GitHubCommitService } from '../src/github/githubCommitService';
import { GitHubRemoteReference } from '../src/types/github';

const SAMPLE_REMOTE: GitHubRemoteReference = {
  remoteName: 'origin',
  owner: 'octo-org',
  repo: 'gitguard',
  sanitizedUrl: 'https://github.com/octo-org/gitguard',
  protocol: 'https',
};

class MockHttpTransport implements IHttpTransport {
  public readonly urls: string[] = [];

  public constructor(
    private readonly handler: (options: HttpRequestOptions) => HttpResponse,
  ) {}

  public async request(options: HttpRequestOptions): Promise<HttpResponse> {
    this.urls.push(options.url);
    return this.handler(options);
  }
}

describe('Stage 4: GitHubCommitService', () => {
  it('parses commits, extracts first-line subject, author, date, and pagination metadata', async () => {
    const transport = new MockHttpTransport(() => ({
      statusCode: 200,
      headers: {
        link: '<https://api.github.com/repos/octo-org/gitguard/commits?page=2>; rel="next"',
      },
      body: JSON.stringify([
        {
          sha: 'abcdef1234567890abcdef1234567890abcdef12',
          html_url: 'https://github.com/octo-org/gitguard/commit/abcdef1234567890',
          commit: {
            message: 'feat: add GitHub history\n\nDetailed body omitted from subject',
            author: { name: 'Alice Dev', date: '2026-12-13T09:00:00Z' },
          },
          author: { login: 'alicedev' },
        },
        {
          sha: '1122334455667788990011223344556677889900',
          html_url: 'https://github.com/octo-org/gitguard/commit/1122334455667788',
          commit: {
            message: 'fix: handle empty author login',
            author: { name: 'Bob Builder', date: '2026-12-12T18:30:00Z' },
          },
          author: null,
        },
      ]),
    }));

    const service = new GitHubCommitService(new GitHubApiClient(transport));
    const page1 = await service.fetchCommitHistory(
      SAMPLE_REMOTE,
      { branchName: 'main', page: 1, perPage: 2 },
      'ghp_token',
    );

    assert.match(transport.urls[0], /per_page=2/);
    assert.match(transport.urls[0], /page=1/);
    assert.match(transport.urls[0], /sha=main/);
    assert.equal(page1.page, 1);
    assert.equal(page1.perPage, 2);
    assert.equal(page1.hasNextPage, true);
    assert.equal(page1.branchName, 'main');
    assert.equal(page1.commits.length, 2);

    assert.equal(page1.commits[0].shortSha, 'abcdef1');
    assert.equal(page1.commits[0].message, 'feat: add GitHub history');
    assert.equal(page1.commits[0].authorName, 'Alice Dev');
    assert.equal(page1.commits[0].authorLogin, 'alicedev');
    assert.equal(page1.commits[0].authoredAtIso, '2026-12-13T09:00:00Z');
    assert.equal(page1.commits[1].authorLogin, null);
  });

  it('handles empty repository (HTTP 409) and empty commit arrays cleanly', async () => {
    const empty409 = new MockHttpTransport(() => ({
      statusCode: 409,
      headers: {},
      body: JSON.stringify({ message: 'Git Repository is empty.' }),
    }));
    const service409 = new GitHubCommitService(new GitHubApiClient(empty409));
    const result409 = await service409.fetchCommitHistory(SAMPLE_REMOTE, { page: 1, perPage: 10 });
    assert.deepEqual(result409.commits, []);
    assert.equal(result409.hasNextPage, false);

    const empty200 = new MockHttpTransport(() => ({
      statusCode: 200,
      headers: {},
      body: '[]',
    }));
    const service200 = new GitHubCommitService(new GitHubApiClient(empty200));
    const result200 = await service200.fetchCommitHistory(SAMPLE_REMOTE, { page: 2, perPage: 10 });
    assert.deepEqual(result200.commits, []);
    assert.equal(result200.page, 2);
    assert.equal(result200.hasNextPage, false);
  });
});
