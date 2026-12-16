import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { ISecretStore } from '../src/github/githubAuthService';
import {
  ITeamHttpTransport,
  TeamApiClient,
  TeamHttpRequestOptions,
  TeamHttpResponse,
} from '../src/team/teamApiClient';
import { TeamAuthService } from '../src/team/teamAuthService';
import { buildTeamDashboardViewModel } from '../src/team/teamDashboardModel';
import { IRealtimeSocket, TeamRealtimeClient } from '../src/team/teamRealtimeClient';
import { IWorkspaceSelectionStore, TeamWorkspaceManager } from '../src/team/teamWorkspaceManager';
import { DashboardViewModel } from '../src/types/git';
import {
  TeamWorkspaceConsent,
  TeamWorkspaceSnapshot,
  TeamWorkspaceState,
} from '../src/types/team';
import { renderDashboardHtml } from '../src/ui/dashboardRenderer';
import {
  TEAM_SECTION_IDS,
  buildTeamSectionHtmlMap,
} from '../src/ui/teamDashboardRenderer';
import { validateIncomingWebviewMessage } from '../src/ui/webviewMessages';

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

class MemorySelectionStore implements IWorkspaceSelectionStore {
  private readonly map = new Map<string, unknown>();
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
  public readyState = 0;
  private openHandler: (() => void) | undefined;
  private messageHandler: ((raw: string) => void) | undefined;

  public send(): void {}
  public close(): void {
    this.readyState = 3;
  }
  public onOpen(handler: () => void): void {
    this.openHandler = handler;
  }
  public onMessage(handler: (raw: string) => void): void {
    this.messageHandler = handler;
  }
  public onClose(): void {}
  public onError(): void {}
  public onUnexpectedResponse(): void {}

  public emitOpen(): void {
    this.readyState = 1;
    this.openHandler?.();
  }
  public emitMessage(payload: unknown): void {
    this.messageHandler?.(JSON.stringify(payload));
  }
}

