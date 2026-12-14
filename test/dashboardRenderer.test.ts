import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { DashboardViewModel } from '../src/types/git';
import { GitHubDashboardData } from '../src/types/github';
import { renderDashboardHtml } from '../src/ui/dashboardRenderer';

function createBaseModel(github?: GitHubDashboardData): DashboardViewModel {
  return {
    state: {
      kind: 'ready',
      repository: {
        repositoryName: 'gitguard',
        repositoryRoot: '/workspace/gitguard',
        workspaceFolderPath: '/workspace/gitguard',
        branchName: 'feat/phase-3',
        branchState: 'branch',
        headCommitShort: 'abc1234',
        workingTree: {
          isClean: true,
          stagedCount: 0,
          unstagedCount: 0,
          modifiedCount: 0,
          addedCount: 0,
          deletedCount: 0,
          renamedCount: 0,
          untrackedCount: 0,
          conflictedCount: 0,
          totalChangedCount: 0,
          files: [],
        },
        remote: {
          hasRemote: true,
          remoteName: 'origin',
          upstreamName: 'origin/feat/phase-3',
          aheadCount: 0,
          behindCount: 0,
          outgoingCommits: [],
          incomingCommits: [],
          fetchStatus: {
            state: 'succeeded',
            lastAttemptIso: null,
            lastSuccessIso: null,
            errorMessage: null,
          },
        },
        recentCommits: [],
        detectedAtIso: '2026-12-13T12:00:00Z',
      },
    },
    reminders: [],
    remindersEnabled: true,
    github,
  };
}

