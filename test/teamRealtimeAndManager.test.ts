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
import {
  IRealtimeSocket,
  TeamRealtimeClient,
  WebSocketFactory,
} from '../src/team/teamRealtimeClient';
import { IWorkspaceSelectionStore, TeamWorkspaceManager } from '../src/team/teamWorkspaceManager';
import { TeamConnectionStatus, TeamTransportMode, TeamWorkspaceSnapshot } from '../src/types/team';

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
  public readonly sentMessages: string[] = [];
  public closedWith: { code?: number; reason?: string } | null = null;

  private openHandler: (() => void) | undefined;
  private messageHandler: ((raw: string) => void) | undefined;
  private closeHandler: ((code: number, reason: string) => void) | undefined;
  private errorHandler: ((error: Error) => void) | undefined;
  private unexpectedResponseHandler: ((statusCode: number) => void) | undefined;

  public send(data: string): void {
    this.sentMessages.push(data);
  }

  public close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  public onOpen(handler: () => void): void {
    this.openHandler = handler;
  }
  public onMessage(handler: (raw: string) => void): void {
    this.messageHandler = handler;
  }
  public onClose(handler: (code: number, reason: string) => void): void {
    this.closeHandler = handler;
  }
  public onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
  }
  public onUnexpectedResponse(handler: (statusCode: number) => void): void {
    this.unexpectedResponseHandler = handler;
  }

  public emitOpen(): void {
    this.readyState = 1;
    this.openHandler?.();
  }
  public emitMessage(raw: string): void {
    this.messageHandler?.(raw);
  }
  public emitClose(code: number, reason: string = ''): void {
    this.readyState = 3;
    this.closeHandler?.(code, reason);
  }
  public emitUnexpectedResponse(statusCode: number): void {
    this.unexpectedResponseHandler?.(statusCode);
    this.emitClose(1006, `HTTP ${statusCode}`);
  }
  public emitError(err: Error): void {
    this.errorHandler?.(err);
  }
}

function makeSnapshot(workspaceId: string): TeamWorkspaceSnapshot {
  return {
    workspace: {
      id: workspaceId,
      name: 'Core Repo',
      repoCanonicalId: 'github.com/org/repo',
      defaultTargetBranch: 'main',
      hashFilePaths: false,
      presenceTtlSeconds: 300,
      activityRetentionHours: 24,
      createdBy: 'dev-1',
      createdAt: '2026-12-14T10:00:00Z',
    },
    membership: {
      workspaceId,
      developerId: 'dev-1',
      role: 'admin',
      sharingPaused: false,
      joinedAt: '2026-12-14T10:00:00Z',
    },
    presence: [],
    fileActivities: [],
    overlaps: [],
    heartbeatIntervalSeconds: 30,
    generatedAtIso: '2026-12-14T10:00:00Z',
  };
}

