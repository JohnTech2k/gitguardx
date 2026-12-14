import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { IGitExecutor } from '../src/git/gitExecutor';
import {
  GitHubApiClient,
  GitHubApiError,
  HttpRequestOptions,
  HttpResponse,
  IHttpTransport,
} from '../src/github/githubApiClient';
import {
  GitHubRepositoryService,
  parseGitHubRemoteUrl,
} from '../src/github/githubRepositoryService';

class MockHttpTransport implements IHttpTransport {
  public constructor(
    private readonly handler: (options: HttpRequestOptions) => HttpResponse,
  ) {}

  public async request(options: HttpRequestOptions): Promise<HttpResponse> {
    return this.handler(options);
  }
}

describe('Stage 2: GitHubRepositoryService', () => {
  it('detects HTTPS and SSH GitHub remotes and strips embedded URL credentials', () => {
    const httpsRef = parseGitHubRemoteUrl(
      'origin',
      'https://alice:ghp_secret123@github.com/octo-org/gitguard.git',
    );
    assert.deepEqual(httpsRef, {
      remoteName: 'origin',
      owner: 'octo-org',
      repo: 'gitguard',
      sanitizedUrl: 'https://github.com/octo-org/gitguard',
      protocol: 'https',
    });

    const scpRef = parseGitHubRemoteUrl('upstream', 'git@github.com:octo-org/gitguard.git');
    assert.deepEqual(scpRef, {
      remoteName: 'upstream',
      owner: 'octo-org',
      repo: 'gitguard',
      sanitizedUrl: 'git@github.com:octo-org/gitguard.git',
      protocol: 'ssh',
    });

    const sshRef = parseGitHubRemoteUrl('origin', 'ssh://git@github.com/octo-org/gitguard');
    assert.deepEqual(sshRef, {
      remoteName: 'origin',
      owner: 'octo-org',
      repo: 'gitguard',
      sanitizedUrl: 'ssh://github.com/octo-org/gitguard.git',
      protocol: 'ssh',
    });
  });

  it('rejects non-GitHub remotes and path traversal slugs', () => {
    assert.equal(parseGitHubRemoteUrl('origin', 'https://gitlab.com/org/repo.git'), null);
    assert.equal(parseGitHubRemoteUrl('origin', 'git@bitbucket.org:org/repo.git'), null);
    assert.equal(parseGitHubRemoteUrl('origin', '/tmp/local-bare.git'), null);
    assert.equal(parseGitHubRemoteUrl('origin', 'https://github.com/../secret.git'), null);
  });

  it('handles non-GitHub remotes and multiple remotes when inspecting a repository', async () => {
    const nonGitHubGit: IGitExecutor = {
      async run() {
        return {
          exitCode: 0,
          stdout: 'gitlab\tgit@gitlab.com:team/app.git (fetch)\ngitlab\tgit@gitlab.com:team/app.git (push)\n',
          stderr: '',
          notFound: false,
        };
      },
    };
    const apiClient = new GitHubApiClient(
      new MockHttpTransport(() => ({ statusCode: 200, headers: {}, body: '{}' })),
    );
    const nonGhService = new GitHubRepositoryService(apiClient, nonGitHubGit);
    const nonGhResult = await nonGhService.detectRemotes('/tmp/repo');
    assert.equal(nonGhResult.status, 'non-github-remotes');
    assert.deepEqual(nonGhResult.remoteNames, ['gitlab']);

    const multiRemoteGit: IGitExecutor = {
      async run() {
        return {
          exitCode: 0,
          stdout: [
            'fork\tgit@github.com:dev/gitguard.git (fetch)',
            'origin\thttps://github.com/org/gitguard.git (fetch)',
            'gitlab\thttps://gitlab.com/org/mirror.git (fetch)',
          ].join('\n'),
          stderr: '',
          notFound: false,
        };
      },
    };
    const multiService = new GitHubRepositoryService(apiClient, multiRemoteGit);
    const preferred = await multiService.detectRemotes('/tmp/repo', 'fork');
    assert.equal(preferred.status, 'detected');
    assert.equal(preferred.primary.remoteName, 'fork');
    assert.equal(preferred.allGitHubRemotes.length, 2);

    const defaultOrigin = await multiService.detectRemotes('/tmp/repo', null);
    assert.equal(defaultOrigin.status, 'detected');
    assert.equal(defaultOrigin.primary.remoteName, 'origin');
  });

  it('fetches repository metadata and remote branches and maps active branch', async () => {
    const transport = new MockHttpTransport((req) => {
      if (req.url.endsWith('/repos/octo-org/gitguard')) {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({
            name: 'gitguard',
            full_name: 'octo-org/gitguard',
            html_url: 'https://github.com/octo-org/gitguard',
            default_branch: 'main',
            visibility: 'private',
            updated_at: '2026-12-13T10:00:00Z',
            pushed_at: '2026-12-13T11:00:00Z',
            owner: { login: 'octo-org' },
          }),
        };
      }
      if (req.url.includes('/repos/octo-org/gitguard/branches')) {
        return {
          statusCode: 200,
          headers: { link: '<https://api.github.com/next>; rel="next"' },
          body: JSON.stringify([
            { name: 'main', protected: true, commit: { sha: '11111112222222' } },
            { name: 'feat/phase-3', protected: false, commit: { sha: 'abcdef12345678' } },
          ]),
        };
      }
      return { statusCode: 404, headers: {}, body: '{}' };
    });

    const service = new GitHubRepositoryService(new GitHubApiClient(transport));
    const info = await service.fetchRepositoryInfo(
      {
        remoteName: 'origin',
        owner: 'octo-org',
        repo: 'gitguard',
        sanitizedUrl: 'https://github.com/octo-org/gitguard',
        protocol: 'https',
      },
      'feat/phase-3',
      'branch',
      'ghp_token',
    );

    assert.equal(info.fullName, 'octo-org/gitguard');
    assert.equal(info.visibility, 'private');
    assert.equal(info.defaultBranch, 'main');
    assert.equal(info.remoteBranches.length, 2);
    assert.equal(info.hasMoreBranches, true);
    assert.deepEqual(info.matchingRemoteBranch, {
      name: 'feat/phase-3',
      commitShaShort: 'abcdef1',
      isProtected: false,
    });
  });

  it('surfaces 404 error cleanly when repository metadata is missing', async () => {
    const transport = new MockHttpTransport(() => ({
      statusCode: 404,
      headers: {},
      body: JSON.stringify({ message: 'Not Found' }),
    }));
    const service = new GitHubRepositoryService(new GitHubApiClient(transport));

    await assert.rejects(
      () =>
        service.fetchRepositoryInfo(
          {
            remoteName: 'origin',
            owner: 'octo-org',
            repo: 'missing',
            sanitizedUrl: 'https://github.com/octo-org/missing',
            protocol: 'https',
          },
          'main',
          'branch',
        ),
      (err: unknown) => err instanceof GitHubApiError && err.kind === 'not-found',
    );
  });
});
