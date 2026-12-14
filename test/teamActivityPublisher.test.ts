import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { GitCommandResult, IGitExecutor } from '../src/git/gitExecutor';
import { ISecretStore } from '../src/github/githubAuthService';
import { TeamActivityPublisher } from '../src/team/teamActivityPublisher';
import {
  ITeamHttpTransport,
  TeamApiClient,
  TeamHttpRequestOptions,
  TeamHttpResponse,
} from '../src/team/teamApiClient';
import { TeamAuthService } from '../src/team/teamAuthService';
import { ITeamConsentStore, TeamConsentService } from '../src/team/teamConsentService';
import { IRealtimeSocket, TeamRealtimeClient } from '../src/team/teamRealtimeClient';
import { IWorkspaceSelectionStore, TeamWorkspaceManager } from '../src/team/teamWorkspaceManager';
import { RepositorySnapshot } from '../src/types/git';
import { TeamWorkspaceBundle } from '../src/types/team';

class MemorySecretStore implements ISecretStore {
  public readonly map = new Map<string, string>();
  public async get(key: string) {
    return this.map.get(key);
  }
  public async store(key: string, value: string) {
    this.map.set(key, value);
  }
  public async delete(key: string) {
    this.map.delete(key);
  }
}

class MemoryMementoStore implements ITeamConsentStore, IWorkspaceSelectionStore {
  public readonly map = new Map<string, unknown>();
  public get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  public async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.map.delete(key);
    } else {
      this.map.set(key, value);
    }
  }
}

class MockSocket implements IRealtimeSocket {
  public readyState = 1;
  public readonly sentMessages: string[] = [];
  public onOpenHandler: (() => void) | undefined;

  public send(data: string): void {
    this.sentMessages.push(data);
  }
  public close(): void {
    this.readyState = 3;
  }
  public onOpen(handler: () => void): void {
    this.onOpenHandler = handler;
  }
  public onMessage(): void {}
  public onClose(): void {}
  public onError(): void {}
  public onUnexpectedResponse(): void {}
}

class RecordingGitExecutor implements IGitExecutor {
  public readonly calls: string[][] = [];
  public constructor(private readonly diffOutput: string = '') {}

  public async run(args: readonly string[]): Promise<GitCommandResult> {
    this.calls.push([...args]);
    if (args[0] === 'diff') {
      return { exitCode: 0, stdout: this.diffOutput, stderr: '', notFound: false };
    }
    return { exitCode: 0, stdout: '', stderr: '', notFound: false };
  }
}

function makeBundle(options: {
  readonly id: string;
  readonly name: string;
  readonly hashFilePaths?: boolean;
  readonly sharingPaused?: boolean;
}): TeamWorkspaceBundle {
  return {
    workspace: {
      id: options.id,
      name: options.name,
      repoCanonicalId: 'github.com/octo/gitguardx',
      defaultTargetBranch: 'main',
      hashFilePaths: options.hashFilePaths ?? false,
      presenceTtlSeconds: 300,
      activityRetentionHours: 24,
      createdBy: 'dev-1',
      createdAt: '2026-12-14T00:00:00Z',
    },
    membership: {
      workspaceId: options.id,
      developerId: 'dev-1',
      role: 'admin',
      sharingPaused: options.sharingPaused ?? false,
      joinedAt: '2026-12-14T00:00:00Z',
    },
  };
}

function makeSnapshot(options: {
  readonly branchName?: string;
  readonly files?: RepositorySnapshot['workingTree']['files'];
  readonly upstreamName?: string | null;
  readonly aheadCount?: number | null;
  readonly behindCount?: number | null;
} = {}): RepositorySnapshot {
  const files = options.files ?? [
    {
      path: 'src/team/feature.ts',
      indexStatus: 'M',
      worktreeStatus: '.',
      staged: true,
      unstaged: false,
      untracked: false,
      conflicted: false,
      kind: 'modified',
    },
  ];
  return {
    repositoryName: 'Gitguard',
    repositoryRoot: '/repo/gitguard',
    workspaceFolderPath: '/repo/gitguard',
    branchName: options.branchName ?? 'feature/stage-4',
    branchState: 'branch',
    headCommitShort: 'a1b2c3d',
    workingTree: {
      isClean: files.length === 0,
      stagedCount: files.filter((f) => f.staged).length,
      unstagedCount: files.filter((f) => f.unstaged).length,
      modifiedCount: files.filter((f) => f.kind === 'modified').length,
      addedCount: files.filter((f) => f.kind === 'added').length,
      deletedCount: files.filter((f) => f.kind === 'deleted').length,
      renamedCount: files.filter((f) => f.kind === 'renamed').length,
      untrackedCount: files.filter((f) => f.kind === 'untracked').length,
      conflictedCount: files.filter((f) => f.kind === 'conflicted').length,
      totalChangedCount: files.length,
      files,
    },
    remote: {
      hasRemote: options.upstreamName !== null,
      remoteName: options.upstreamName === null ? null : 'origin',
      upstreamName: options.upstreamName === undefined ? 'origin/feature/stage-4' : options.upstreamName,
      aheadCount: options.aheadCount === undefined ? 1 : options.aheadCount,
      behindCount: options.behindCount === undefined ? 0 : options.behindCount,
      outgoingCommits: [],
      incomingCommits: [],
      fetchStatus: { state: 'idle', lastAttemptIso: null, lastSuccessIso: null, errorMessage: null },
    },
    recentCommits: [],
    detectedAtIso: '2026-12-14T00:00:00Z',
  };
}