describe('Phase 4 Stage 3: TeamRealtimeClient & TeamWorkspaceManager', () => {
  it('connects with Authorization header, validates messages, prevents duplicate connections, and cleans up on dispose', async () => {
    const createdSockets: Array<{ url: string; headers: Readonly<Record<string, string>>; socket: MockSocket }> = [];
    const wsFactory: WebSocketFactory = (url, headers) => {
      const socket = new MockSocket();
      createdSockets.push({ url, headers, socket });
      return socket;
    };

    const statuses: Array<{ status: TeamConnectionStatus; mode: TeamTransportMode }> = [];
    const warnings: string[] = [];
    let snapshotCount = 0;

    const apiClient = new TeamApiClient({
      async request() {
        return { statusCode: 200, body: '{}' };
      },
    });

    const client = new TeamRealtimeClient(
      apiClient,
      {
        onConnectionChange: (status, mode) => statuses.push({ status, mode }),
        onSnapshot: () => {
          snapshotCount += 1;
        },
        onPresenceChanged: () => {},
        onOverlapsUpdated: () => {},
        onAuthRejected: () => {},
        onMembershipRejected: () => {},
        onProtocolWarning: (msg) => warnings.push(msg),
      },
      wsFactory,
    );

    const target = {
      serverUrl: 'https://team.example.com',
      workspaceId: 'ws-1',
      allowLocalHttp: false,
      getAccessToken: async () => 'ggx_sess_abc.def',
      pollingIntervalSeconds: 30,
    };

    await client.connect(target);
    assert.equal(createdSockets.length, 1);
    assert.equal(createdSockets[0].url, 'wss://team.example.com/ws/workspaces/ws-1');
    assert.equal(createdSockets[0].headers.Authorization, 'Bearer ggx_sess_abc.def');

    createdSockets[0].socket.emitOpen();

    // Duplicate connect to same target must NOT open a second socket.
    await client.connect(target);
    assert.equal(createdSockets.length, 1);

    // Invalid JSON and malformed envelopes trigger safe warnings without crashing.
    createdSockets[0].socket.emitMessage('{not-json');
    createdSockets[0].socket.emitMessage(JSON.stringify({ type: 'workspace_snapshot', payload: {} }));
    createdSockets[0].socket.emitMessage(JSON.stringify({ type: 'unknown_event' }));
    assert.equal(warnings.length, 3);

    // Valid snapshot succeeds.
    createdSockets[0].socket.emitMessage(
      JSON.stringify({ type: 'workspace_snapshot', payload: makeSnapshot('ws-1') }),
    );
    assert.equal(snapshotCount, 1);

    // Dispose cleans up socket and timers.
    client.dispose();
    assert.equal(createdSockets[0].socket.closedWith?.code, 1000);
    assert.equal(statuses[statuses.length - 1].status, 'disconnected');
  });

  it('reconnects with backoff and falls back to REST polling when WebSocket keeps failing', async () => {
    const sockets: MockSocket[] = [];
    const wsFactory: WebSocketFactory = () => {
      const s = new MockSocket();
      sockets.push(s);
      return s;
    };

    const httpRequests: TeamHttpRequestOptions[] = [];
    const transport: ITeamHttpTransport = {
      async request(options): Promise<TeamHttpResponse> {
        httpRequests.push(options);
        return {
          statusCode: 200,
          body: JSON.stringify(makeSnapshot('ws-1')),
        };
      },
    };

    const modes: TeamTransportMode[] = [];
    let snapshots = 0;

    const client = new TeamRealtimeClient(
      new TeamApiClient(transport),
      {
        onConnectionChange: (_status, mode) => modes.push(mode),
        onSnapshot: () => {
          snapshots += 1;
        },
        onPresenceChanged: () => {},
        onOverlapsUpdated: () => {},
        onAuthRejected: () => {},
        onMembershipRejected: () => {},
      },
      wsFactory,
      {
        baseReconnectDelayMs: 10,
        maxReconnectDelayMs: 20,
        maxWsReconnectAttempts: 2,
        randomFn: () => 0,
      },
    );

    await client.connect({
      serverUrl: 'https://team.example.com',
      workspaceId: 'ws-1',
      allowLocalHttp: false,
      getAccessToken: async () => 'ggx_sess_abc.def',
      pollingIntervalSeconds: 30,
    });

    // Fail initial WS + 2 reconnect attempts -> triggers polling fallback.
    sockets[0].emitClose(1006, 'network drop');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sockets.length, 2);

    sockets[1].emitClose(1006, 'network drop');
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(sockets.length, 3);

    sockets[2].emitClose(1006, 'proxy blocked');
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(client.currentMode, 'polling');
    assert.equal(modes.includes('polling'), true);
    assert.equal(snapshots, 1);
    assert.equal(httpRequests.some((r) => r.url.endsWith('/api/v1/workspaces/ws-1/state')), true);

    client.dispose();
  });

  it('never publishes local file or branch activity in Stage 3', async () => {
    const secrets = new MemorySecretStore();
    const selectionStore = new MemorySelectionStore();
    const recordedRequests: TeamHttpRequestOptions[] = [];
    const sockets: MockSocket[] = [];

    const sampleWs = makeSnapshot('ws-1').workspace;
    const sampleMem = makeSnapshot('ws-1').membership;

    const transport: ITeamHttpTransport = {
      async request(options): Promise<TeamHttpResponse> {
        recordedRequests.push(options);
        if (options.url.endsWith('/api/v1/auth/github-exchange')) {
          return {
            statusCode: 200,
            body: JSON.stringify({
              sessionToken: 'ggx_sess_stage3.sig',
              expiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
              clientInstanceId: 'ggx-ide-stage3',
              developer: { id: 'dev-1', username: 'alice', displayName: 'Alice' },
            }),
          };
        }
        if (options.url.endsWith('/api/v1/workspaces') && options.method === 'GET') {
          return {
            statusCode: 200,
            body: JSON.stringify({ workspaces: [{ workspace: sampleWs, membership: sampleMem }] }),
          };
        }
        if (options.url.endsWith('/api/v1/workspaces') && options.method === 'POST') {
          return {
            statusCode: 201,
            body: JSON.stringify({ workspace: sampleWs, membership: sampleMem }),
          };
        }
        return { statusCode: 200, body: '{}' };
      },
    };

    const manager = new TeamWorkspaceManager(
      new TeamAuthService(secrets),
      new TeamApiClient(transport),
      selectionStore,
      {
        enabled: true,
        serverUrl: 'https://team.example.com',
        allowLocalHttp: false,
        pollingIntervalSeconds: 30,
      },
      undefined,
      (apiClient, callbacks) =>
        new TeamRealtimeClient(apiClient, callbacks, () => {
          const s = new MockSocket();
          sockets.push(s);
          return s;
        }),
    );

    await manager.connectAccount('https://team.example.com', 'ghp_github_token_1234', false);
    await manager.createWorkspace({
      name: 'Core Repo',
      repoCanonicalId: 'github.com/org/repo',
    });

    // Verify no presence/activity REST calls were sent.
    assert.equal(
      recordedRequests.some(
        (r) => r.url.includes('/presence') || r.url.includes('/activity'),
      ),
      false,
    );

    // Verify no presence_update or file_activity_sync WebSocket messages were sent.
    for (const sock of sockets) {
      assert.equal(
        sock.sentMessages.some(
          (m) => m.includes('presence_update') || m.includes('file_activity_sync'),
        ),
        false,
      );
    }

    manager.dispose();
  });
});
