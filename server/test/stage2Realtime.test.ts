import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { IGitHubTokenVerifier, VerifiedGitHubUser } from '../src/auth/githubTokenVerifier';
import { SessionService } from '../src/auth/sessionService';
import { parseServerConfig } from '../src/config/env';
import { createTeamHttpServer } from '../src/http/server';
import { InMemoryTeamRepository } from '../src/repositories/inMemoryTeamRepository';
import { CollaborationService } from '../src/services/collaborationService';
import { WorkspaceService } from '../src/services/workspaceService';
import { TeamWebSocketGateway } from '../src/ws/teamWebSocketGateway';

const TEST_SIGNING_SECRET = 'stage2_ws_integration_secret_32_characters_ok';

class MockGitHubVerifier implements IGitHubTokenVerifier {
  private readonly users = new Map<string, VerifiedGitHubUser>([
    ['ghp_alice_token_12345', { githubUserId: 201, username: 'alice', displayName: 'Alice' }],
    ['ghp_bob_token_123456', { githubUserId: 202, username: 'bob', displayName: 'Bob' }],
    ['ghp_carol_token_1234', { githubUserId: 203, username: 'carol', displayName: 'Carol' }],
  ]);

  public async verifyToken(githubToken: string): Promise<VerifiedGitHubUser> {
    const user = this.users.get(githubToken);
    if (!user) {
      throw new Error('Bad credentials');
    }
    return user;
  }
}

interface WsEventEnvelope {
  readonly type: string;
  readonly code?: string;
  readonly message?: string;
  readonly payload?: Record<string, unknown>;
}

async function startRealtimeTestServer() {
  const repository = new InMemoryTeamRepository();
  const config = parseServerConfig({
    NODE_ENV: 'test',
    PORT: '8787',
    SESSION_SIGNING_SECRET: TEST_SIGNING_SECRET,
    ALLOW_INSECURE_HTTP: 'true',
    HEARTBEAT_INTERVAL_SECONDS: '30',
  });
  const sessionService = new SessionService(
    repository,
    new MockGitHubVerifier(),
    config.sessionSigningSecret,
    config.sessionTtlSeconds,
  );
  const workspaceService = new WorkspaceService(repository);
  const collaborationService = new CollaborationService(repository, config);

  let wsGateway!: TeamWebSocketGateway;
  const server = createTeamHttpServer({
    config,
    repository,
    sessionService,
    workspaceService,
    collaborationService,
    onMemberAccessRevoked: (workspaceId, developerId, reason) => {
      wsGateway.disconnectMemberSockets(workspaceId, developerId, reason);
    },
  });
  wsGateway = new TeamWebSocketGateway(server, config, sessionService, collaborationService);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  return {
    httpBase: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    repository,
    close: async () => {
      await wsGateway.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function httpJson(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const headers: Record<string, string> = {};
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
    }

    const req = http.request(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode ?? 0,
          data: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

class TestWsClient {
  public readonly events: WsEventEnvelope[] = [];
  private readonly waiters: Array<{
    predicate: (ev: WsEventEnvelope) => boolean;
    resolve: (ev: WsEventEnvelope) => void;
  }> = [];

  private constructor(public readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as WsEventEnvelope;
      this.events.push(parsed);
      for (let i = 0; i < this.waiters.length; i += 1) {
        if (this.waiters[i].predicate(parsed)) {
          const matched = this.waiters.splice(i, 1)[0];
          matched.resolve(parsed);
          break;
        }
      }
    });
  }

  public static async connect(url: string, token?: string): Promise<TestWsClient> {
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const ws = new WebSocket(url, { headers });
    const client = new TestWsClient(ws);

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('unexpected-response', (_req, res) => {
        reject(new Error(`WS rejected with status ${res.statusCode}`));
      });
      ws.once('error', (err) => reject(err));
    });

    return client;
  }

  public send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  public waitForEvent(
    predicate: (ev: WsEventEnvelope) => boolean,
    timeoutMs: number = 2000,
  ): Promise<WsEventEnvelope> {
    const existing = this.events.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for WebSocket event'));
      }, timeoutMs);

      this.waiters.push({
        predicate,
        resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        },
      });
    });
  }

  public async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