function assertNoProhibitedPayloadContent(rawJson: string): void {
  const prohibitedKeys = [
    'sourceCode',
    'fileContent',
    'fileContents',
    'diff',
    'rawDiff',
    'hunk',
    'hunks',
    'patch',
    'keystrokes',
    'sessionToken',
    'githubToken',
  ];
  for (const key of prohibitedKeys) {
    assert.equal(rawJson.includes(`"${key}"`), false, `Prohibited key "${key}" leaked into payload`);
  }
}

async function createConnectedHarness(options: {
  readonly bundles: TeamWorkspaceBundle[];
  readonly hashFilePaths?: boolean;
  readonly gitDiffOutput?: string;
  readonly failNextCalls?: number;
}) {
  const secrets = new MemorySecretStore();
  const memento = new MemoryMementoStore();
  const authService = new TeamAuthService(secrets);
  const consentService = new TeamConsentService(memento);
  const recordedRequests: TeamHttpRequestOptions[] = [];
  const sockets: MockSocket[] = [];
  let remainingFailures = options.failNextCalls ?? 0;

  const transport: ITeamHttpTransport = {
    async request(req): Promise<TeamHttpResponse> {
      recordedRequests.push(req);
      if (req.body && !req.url.endsWith('/auth/github-exchange')) {
        assertNoProhibitedPayloadContent(req.body);
      }

      if (remainingFailures > 0 && !req.url.endsWith('/auth/github-exchange') && !req.url.endsWith('/workspaces')) {
        remainingFailures -= 1;
        throw new Error('connect ECONNREFUSED 127.0.0.1:8787');
      }

      if (req.url.endsWith('/auth/github-exchange')) {
        return {
          statusCode: 200,
          body: JSON.stringify({
            sessionToken: 'ggx_sess_test_token_123456',
            expiresAtIso: '2099-01-01T00:00:00Z',
            clientInstanceId: 'ggx-ide-instance-1',
            developer: { id: 'dev-1', username: 'alice', displayName: 'Alice' },
          }),
        };
      }
      if (req.url.endsWith('/workspaces')) {
        return { statusCode: 200, body: JSON.stringify({ workspaces: options.bundles }) };
      }
      if (req.url.includes('/workspaces/') && req.method === 'GET' && !req.url.endsWith('/state')) {
        const wsId = req.url.split('/').pop()!;
        const found = options.bundles.find((b) => b.workspace.id === wsId) ?? options.bundles[0];
        return { statusCode: 200, body: JSON.stringify({ bundle: found }) };
      }
      if (req.url.endsWith('/sharing')) {
        const parsed = JSON.parse(req.body ?? '{}') as { sharingPaused: boolean };
        const wsId = req.url.split('/').slice(-2)[0];
        const found = options.bundles.find((b) => b.workspace.id === wsId) ?? options.bundles[0];
        return {
          statusCode: 200,
          body: JSON.stringify({
            membership: { ...found.membership, sharingPaused: parsed.sharingPaused },
          }),
        };
      }
      if (req.url.endsWith('/leave')) {
        return { statusCode: 200, body: JSON.stringify({ left: true }) };
      }
      if (req.url.endsWith('/presence')) {
        return { statusCode: 200, body: JSON.stringify({ presence: {} }) };
      }
      if (req.url.endsWith('/activity') && req.method === 'PUT') {
        return { statusCode: 200, body: JSON.stringify({ overlaps: [] }) };
      }
      if (req.url.endsWith('/activity') && req.method === 'DELETE') {
        return { statusCode: 200, body: JSON.stringify({ cleared: true, overlaps: [] }) };
      }
      return { statusCode: 200, body: '{}' };
    },
  };

  const apiClient = new TeamApiClient(transport);
  const wsA = options.bundles[0];
  await memento.update('gitguard.team.selectedWorkspaceId', wsA.workspace.id);

  let publisher!: TeamActivityPublisher;
  const manager = new TeamWorkspaceManager(
    authService,
    apiClient,
    memento,
    {
      enabled: true,
      serverUrl: 'https://team.gitguard.example',
      allowLocalHttp: false,
      pollingIntervalSeconds: 30,
    },
    undefined,
    (client, callbacks) =>
      new TeamRealtimeClient(client, callbacks, () => {
        const sock = new MockSocket();
        sockets.push(sock);
        return sock;
      }),
  );

  const gitExec = new RecordingGitExecutor(options.gitDiffOutput ?? '');
  publisher = new TeamActivityPublisher(
    authService,
    authService,
    apiClient,
    consentService,
    () => manager.currentState,
    gitExec,
    {
      debounceMs: 0,
      minPublishIntervalMs: 0,
      retryDelaysMs: [10],
      getAllowLocalHttp: () => manager.currentSettings.allowLocalHttp,
    },
  );

  manager.setLifecycleHooks({
    onBeforeWorkspaceDeactivate: async (workspaceId, reason) => {
      await publisher.stopAndClear({
        workspaceId,
        reason,
        serverUrl: manager.currentSettings.serverUrl,
        allowLocalHttp: manager.currentSettings.allowLocalHttp,
      });
    },
  });

  await manager.connectAccount('https://team.gitguard.example', 'ghp_1234567890abcdef', false);

  return { secrets, authService, consentService, manager, publisher, recordedRequests, sockets, gitExec, apiClient };
}