describe('Stage 5: Dashboard HTML rendering', () => {
  it('renders GitHub disconnected state cleanly with Connect action and strict CSP', () => {
    const html = renderDashboardHtml(
      'vscode-webview://test',
      '0123456789abcdef0123456789abcdef',
      createBaseModel({
        auth: { status: 'disconnected' },
        remoteDetection: {
          status: 'detected',
          primary: {
            remoteName: 'origin',
            owner: 'octo-org',
            repo: 'gitguard',
            sanitizedUrl: 'https://github.com/octo-org/gitguard',
            protocol: 'https',
          },
          allGitHubRemotes: [],
        },
        isLoading: false,
        errorMessage: null,
        rateLimitRemaining: null,
        rateLimitResetIso: null,
        repository: null,
        openPullRequests: [],
        currentBranchPullRequests: [],
        commitHistory: null,
        lastRefreshedIso: null,
      }),
    );

    assert.match(html, /Content-Security-Policy/);
    assert.match(html, /Disconnected/);
    assert.match(html, /data-action="connectGitHub"/);
    assert.match(html, /octo-org\/gitguard/);
    assert.match(html, /1\. Repository Overview/);
    assert.match(html, /6\. Push Reminders/);
  });

  it('renders GitHub connected state with repository, branches, pull requests, and commit history', () => {
    const html = renderDashboardHtml(
      'vscode-webview://test',
      '0123456789abcdef0123456789abcdef',
      createBaseModel({
        auth: {
          status: 'connected',
          username: 'octocat',
          displayName: 'Octo Cat',
          avatarUrl: null,
          authMethod: 'device-flow',
          scopes: ['repo', 'read:user'],
          checkedAtIso: '2026-12-13T12:00:00Z',
        },
        remoteDetection: {
          status: 'detected',
          primary: {
            remoteName: 'origin',
            owner: 'octo-org',
            repo: 'gitguard',
            sanitizedUrl: 'https://github.com/octo-org/gitguard',
            protocol: 'https',
          },
          allGitHubRemotes: [],
        },
        isLoading: false,
        errorMessage: null,
        rateLimitRemaining: 4950,
        rateLimitResetIso: null,
        repository: {
          owner: 'octo-org',
          name: 'gitguard',
          fullName: 'octo-org/gitguard',
          htmlUrl: 'https://github.com/octo-org/gitguard',
          defaultBranch: 'main',
          visibility: 'private',
          updatedAtIso: '2026-12-13T11:00:00Z',
          pushedAtIso: null,
          remoteBranches: [
            { name: 'main', commitShaShort: '1111111', isProtected: true },
            { name: 'feat/phase-3', commitShaShort: 'abc1234', isProtected: false },
          ],
          matchingRemoteBranch: {
            name: 'feat/phase-3',
            commitShaShort: 'abc1234',
            isProtected: false,
          },
          hasMoreBranches: false,
        },
        openPullRequests: [
          {
            number: 7,
            title: 'Phase 3 GitHub Intelligence',
            author: 'octocat',
            sourceBranch: 'feat/phase-3',
            targetBranch: 'main',
            state: 'open',
            isDraft: false,
            reviewStatus: 'approved',
            checkStatus: 'success',
            updatedAtIso: '2026-12-13T11:30:00Z',
            htmlUrl: 'https://github.com/octo-org/gitguard/pull/7',
            matchesCurrentBranch: true,
          },
        ],
        currentBranchPullRequests: [
          {
            number: 7,
            title: 'Phase 3 GitHub Intelligence',
            author: 'octocat',
            sourceBranch: 'feat/phase-3',
            targetBranch: 'main',
            state: 'open',
            isDraft: false,
            reviewStatus: 'approved',
            checkStatus: 'success',
            updatedAtIso: '2026-12-13T11:30:00Z',
            htmlUrl: 'https://github.com/octo-org/gitguard/pull/7',
            matchesCurrentBranch: true,
          },
        ],
        commitHistory: {
          commits: [
            {
              sha: 'abc1234567890',
              shortSha: 'abc1234',
              message: 'Add pull request service',
              authorName: 'Octo Cat',
              authorLogin: 'octocat',
              authoredAtIso: '2026-12-13T11:00:00Z',
              htmlUrl: 'https://github.com/octo-org/gitguard/commit/abc1234',
              branchName: 'feat/phase-3',
            },
          ],
          page: 1,
          perPage: 10,
          hasNextPage: true,
          branchName: 'feat/phase-3',
        },
        lastRefreshedIso: '2026-12-13T12:00:00Z',
      }),
    );

    assert.match(html, /@octocat/);
    assert.match(html, /OAuth Device Flow/);
    assert.match(html, /4950 API left/);
    assert.match(html, /PRIVATE/);
    assert.match(html, /#7/);
    assert.match(html, /Phase 3 GitHub Intelligence/);
    assert.match(html, /Add pull request service/);
    assert.match(html, /data-action="loadCommitPage" data-page="2"/);
  });

  it('renders loading and error states and escapes XSS payloads safely', () => {
    const loadingHtml = renderDashboardHtml(
      'vscode-webview://test',
      '0123456789abcdef0123456789abcdef',
      createBaseModel({
        auth: {
          status: 'invalid',
          reason: 'revoked',
          message: '<script>alert("xss")</script> revoked',
        },
        remoteDetection: {
          status: 'detected',
          primary: {
            remoteName: 'origin',
            owner: 'octo-org',
            repo: '<img src=x onerror=alert(1)>',
            sanitizedUrl: 'https://github.com/octo-org/repo',
            protocol: 'https',
          },
          allGitHubRemotes: [],
        },
        isLoading: true,
        errorMessage: null,
        rateLimitRemaining: 0,
        rateLimitResetIso: null,
        repository: null,
        openPullRequests: [],
        currentBranchPullRequests: [],
        commitHistory: null,
        lastRefreshedIso: null,
      }),
    );

    assert.equal(loadingHtml.includes('<script>alert("xss")</script>'), false);
    assert.equal(loadingHtml.includes('<img src=x onerror=alert(1)>'), false);
    assert.match(loadingHtml, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
    assert.match(loadingHtml, /Loading repository metadata from GitHub API/);

    const errorHtml = renderDashboardHtml(
      'vscode-webview://test',
      '0123456789abcdef0123456789abcdef',
      createBaseModel({
        auth: {
          status: 'connected',
          username: 'octocat',
          displayName: null,
          avatarUrl: null,
          authMethod: 'personal-access-token',
          scopes: [],
          checkedAtIso: '2026-12-13T12:00:00Z',
        },
        remoteDetection: {
          status: 'detected',
          primary: {
            remoteName: 'origin',
            owner: 'octo-org',
            repo: 'gitguard',
            sanitizedUrl: 'https://github.com/octo-org/gitguard',
            protocol: 'https',
          },
          allGitHubRemotes: [],
        },
        isLoading: false,
        errorMessage: 'API rate limit exceeded <script>',
        rateLimitRemaining: 0,
        rateLimitResetIso: null,
        repository: null,
        openPullRequests: [],
        currentBranchPullRequests: [],
        commitHistory: null,
        lastRefreshedIso: null,
      }),
    );

    assert.equal(errorHtml.includes('<script>'), false);
    assert.match(errorHtml, /API rate limit exceeded &lt;script&gt;/);
  });
});