function createPersonalBaseModel(
  teamDashboard?: DashboardViewModel['teamDashboard'],
): DashboardViewModel {
  return {
    state: {
      kind: 'ready',
      repository: {
        repositoryName: 'Gitguard',
        repositoryRoot: '/repo/gitguard',
        workspaceFolderPath: '/repo/gitguard',
        branchName: 'feat/phase-4-ui',
        branchState: 'branch',
        headCommitShort: 'a1b2c3d',
        workingTree: {
          isClean: false,
          stagedCount: 1,
          unstagedCount: 0,
          modifiedCount: 1,
          addedCount: 0,
          deletedCount: 0,
          renamedCount: 0,
          untrackedCount: 0,
          conflictedCount: 0,
          totalChangedCount: 1,
          files: [
            {
              path: 'src/extension.ts',
              indexStatus: 'M',
              worktreeStatus: '.',
              staged: true,
              unstaged: false,
              untracked: false,
              conflicted: false,
              kind: 'modified',
            },
          ],
        },
        remote: {
          hasRemote: true,
          remoteName: 'origin',
          upstreamName: 'origin/feat/phase-4-ui',
          aheadCount: 1,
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
        detectedAtIso: '2026-12-16T09:00:00Z',
      },
    },
    reminders: [],
    remindersEnabled: true,
    teamDashboard,
  };
}

function assertPersonalDashboardPreserved(html: string): void {
  assert.match(html, /1\. Repository Overview/);
  assert.match(html, /2\. Branch &amp; Upstream/);
  assert.match(html, /3\. Working-Tree Changes/);
  assert.match(html, /4\. Incoming &amp; Outgoing Commits/);
  assert.match(html, /5\. Local Recent Commit Activity/);
  assert.match(html, /6\. Push Reminders/);
  assert.match(html, /feat\/phase-4-ui/);
}

function createSnapshot(options: { readonly hashFilePaths?: boolean } = {}): TeamWorkspaceSnapshot {
  const wsId = '11111111-1111-4111-8111-111111111111';
  const hashFilePaths = options.hashFilePaths ?? false;
  return {
    workspace: {
      id: wsId,
      name: 'Core Platform',
      repoCanonicalId: 'github.com/octo/gitguardx',
      defaultTargetBranch: 'main',
      hashFilePaths,
      presenceTtlSeconds: 300,
      activityRetentionHours: 24,
      createdBy: 'dev-1',
      createdAt: '2026-12-16T08:00:00Z',
    },
    membership: {
      workspaceId: wsId,
      developerId: 'dev-1',
      role: 'admin',
      sharingPaused: false,
      joinedAt: '2026-12-16T08:00:00Z',
    },
    presence: [
      {
        workspaceId: wsId,
        developerId: 'dev-1',
        clientInstanceId: 'ggx-ide-inst1111',
        branchName: 'feat/phase-4-ui',
        branchState: 'branch',
        baseBranch: 'main',
        headCommitShort: 'a1b2c3d',
        aheadCount: 2,
        behindCount: 1,
        status: 'online',
        lastHeartbeatAt: '2026-12-16T09:00:00Z',
        username: 'alice',
        displayName: 'Alice',
      },
      {
        workspaceId: wsId,
        developerId: 'dev-1',
        clientInstanceId: 'ggx-ide-inst2222',
        branchName: 'chore/docs',
        branchState: 'branch',
        baseBranch: 'main',
        headCommitShort: 'd4e5f6a',
        aheadCount: 0,
        behindCount: 0,
        status: 'idle',
        lastHeartbeatAt: '2026-12-16T08:55:00Z',
        username: 'alice',
        displayName: 'Alice',
      },
      {
        workspaceId: wsId,
        developerId: 'dev-2',
        clientInstanceId: 'ggx-ide-bob99999',
        branchName: 'feat/phase-4-ui',
        branchState: 'branch',
        baseBranch: 'main',
        headCommitShort: '1234567',
        aheadCount: 1,
        behindCount: 0,
        status: 'online',
        lastHeartbeatAt: '2026-12-16T09:01:00Z',
        username: 'bob',
        displayName: null,
      },
    ],
    fileActivities: hashFilePaths
      ? [
          {
            workspaceId: wsId,
            developerId: 'dev-1',
            clientInstanceId: 'ggx-ide-inst1111',
            branchName: 'feat/phase-4-ui',
            filePathKey: 'hmac:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            isHashed: true,
            changeKind: 'modified',
            scope: 'working_tree',
            updatedAt: '2026-12-16T09:00:00Z',
            username: 'alice',
            displayName: 'Alice',
            presenceStatus: 'online',
          },
          {
            // Defense-in-depth test: unexpected plaintext entry in strict HMAC workspace
            workspaceId: wsId,
            developerId: 'dev-2',
            clientInstanceId: 'ggx-ide-bob99999',
            branchName: 'feat/phase-4-ui',
            filePathKey: 'src/should_never_leak_plaintext.ts',
            isHashed: false,
            changeKind: 'modified',
            scope: 'working_tree',
            updatedAt: '2026-12-16T09:01:00Z',
            username: 'bob',
            displayName: null,
            presenceStatus: 'online',
          },
        ]
      : [
          {
            workspaceId: wsId,
            developerId: 'dev-1',
            clientInstanceId: 'ggx-ide-inst1111',
            branchName: 'feat/phase-4-ui',
            filePathKey: 'src/extension.ts',
            isHashed: false,
            changeKind: 'modified',
            scope: 'working_tree',
            updatedAt: '2026-12-16T09:00:00Z',
            username: 'alice',
            displayName: 'Alice',
            presenceStatus: 'online',
          },
        ],
    overlaps: hashFilePaths
      ? [
          {
            filePathKey: 'hmac:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            isHashed: true,
            severity: 'HIGH',
            reason: 'Multiple active developers are editing the same blind-index resource on feat/phase-4-ui.',
            developers: [
              {
                developerId: 'dev-1',
                username: 'alice',
                displayName: 'Alice',
                branchName: 'feat/phase-4-ui',
                changeKind: 'modified',
                scope: 'working_tree',
                updatedAtIso: '2026-12-16T09:00:00Z',
              },
              {
                developerId: 'dev-2',
                username: 'bob',
                displayName: null,
                branchName: 'feat/phase-4-ui',
                changeKind: 'modified',
                scope: 'working_tree',
                updatedAtIso: '2026-12-16T09:01:00Z',
              },
            ],
            branches: ['feat/phase-4-ui'],
            scopes: ['working_tree'],
            lastActivityAtIso: '2026-12-16T09:01:00Z',
          },
        ]
      : [
          {
            filePathKey: 'src/extension.ts',
            isHashed: false,
            severity: 'MEDIUM',
            reason: 'Multiple developers modified src/extension.ts across branches.',
            developers: [
              {
                developerId: 'dev-1',
                username: 'alice',
                displayName: 'Alice',
                branchName: 'feat/phase-4-ui',
                changeKind: 'modified',
                scope: 'working_tree',
                updatedAtIso: '2026-12-16T09:00:00Z',
              },
              {
                developerId: 'dev-2',
                username: 'bob',
                displayName: null,
                branchName: 'main',
                changeKind: 'modified',
                scope: 'unpushed_commit',
                updatedAtIso: '2026-12-16T09:01:00Z',
              },
            ],
            branches: ['feat/phase-4-ui', 'main'],
            scopes: ['working_tree', 'unpushed_commit'],
            lastActivityAtIso: '2026-12-16T09:01:00Z',
          },
        ],
    heartbeatIntervalSeconds: 30,
    generatedAtIso: '2026-12-16T09:01:00Z',
  };
}

describe('Phase 4 Stage 5: Team Collaboration Dashboard UI', () => {
  const csp = 'vscode-webview://test';
  const nonce = '0123456789abcdef0123456789abcdef';

  it('preserves Personal Mode without Team Mode and renders disconnected Team Mode cleanly', () => {
    // 1. Personal Mode without Team Dashboard attached
    const personalOnlyHtml = renderDashboardHtml(csp, nonce, createPersonalBaseModel(undefined));
    assertPersonalDashboardPreserved(personalOnlyHtml);
    assert.equal(personalOnlyHtml.includes('A. Team Connection'), false);

    // 1b. Personal Mode with Team Mode explicitly disabled
    const disabledVm = buildTeamDashboardViewModel({
      teamState: {
        enabled: false,
        serverUrl: '',
        auth: { status: 'disconnected' },
        selectedWorkspace: null,
        membership: null,
        role: null,
        availableWorkspaces: [],
        connectionStatus: 'disconnected',
        transportMode: 'none',
        lastSyncAtIso: null,
        snapshot: null,
        errorMessage: null,
      },
      consent: null,
      hmacKeyAvailable: false,
    });
    const disabledHtml = renderDashboardHtml(csp, nonce, createPersonalBaseModel(disabledVm));
    assertPersonalDashboardPreserved(disabledHtml);
    assert.match(disabledHtml, /Team Mode is disabled/);
    assert.match(disabledHtml, /data-action="teamOpenSettings"/);

    // 2. Disconnected Team Mode (team.enabled = true, unauthenticated)
    const disconnectedVm = buildTeamDashboardViewModel({
      teamState: {
        enabled: true,
        serverUrl: 'https://team.example.com',
        auth: { status: 'disconnected' },
        selectedWorkspace: null,
        membership: null,
        role: null,
        availableWorkspaces: [],
        connectionStatus: 'disconnected',
        transportMode: 'none',
        lastSyncAtIso: null,
        snapshot: null,
        errorMessage: null,
      },
      consent: null,
      hmacKeyAvailable: false,
    });
    const disconnectedHtml = renderDashboardHtml(csp, nonce, createPersonalBaseModel(disconnectedVm));
    assertPersonalDashboardPreserved(disconnectedHtml);
    assert.match(disconnectedHtml, /A\. Team Connection/);
    assert.match(disconnectedHtml, /Disconnected/);
    assert.match(disconnectedHtml, /data-action="teamConnectAccount"/);
  });

  it('renders connected empty state, grouped multi-instance members, active branches, file activity, and overlaps', () => {
    const wsId = '11111111-1111-4111-8111-111111111111';
    const baseSnapshot = createSnapshot();

    // 4. Connected workspace with empty team state
    const emptySnapshot: TeamWorkspaceSnapshot = {
      ...baseSnapshot,
      presence: [],
      fileActivities: [],
      overlaps: [],
    };
    const emptyVm = buildTeamDashboardViewModel({
      teamState: {
        enabled: true,
        serverUrl: 'https://team.example.com',
        auth: {
          status: 'connected',
          developer: { id: 'dev-1', username: 'alice', displayName: 'Alice' },
          clientInstanceId: 'ggx-ide-inst1111',
          expiresAtIso: '2099-01-01T00:00:00Z',
          serverUrl: 'https://team.example.com',
        },
        selectedWorkspace: emptySnapshot.workspace,
        membership: emptySnapshot.membership,
        role: 'admin',
        availableWorkspaces: [{ workspace: emptySnapshot.workspace, membership: emptySnapshot.membership }],
        connectionStatus: 'connected-polling',
        transportMode: 'polling',
        lastSyncAtIso: '2026-12-16T09:01:00Z',
        snapshot: emptySnapshot,
        errorMessage: null,
      },
      consent: null,
      hmacKeyAvailable: false,
    });
    const emptyHtml = renderDashboardHtml(csp, nonce, createPersonalBaseModel(emptyVm));
    assertPersonalDashboardPreserved(emptyHtml);
    assert.match(emptyHtml, /Connected · REST Polling/);
    assert.match(emptyHtml, /No active team member presence reported/);
    assert.match(emptyHtml, /No overlapping file edits detected right now/);
    assert.match(emptyHtml, /data-action="teamEnableSharing"/);
    assert.match(emptyHtml, /data-action="teamPauseSharing"/);
    assert.match(emptyHtml, /data-action="teamSwitchWorkspace"/);
    assert.match(emptyHtml, /data-action="teamLeaveWorkspace"/);

    // 3, 5, 7, 9, 11, 12. Connected with multi-instance member grouping, active branches, file activity, overlaps, enabled controls
    const consent: TeamWorkspaceConsent = {
      workspaceId: wsId,
      enabled: true,
      paused: false,
      pathPrivacyMode: 'relative-path',
      consentGrantedAtIso: '2026-12-16T08:30:00Z',
      updatedAtIso: '2026-12-16T08:30:00Z',
    };
    const fullVm = buildTeamDashboardViewModel({
      teamState: {
        enabled: true,
        serverUrl: 'https://team.example.com',
        auth: {
          status: 'connected',
          developer: { id: 'dev-1', username: 'alice', displayName: 'Alice' },
          clientInstanceId: 'ggx-ide-inst1111',
          expiresAtIso: '2099-01-01T00:00:00Z',
          serverUrl: 'https://team.example.com',
        },
        selectedWorkspace: baseSnapshot.workspace,
        membership: baseSnapshot.membership,
        role: 'admin',
        availableWorkspaces: [{ workspace: baseSnapshot.workspace, membership: baseSnapshot.membership }],
        connectionStatus: 'connected-ws',
        transportMode: 'websocket',
        lastSyncAtIso: '2026-12-16T09:01:00Z',
        snapshot: baseSnapshot,
        errorMessage: null,
      },
      consent,
      sharingSummary: {
        status: 'active',
        workspaceName: 'Core Platform',
        pathPrivacyMode: 'relative-path',
        lastPublishedAtIso: '2026-12-16T09:01:00Z',
        publishedFileCount: 1,
        lastError: null,
      },
      hmacKeyAvailable: false,
    });

    // Multi-instance grouping: 3 presence rows across 2 developers -> 2 grouped members, 3 active branches
    assert.equal(fullVm.members.length, 2);
    const aliceMember = fullVm.members.find((m) => m.developerId === 'dev-1');
    const bobMember = fullVm.members.find((m) => m.developerId === 'dev-2');
    assert.equal(aliceMember?.instanceCount, 2);
    assert.equal(bobMember?.instanceCount, 1);
    assert.equal(fullVm.activeBranches.length, 3);

    const fullHtml = renderDashboardHtml(csp, nonce, createPersonalBaseModel(fullVm));
    assert.match(fullHtml, /Connected · WebSocket/);
    assert.match(fullHtml, /Core Platform \(admin\)/);
    assert.match(fullHtml, /2 IDE instances/);
    assert.match(fullHtml, /chore\/docs/);
    assert.match(fullHtml, /↑2 ↓1/);
    assert.match(fullHtml, /base: main/);
    assert.match(fullHtml, /MEDIUM RISK/);
    assert.match(fullHtml, /not proof of a Git merge conflict/);
    assert.match(fullHtml, /data-action="teamDisableSharing"/);
    assert.match(fullHtml, /data-action="teamPauseSharing"/);
  });

  it('renders HMAC blind-index paths safely, surfaces HMAC unavailable and paused states, escapes XSS, and redacts secrets', () => {
    const strictSnapshot = createSnapshot({ hashFilePaths: true });
    const wsId = strictSnapshot.workspace.id;

    // 8 & 10. Strict HMAC workspace without key provisioned -> HMAC Unavailable, never exposes plaintext paths
    const noKeyVm = buildTeamDashboardViewModel({
      teamState: {
        enabled: true,
        serverUrl: 'https://team.example.com',
        auth: {
          status: 'connected',
          developer: { id: 'dev-1', username: 'alice', displayName: 'Alice <script>alert(1)</script>' },
          clientInstanceId: 'ggx-ide-inst1111',
          expiresAtIso: '2099-01-01T00:00:00Z',
          serverUrl: 'https://team.example.com',
        },
        selectedWorkspace: strictSnapshot.workspace,
        membership: { ...strictSnapshot.membership, sharingPaused: true },
        role: 'admin',
        availableWorkspaces: [],
        connectionStatus: 'paused',
        transportMode: 'none',
        lastSyncAtIso: null,
        snapshot: strictSnapshot,
        errorMessage: 'Bearer ggx_sess_should_never_leak_token failed with ghp_secret1234567890abcd',
      },
      consent: {
        workspaceId: wsId,
        enabled: true,
        paused: true,
        pathPrivacyMode: 'hmac-blind-index',
        consentGrantedAtIso: '2026-12-16T08:00:00Z',
        updatedAtIso: '2026-12-16T08:00:00Z',
      },
      sharingSummary: {
        status: 'hmac-unavailable',
        workspaceName: strictSnapshot.workspace.name,
        pathPrivacyMode: 'hmac-blind-index',
        lastPublishedAtIso: null,
        publishedFileCount: 0,
        lastError: 'Secret key ggx_inv_should_redact not valid',
      },
      hmacKeyAvailable: false,
    });

    const html = renderDashboardHtml(csp, nonce, createPersonalBaseModel(noKeyVm));

    // Hashed path labeling and zero plaintext path leakage
    assert.match(html, /HMAC ID/);
    assert.match(html, /hmac:0123456789abc/);
    assert.equal(html.includes('src/should_never_leak_plaintext.ts'), false);
    assert.match(html, /Unavailable \(no key provisioned/);
    assert.match(html, /Paused/);
    assert.match(html, /data-action="teamResumeSharing"/);

    // XSS escaping & CSP verification
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /default-src 'none'; style-src vscode-webview:\/\/test 'nonce-/);

    // No secrets/tokens in view model or rendered HTML
    assert.equal(html.includes('ggx_sess_should_never_leak_token'), false);
    assert.equal(html.includes('ghp_secret1234567890abcd'), false);
    assert.equal(html.includes('ggx_inv_should_redact'), false);
    assert.equal(JSON.stringify(noKeyVm).includes('ggx_sess_should_never_leak_token'), false);
    assert.equal(JSON.stringify(noKeyVm).includes('ghp_secret1234567890abcd'), false);
  });

  it('propagates real-time presence changes incrementally via TeamWorkspaceManager listeners and cleans up on dispose', async () => {
    const secrets = new MemorySecretStore();
    const selectionStore = new MemorySelectionStore();
    const authService = new TeamAuthService(secrets);
    const snapshot = createSnapshot();
    const wsId = snapshot.workspace.id;
    await selectionStore.update('gitguard.team.selectedWorkspaceId', wsId);
    await secrets.store('gitguard.team.hmacKey.' + wsId, 'secret-hmac-key-never-rendered');

    const transport: ITeamHttpTransport = {
      async request(req: TeamHttpRequestOptions): Promise<TeamHttpResponse> {
        if (req.url.endsWith('/auth/github-exchange')) {
          return {
            statusCode: 200,
            body: JSON.stringify({
              sessionToken: 'ggx_sess_realtime_secret_987654',
              expiresAtIso: '2099-01-01T00:00:00Z',
              clientInstanceId: 'ggx-ide-inst1111',
              developer: { id: 'dev-1', username: 'alice', displayName: 'Alice' },
            }),
          };
        }
        if (req.url.endsWith('/workspaces')) {
          return {
            statusCode: 200,
            body: JSON.stringify({
              workspaces: [{ workspace: snapshot.workspace, membership: snapshot.membership }],
            }),
          };
        }
        return { statusCode: 200, body: '{}' };
      },
    };

    const sockets: MockSocket[] = [];
    const manager = new TeamWorkspaceManager(
      authService,
      new TeamApiClient(transport),
      selectionStore,
      {
        enabled: true,
        serverUrl: 'https://team.example.com',
        allowLocalHttp: false,
        pollingIntervalSeconds: 30,
      },
      undefined,
      (client, callbacks) =>
        new TeamRealtimeClient(client, callbacks, () => {
          const s = new MockSocket();
          sockets.push(s);
          return s;
        }),
    );

    const observedStates: TeamWorkspaceState[] = [];
    const sub = manager.onDidChangeState((s) => observedStates.push(s));

    await manager.connectAccount('https://team.example.com', 'ghp_test_token_abcdef1234', false);
    assert.equal(sockets.length, 1);
    sockets[0].emitOpen();
    sockets[0].emitMessage({ type: 'workspace_snapshot', payload: snapshot });

    const beforeSections = buildTeamSectionHtmlMap(
      buildTeamDashboardViewModel({
        teamState: observedStates[observedStates.length - 1],
        consent: null,
        hmacKeyAvailable: true,
      }),
    );

    // Emit live presence update for @bob -> branch changed & idle
    sockets[0].emitMessage({
      type: 'member_presence_changed',
      payload: {
        ...snapshot.presence[2],
        branchName: 'fix/urgent-hotfix',
        status: 'idle',
      },
    });

    const afterVm = buildTeamDashboardViewModel({
      teamState: observedStates[observedStates.length - 1],
      consent: null,
      hmacKeyAvailable: true,
    });
    const afterSections = buildTeamSectionHtmlMap(afterVm);

    // Verify incremental diff only updates affected sections (connection Last Sync, members & branches), leaving activity/overlaps/privacy untouched
    const changedSectionIds = TEAM_SECTION_IDS.filter(
      (id) => beforeSections[id] !== afterSections[id],
    );
    assert.deepEqual(changedSectionIds, [
      'gg-team-connection',
      'gg-team-members',
      'gg-team-branches',
    ]);
    assert.match(afterSections['gg-team-branches'], /fix\/urgent-hotfix/);
    assert.equal(JSON.stringify(afterSections).includes('secret-hmac-key-never-rendered'), false);
    assert.equal(JSON.stringify(afterSections).includes('ggx_sess_realtime_secret_987654'), false);

    // Listener removal on dispose prevents further notifications
    const countBeforeDispose = observedStates.length;
    sub.dispose();
    manager.dispose();
    sockets[0].emitMessage({
      type: 'overlap_alerts_updated',
      payload: { workspaceId: wsId, overlaps: [] },
    });
    assert.equal(observedStates.length, countBeforeDispose);
  });

  it('validates incoming webview messages strictly against an explicit allowlist', () => {
    assert.deepEqual(validateIncomingWebviewMessage({ type: 'teamEnableSharing' }), {
      type: 'teamEnableSharing',
    });
    assert.deepEqual(validateIncomingWebviewMessage({ type: 'teamPauseSharing' }), {
      type: 'teamPauseSharing',
    });
    assert.deepEqual(validateIncomingWebviewMessage({ type: 'loadCommitPage', page: 2 }), {
      type: 'loadCommitPage',
      page: 2,
    });
    assert.deepEqual(
      validateIncomingWebviewMessage({
        type: 'openExternalUrl',
        url: 'https://github.com/octo/gitguard/pull/1',
      }),
      { type: 'openExternalUrl', url: 'https://github.com/octo/gitguard/pull/1' },
    );

    const rejected = [
      null,
      undefined,
      'teamEnableSharing',
      [],
      {},
      { type: 'executeCommand', command: 'workbench.action.terminal.new' },
      { type: 'fetchBackend', url: 'https://team.example.com/api/v1/workspaces' },
      { type: 'loadCommitPage', page: 0 },
      { type: 'loadCommitPage', page: 1.5 },
      { type: 'loadCommitPage', page: '2' },
      { type: 'openExternalUrl', url: 'http://github.com/insecure' },
      { type: 'openExternalUrl', url: 'https://evil.example.com/phish' },
      { type: 'openExternalUrl', url: 'javascript:alert(1)' },
    ];

    for (const candidate of rejected) {
      assert.equal(
        validateIncomingWebviewMessage(candidate),
        null,
        `Expected message ${JSON.stringify(candidate)} to be rejected`,
      );
    }
  });
});