describe('Phase 4 Stage 4: TeamActivityPublisher & Lifecycle Privacy', () => {
  const wsAId = '11111111-1111-4111-8111-111111111111';
  const wsBId = '22222222-2222-4222-8222-222222222222';

  it('publishes zero activity without consent or while paused, and inspects serialized HTTP & WS payloads', async () => {
    const h = await createConnectedHarness({
      bundles: [makeBundle({ id: wsAId, name: 'Workspace A' })],
      gitDiffOutput: 'M\0src/committed.ts\0',
    });

    const beforeCount = h.recordedRequests.length;
    await h.publisher.onRepositorySnapshot(makeSnapshot(), { immediate: true });
    await h.publisher.publishLatestNow();
    assert.equal(h.recordedRequests.length, beforeCount);

    // Grant explicit consent -> publishes metadata cleanly with outgoing committed files.
    await h.consentService.grantConsent(wsAId, 'relative-path');
    const published = await h.publisher.publishLatestNow();
    assert.equal(published, true);

    const presenceReq = h.recordedRequests.find((r) => r.url.endsWith('/presence'));
    const activityReq = h.recordedRequests.find(
      (r) => r.url.endsWith('/activity') && r.method === 'PUT',
    );
    assert.ok(presenceReq?.body);
    assert.ok(activityReq?.body);

    const activityPayload = JSON.parse(activityReq.body) as {
      branchName: string;
      files: Array<{ pathKey: string; scope: string; isHashed: boolean }>;
    };
    assert.equal(activityPayload.branchName, 'feature/stage-4');
    assert.deepEqual(
      activityPayload.files.map((f) => `${f.scope}:${f.pathKey}:${f.isHashed}`),
      ['working_tree:src/team/feature.ts:false', 'unpushed_commit:src/committed.ts:false'],
    );

    // Verify any WS messages sent contain no prohibited fields.
    for (const sock of h.sockets) {
      for (const msg of sock.sentMessages) {
        assertNoProhibitedPayloadContent(msg);
      }
    }

    // Repeated identical snapshot -> no duplicate HTTP calls.
    const countAfterFirst = h.recordedRequests.length;
    const dupResult = await h.publisher.publishLatestNow();
    assert.equal(dupResult, true);
    assert.equal(h.recordedRequests.length, countAfterFirst);

    // Pause sharing -> clears server activity and blocks further publishing.
    await h.consentService.setPaused(wsAId, true);
    await h.manager.setSharingPaused(true);
    assert.ok(
      h.recordedRequests.some((r) => r.url.endsWith(`/${wsAId}/activity`) && r.method === 'DELETE'),
    );
    const countWhilePaused = h.recordedRequests.length;
    const pausedPublish = await h.publisher.publishLatestNow();
    assert.equal(pausedPublish, false);
    assert.equal(h.recordedRequests.length, countWhilePaused);

    h.publisher.dispose();
    h.manager.dispose();
  });

  it('clears stale activity on clean working trees, disables cleanly, and clears on leave or workspace switch', async () => {
    const h = await createConnectedHarness({
      bundles: [
        makeBundle({ id: wsAId, name: 'Workspace A' }),
        makeBundle({ id: wsBId, name: 'Workspace B' }),
      ],
    });

    await h.consentService.grantConsent(wsAId, 'relative-path');
    h.publisher.onRepositorySnapshot(makeSnapshot());
    await h.publisher.publishLatestNow();

    // Clean working tree + no upstream -> sends syncFileActivity with files: [] to clear stale files,
    // safe presence counts (0/0), and triggers zero outgoing git diff commands.
    const gitCallsBeforeNoUpstream = h.gitExec.calls.length;
    h.publisher.onRepositorySnapshot(
      makeSnapshot({ files: [], upstreamName: null, aheadCount: null, behindCount: null }),
    );
    await h.publisher.publishLatestNow();

    const syncBodies = h.recordedRequests
      .filter((r) => r.url.endsWith('/activity') && r.method === 'PUT')
      .map((r) => JSON.parse(r.body ?? '{}'));
    assert.equal(syncBodies.length, 2);
    assert.deepEqual(syncBodies[1].files, []);

    const presenceBodies = h.recordedRequests
      .filter((r) => r.url.endsWith('/presence'))
      .map((r) => JSON.parse(r.body ?? '{}'));
    const cleanPresence = presenceBodies[presenceBodies.length - 1];
    assert.equal(cleanPresence.aheadCount, 0);
    assert.equal(cleanPresence.behindCount, 0);
    assert.equal(cleanPresence.baseBranch, 'main');
    assert.equal(h.gitExec.calls.length, gitCallsBeforeNoUpstream);

    // Switching from workspace A -> workspace B clears workspace A and never publishes to B (no consent on B).
    await h.manager.switchWorkspace(wsBId);
    assert.ok(
      h.recordedRequests.some((r) => r.url.endsWith(`/${wsAId}/activity`) && r.method === 'DELETE'),
    );
    const countAtSwitch = h.recordedRequests.length;
    const pubB = await h.publisher.publishLatestNow();
    assert.equal(pubB, false);
    assert.equal(h.recordedRequests.length, countAtSwitch);

    // Enable consent on B, publish, then leave B -> activity DELETE sent before POST /leave.
    await h.consentService.grantConsent(wsBId, 'relative-path');
    h.publisher.onRepositorySnapshot(makeSnapshot());
    await h.publisher.publishLatestNow();
    await h.manager.leaveSelectedWorkspace();
    const bDeleteIdx = h.recordedRequests.findIndex(
      (r) => r.url.endsWith(`/${wsBId}/activity`) && r.method === 'DELETE',
    );
    const bLeaveIdx = h.recordedRequests.findIndex(
      (r) => r.url.endsWith(`/${wsBId}/leave`) && r.method === 'POST',
    );
    assert.ok(bDeleteIdx >= 0 && bLeaveIdx > bDeleteIdx);

    // Disabling sharing explicitly clears activity and updates status to off.
    await h.publisher.stopAndClear({ workspaceId: wsBId });
    assert.equal(h.publisher.currentStatus.status, 'off');

    h.publisher.dispose();
    h.manager.dispose();
  });

  it('refuses plaintext fallback in HMAC mode, handles network failures safely without breaking Personal Mode, preserves distinct IDE instances, and disposes idempotently', async () => {
    const strictWs = makeBundle({ id: wsAId, name: 'Strict Workspace', hashFilePaths: true });
    const h = await createConnectedHarness({
      bundles: [strictWs],
      failNextCalls: 1,
    });

    await h.consentService.grantConsent(wsAId, 'hmac-blind-index');
    h.publisher.onRepositorySnapshot(makeSnapshot());

    // No HMAC key provisioned -> must mark hmac-unavailable and NEVER transmit plaintext file paths.
    const noKeyPublished = await h.publisher.publishLatestNow();
    assert.equal(noKeyPublished, false);
    assert.equal(h.publisher.currentStatus.status, 'hmac-unavailable');
    assert.equal(
      h.recordedRequests.some((r) => r.url.endsWith('/activity') && r.method === 'PUT'),
      false,
    );

    // Provision out-of-band key -> first call fails transiently (retry test), second attempt succeeds cleanly.
    await h.authService.setWorkspacePathKey(wsAId, 'shared-team-hmac-secret-2026');
    const firstAttempt = await h.publisher.publishLatestNow();
    assert.equal(firstAttempt, false);
    assert.ok(h.publisher.currentStatus.lastError?.includes('ECONNREFUSED'));

    await new Promise((resolve) => setTimeout(resolve, 40));
    const syncReq = h.recordedRequests.find((r) => r.url.endsWith('/activity') && r.method === 'PUT');
    assert.ok(syncReq?.body);
    assert.equal(syncReq.body.includes('src/team/feature.ts'), false);
    const parsedSync = JSON.parse(syncReq.body) as {
      files: Array<{ pathKey: string; isHashed: boolean }>;
    };
    assert.equal(parsedSync.files[0].isHashed, true);
    assert.ok(parsedSync.files[0].pathKey.startsWith('hmac:'));

    // Two distinct IDE instances retain separate clientInstanceIds in SecretStorage.
    const secondSecrets = new MemorySecretStore();
    const secondAuth = new TeamAuthService(secondSecrets);
    const instance1 = await h.authService.getOrCreateClientInstanceId();
    const instance2 = await secondAuth.getOrCreateClientInstanceId();
    assert.notEqual(instance1, instance2);

    // Disposing is idempotent and clears timers/listeners without throwing.
    h.publisher.dispose();
    h.publisher.dispose();
    h.manager.dispose();
  });

  it('prevents stale in-flight publishes across workspace switches, clears on disable, and stops timers on dispose', async () => {
    const h = await createConnectedHarness({
      bundles: [
        makeBundle({ id: wsAId, name: 'Workspace A' }),
        makeBundle({ id: wsBId, name: 'Workspace B' }),
      ],
    });
    await h.consentService.grantConsent(wsAId, 'relative-path');
    h.publisher.onRepositorySnapshot(makeSnapshot());

    // Publish once then explicitly disable consent + stopAndClear -> DELETE sent.
    await h.publisher.publishLatestNow();
    await h.consentService.revokeConsent(wsAId);
    await h.publisher.stopAndClear({ workspaceId: wsAId });
    assert.ok(
      h.recordedRequests.some((r) => r.url.endsWith(`/${wsAId}/activity`) && r.method === 'DELETE'),
    );

    // Re-grant on A, start slow debounced publish and immediately dispose -> timer cancelled.
    await h.consentService.grantConsent(wsAId, 'relative-path');
    const debouncedPublisher = new TeamActivityPublisher(
      h.authService,
      h.authService,
      h.apiClient,
      h.consentService,
      () => h.manager.currentState,
      h.gitExec,
      { debounceMs: 50, minPublishIntervalMs: 0 },
    );
    const reqCountBeforeTimer = h.recordedRequests.length;
    debouncedPublisher.onRepositorySnapshot(makeSnapshot());
    debouncedPublisher.dispose();
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(h.recordedRequests.length, reqCountBeforeTimer);

    // Slow in-flight git diff aborted when switching workspaces -> zero stale HTTP writes to wsA.
    let resolveSlowDiff!: (val: GitCommandResult) => void;
    const slowGitExec: IGitExecutor = {
      run: () =>
        new Promise<GitCommandResult>((resolve) => {
          resolveSlowDiff = resolve;
        }),
    };
    const racePublisher = new TeamActivityPublisher(
      h.authService,
      h.authService,
      h.apiClient,
      h.consentService,
      () => h.manager.currentState,
      slowGitExec,
      { debounceMs: 0, minPublishIntervalMs: 0 },
    );
    h.manager.setLifecycleHooks({
      onBeforeWorkspaceDeactivate: async (workspaceId) => {
        await racePublisher.stopAndClear({ workspaceId });
      },
    });
    h.recordedRequests.length = 0;
    racePublisher.onRepositorySnapshot(makeSnapshot(), { immediate: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await h.manager.switchWorkspace(wsBId);
    resolveSlowDiff({ exitCode: 0, stdout: 'M\0src/late.ts\0', stderr: '', notFound: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      h.recordedRequests.some((r) => r.url.includes(wsAId) && r.method === 'PUT'),
      false,
    );

    racePublisher.dispose();
    h.publisher.dispose();
    h.manager.dispose();
  });
});