describe('Stage 2: WebSocket Gateway, Real-Time Overlaps & REST Fallback Integration', () => {
  it('enforces handshake auth, membership, paused rejection, and query-token rejection', async () => {
    const srv = await startRealtimeTestServer();
    try {
      const aliceAuth = await httpJson(srv.httpBase, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_alice_token_12345', clientInstanceId: 'alice-1' },
      });
      const aliceToken = String(aliceAuth.data.sessionToken);

      const bobAuth = await httpJson(srv.httpBase, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_bob_token_123456', clientInstanceId: 'bob-1' },
      });
      const bobToken = String(bobAuth.data.sessionToken);

      const carolAuth = await httpJson(srv.httpBase, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_carol_token_1234', clientInstanceId: 'carol-1' },
      });
      const carolToken = String(carolAuth.data.sessionToken);

      const wsRes = await httpJson(srv.httpBase, '/api/v1/workspaces', {
        method: 'POST',
        token: aliceToken,
        body: { name: 'Team WS', repoCanonicalId: 'github.com/org/repo' },
      });
      const wsId = String((wsRes.data.workspace as Record<string, unknown>).id);

      const invRes = await httpJson(srv.httpBase, `/api/v1/workspaces/${wsId}/invites`, {
        method: 'POST',
        token: aliceToken,
        body: { expiresInMinutes: 60, maxUses: 1 },
      });
      await httpJson(srv.httpBase, '/api/v1/workspaces/join', {
        method: 'POST',
        token: bobToken,
        body: { inviteCode: String(invRes.data.inviteCode) },
      });

      // 1. Invalid session rejected (401)
      await assert.rejects(
        () => TestWsClient.connect(`${srv.wsBase}/ws/workspaces/${wsId}`, 'ggx_sess_bad.sig'),
        /status 401/,
      );

      // 2. Token in URL rejected (400)
      await assert.rejects(
        () => TestWsClient.connect(`${srv.wsBase}/ws/workspaces/${wsId}?token=${aliceToken}`, aliceToken),
        /status 400/,
      );

      // 3. Non-member Carol rejected (403)
      await assert.rejects(
        () => TestWsClient.connect(`${srv.wsBase}/ws/workspaces/${wsId}`, carolToken),
        /status 403/,
      );

      // 4. Paused member Bob rejected (403)
      await httpJson(srv.httpBase, `/api/v1/workspaces/${wsId}/sharing`, {
        method: 'PATCH',
        token: bobToken,
        body: { sharingPaused: true },
      });
      await assert.rejects(
        () => TestWsClient.connect(`${srv.wsBase}/ws/workspaces/${wsId}`, bobToken),
        /status 403/,
      );
    } finally {
      await srv.close();
    }
  });

  it('streams real-time presence, overlaps, duplicate suppression, multi-instance isolation, disconnect cleanup, and REST fallback', async () => {
    const srv = await startRealtimeTestServer();
    try {
      const aliceLaptopAuth = await httpJson(srv.httpBase, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_alice_token_12345', clientInstanceId: 'alice-laptop' },
      });
      const aliceLaptopToken = String(aliceLaptopAuth.data.sessionToken);

      const aliceDesktopAuth = await httpJson(srv.httpBase, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_alice_token_12345', clientInstanceId: 'alice-desktop' },
      });
      const aliceDesktopToken = String(aliceDesktopAuth.data.sessionToken);

      const bobAuth = await httpJson(srv.httpBase, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_bob_token_123456', clientInstanceId: 'bob-ide' },
      });
      const bobToken = String(bobAuth.data.sessionToken);

      const carolAuth = await httpJson(srv.httpBase, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_carol_token_1234', clientInstanceId: 'carol-ide' },
      });
      const carolToken = String(carolAuth.data.sessionToken);

      // Workspace 1 (Alice + Bob) and Workspace 2 (Carol isolated)
      const ws1Res = await httpJson(srv.httpBase, '/api/v1/workspaces', {
        method: 'POST',
        token: aliceLaptopToken,
        body: { name: 'WS1', repoCanonicalId: 'github.com/org/app1' },
      });
      const ws1Id = String((ws1Res.data.workspace as Record<string, unknown>).id);

      const invRes = await httpJson(srv.httpBase, `/api/v1/workspaces/${ws1Id}/invites`, {
        method: 'POST',
        token: aliceLaptopToken,
        body: { expiresInMinutes: 60, maxUses: 1 },
      });
      await httpJson(srv.httpBase, '/api/v1/workspaces/join', {
        method: 'POST',
        token: bobToken,
        body: { inviteCode: String(invRes.data.inviteCode) },
      });

      const ws2Res = await httpJson(srv.httpBase, '/api/v1/workspaces', {
        method: 'POST',
        token: carolToken,
        body: { name: 'WS2', repoCanonicalId: 'github.com/org/app2' },
      });
      const ws2Id = String((ws2Res.data.workspace as Record<string, unknown>).id);

      const aliceWs = await TestWsClient.connect(`${srv.wsBase}/ws/workspaces/${ws1Id}`, aliceLaptopToken);
      const aliceDesktopWs = await TestWsClient.connect(
        `${srv.wsBase}/ws/workspaces/${ws1Id}`,
        aliceDesktopToken,
      );
      const bobWs = await TestWsClient.connect(`${srv.wsBase}/ws/workspaces/${ws1Id}`, bobToken);
      const carolWs = await TestWsClient.connect(`${srv.wsBase}/ws/workspaces/${ws2Id}`, carolToken);

      // Initial snapshots received
      await aliceWs.waitForEvent((e) => e.type === 'workspace_snapshot');
      await bobWs.waitForEvent((e) => e.type === 'workspace_snapshot');
      await carolWs.waitForEvent((e) => e.type === 'workspace_snapshot');

      // Concurrent presence updates across Alice (laptop + desktop) and Bob
      aliceWs.send({
        type: 'presence_update',
        payload: {
          branchName: 'feat/auth',
          branchState: 'branch',
          baseBranch: 'main',
          headCommitShort: '1111111',
          aheadCount: 1,
          behindCount: 0,
          status: 'online',
        },
      });
      aliceDesktopWs.send({
        type: 'presence_update',
        payload: {
          branchName: 'docs/readme',
          branchState: 'branch',
          baseBranch: 'main',
          headCommitShort: '2222222',
          aheadCount: 0,
          behindCount: 0,
          status: 'idle',
        },
      });
      bobWs.send({
        type: 'presence_update',
        payload: {
          branchName: 'feat/auth',
          branchState: 'branch',
          baseBranch: 'main',
          headCommitShort: '3333333',
          aheadCount: 2,
          behindCount: 1,
          status: 'online',
        },
      });

      await bobWs.waitForEvent(
        (e) =>
          e.type === 'member_presence_changed' &&
          e.payload?.clientInstanceId === 'alice-laptop' &&
          e.payload?.branchName === 'feat/auth',
      );

      // Duplicate presence update is suppressed (no second broadcast)
      const beforeDupCount = bobWs.events.filter((e) => e.type === 'member_presence_changed').length;
      aliceWs.send({
        type: 'presence_update',
        payload: {
          branchName: 'feat/auth',
          branchState: 'branch',
          baseBranch: 'main',
          headCommitShort: '1111111',
          aheadCount: 1,
          behindCount: 0,
          status: 'online',
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      const afterDupCount = bobWs.events.filter((e) => e.type === 'member_presence_changed').length;
      assert.equal(afterDupCount, beforeDupCount);

      // Reject source-code payload over WebSocket safely without disconnecting
      aliceWs.send({
        type: 'file_activity_sync',
        payload: {
          branchName: 'feat/auth',
          files: [
            {
              pathKey: 'src/login.ts',
              isHashed: false,
              changeKind: 'modified',
              scope: 'working_tree',
              sourceCode: 'leaked code',
            },
          ],
        },
      });
      const wsErr = await aliceWs.waitForEvent((e) => e.type === 'error');
      assert.equal(wsErr.code, 'VALIDATION_ERROR');

      // Concurrent file activity sync -> triggers HIGH same-branch overlap on src/login.ts
      aliceWs.send({
        type: 'file_activity_sync',
        payload: {
          branchName: 'feat/auth',
          files: [
            {
              pathKey: 'src/login.ts',
              isHashed: false,
              changeKind: 'modified',
              scope: 'working_tree',
            },
          ],
        },
      });
      bobWs.send({
        type: 'file_activity_sync',
        payload: {
          branchName: 'feat/auth',
          files: [
            {
              pathKey: 'src/login.ts',
              isHashed: false,
              changeKind: 'modified',
              scope: 'unpushed_commit',
            },
          ],
        },
      });

      const highOverlap = await aliceWs.waitForEvent((e) => {
        if (e.type !== 'overlap_alerts_updated') return false;
        const list = e.payload?.overlaps as Array<Record<string, unknown>> | undefined;
        return Boolean(list && list.length === 1 && list[0].severity === 'HIGH');
      });
      assert.ok(highOverlap);

      // Workspace 2 (Carol) never received WS1 presence or overlap events
      assert.equal(
        carolWs.events.some((e) => e.type === 'member_presence_changed' || e.type === 'overlap_alerts_updated'),
        false,
      );

      // REST polling fallback: Bob switches branch via REST PUT /presence and syncs via PUT /activity -> MEDIUM overlap
      const restPresence = await httpJson(srv.httpBase, `/api/v1/workspaces/${ws1Id}/presence`, {
        method: 'PUT',
        token: bobToken,
        body: {
          branchName: 'fix/auth-bug',
          branchState: 'branch',
          baseBranch: 'main',
          headCommitShort: '4444444',
          aheadCount: 1,
          behindCount: 0,
          status: 'online',
        },
      });
      assert.equal(restPresence.status, 200);

      const restActivity = await httpJson(srv.httpBase, `/api/v1/workspaces/${ws1Id}/activity`, {
        method: 'PUT',
        token: bobToken,
        body: {
          branchName: 'fix/auth-bug',
          files: [
            {
              pathKey: 'src/login.ts',
              isHashed: false,
              changeKind: 'modified',
              scope: 'working_tree',
            },
          ],
        },
      });
      assert.equal(restActivity.status, 200);
      assert.equal((restActivity.data.overlaps as Array<Record<string, unknown>>)[0].severity, 'MEDIUM');

      // REST GET /state returns full snapshot including both Alice instances and Bob
      const restState = await httpJson(srv.httpBase, `/api/v1/workspaces/${ws1Id}/state`, {
        token: aliceLaptopToken,
      });
      assert.equal(restState.status, 200);
      assert.equal((restState.data.presence as unknown[]).length, 3);
      assert.equal((restState.data.overlaps as Array<Record<string, unknown>>)[0].severity, 'MEDIUM');

      // Alice's laptop disconnects -> marked offline & laptop activity cleared -> overlap clears, desktop remains idle!
      await aliceWs.close();
      await bobWs.waitForEvent((e) => {
        if (e.type !== 'overlap_alerts_updated') return false;
        const list = e.payload?.overlaps as unknown[] | undefined;
        return Array.isArray(list) && list.length === 0;
      });

      const afterDisconnectState = await httpJson(srv.httpBase, `/api/v1/workspaces/${ws1Id}/state`, {
        token: bobToken,
      });
      const presenceRows = afterDisconnectState.data.presence as Array<Record<string, unknown>>;
      assert.equal(
        presenceRows.find((p) => p.clientInstanceId === 'alice-laptop')?.status,
        'offline',
      );
      assert.equal(
        presenceRows.find((p) => p.clientInstanceId === 'alice-desktop')?.status,
        'idle',
      );

      // REST DELETE /activity clears Bob's activity
      const clearRes = await httpJson(srv.httpBase, `/api/v1/workspaces/${ws1Id}/activity`, {
        method: 'DELETE',
        token: bobToken,
      });
      assert.equal(clearRes.status, 200);
      assert.equal(clearRes.data.cleared, true);

      await aliceDesktopWs.close();
      await bobWs.close();
      await carolWs.close();
    } finally {
      await srv.close();
    }
  });
});
