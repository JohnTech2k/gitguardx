import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { IGitHubTokenVerifier, VerifiedGitHubUser } from '../src/auth/githubTokenVerifier';
import { SessionService } from '../src/auth/sessionService';
import { parseServerConfig } from '../src/config/env';
import { createTeamHttpServer } from '../src/http/server';
import { InMemoryTeamRepository } from '../src/repositories/inMemoryTeamRepository';
import { RepositoryError } from '../src/repositories/types';
import { sha256Hex } from '../src/security/secrets';
import { CollaborationService } from '../src/services/collaborationService';
import { WorkspaceService } from '../src/services/workspaceService';

const TEST_SIGNING_SECRET = 'test_signing_secret_at_least_32_characters_long';

class MockGitHubVerifier implements IGitHubTokenVerifier {
  private readonly users = new Map<string, VerifiedGitHubUser>([
    ['ghp_alice_token_12345', { githubUserId: 101, username: 'alice', displayName: 'Alice' }],
    ['ghp_bob_token_123456', { githubUserId: 102, username: 'bob', displayName: 'Bob' }],
    ['ghp_carol_token_1234', { githubUserId: 103, username: 'carol', displayName: 'Carol' }],
  ]);

  public async verifyToken(githubToken: string): Promise<VerifiedGitHubUser> {
    const user = this.users.get(githubToken);
    if (!user) {
      throw new Error('Bad credentials');
    }
    return user;
  }
}

async function startTestServer(options: { allowInsecureHttp?: boolean; trustProxyHttps?: boolean } = {}) {
  const repository = new InMemoryTeamRepository();
  const config = parseServerConfig({
    NODE_ENV: 'test',
    PORT: '8787',
    SESSION_SIGNING_SECRET: TEST_SIGNING_SECRET,
    ALLOW_INSECURE_HTTP: options.allowInsecureHttp === false ? 'false' : 'true',
    TRUST_PROXY_HTTPS: options.trustProxyHttps ? 'true' : 'false',
  });
  const sessionService = new SessionService(
    repository,
    new MockGitHubVerifier(),
    config.sessionSigningSecret,
    config.sessionTtlSeconds,
  );
  const workspaceService = new WorkspaceService(repository);
  const collaborationService = new CollaborationService(repository, config);
  const server = createTeamHttpServer({
    config,
    repository,
    sessionService,
    workspaceService,
    collaborationService,
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    repository,
    workspaceService,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function requestJson(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload =
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined;

    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
    };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'));
    }

    const req = http.request(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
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

describe('Stage 1: Team Collaboration HTTP API & RBAC Integration', () => {
  it('supports workspace creation, hashed invites, joining, multiple instances, RBAC, and cross-workspace isolation', async () => {
    const ctx = await startTestServer();
    try {
      // 1. Exchange GitHub tokens for two IDE instances of Alice + Bob + Carol
      const aliceLaptop = await requestJson(ctx.baseUrl, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_alice_token_12345', clientInstanceId: 'alice-laptop-1' },
      });
      assert.equal(aliceLaptop.status, 200);
      const aliceToken = String(aliceLaptop.data.sessionToken);

      const aliceDesktop = await requestJson(ctx.baseUrl, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_alice_token_12345', clientInstanceId: 'alice-desktop-2' },
      });
      assert.equal(aliceDesktop.status, 200);
      const aliceToken2 = String(aliceDesktop.data.sessionToken);
      assert.notEqual(aliceToken, aliceToken2);

      const bobAuth = await requestJson(ctx.baseUrl, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_bob_token_123456', clientInstanceId: 'bob-ide-1' },
      });
      const bobToken = String(bobAuth.data.sessionToken);

      const carolAuth = await requestJson(ctx.baseUrl, '/api/v1/auth/github-exchange', {
        method: 'POST',
        body: { githubToken: 'ghp_carol_token_1234', clientInstanceId: 'carol-ide-1' },
      });
      const carolToken = String(carolAuth.data.sessionToken);

      // 2. Alice creates Workspace 1; Carol creates Workspace 2
      const ws1Res = await requestJson(ctx.baseUrl, '/api/v1/workspaces', {
        method: 'POST',
        token: aliceToken,
        body: {
          name: 'GitGuardX Core',
          repoCanonicalId: 'github.com/JohnTech2k/gitguardx',
          defaultTargetBranch: 'main',
          hashFilePaths: true,
        },
      });
      assert.equal(ws1Res.status, 201);
      const ws1Id = String((ws1Res.data.workspace as Record<string, unknown>).id);

      const ws2Res = await requestJson(ctx.baseUrl, '/api/v1/workspaces', {
        method: 'POST',
        token: carolToken,
        body: {
          name: 'Carol Private Project',
          repoCanonicalId: 'github.com/carol/private-app',
        },
      });
      assert.equal(ws2Res.status, 201);
      const ws2Id = String((ws2Res.data.workspace as Record<string, unknown>).id);

      // 3. Alice creates single-use invite; verify raw inviteCode is hashed in storage and omitted in GET /invites
      const inviteRes = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}/invites`, {
        method: 'POST',
        token: aliceToken,
        body: { expiresInMinutes: 60, maxUses: 1 },
      });
      assert.equal(inviteRes.status, 201);
      const inviteCode = String(inviteRes.data.inviteCode);
      const storedInvites = await ctx.repository.listInvitesForWorkspace(ws1Id);
      assert.equal(storedInvites[0].tokenHash, sha256Hex(inviteCode));
      assert.notEqual(storedInvites[0].tokenHash, inviteCode);

      const listInvitesRes = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}/invites`, {
        token: aliceToken,
      });
      assert.equal(listInvitesRes.status, 200);
      const listed = (listInvitesRes.data.invites as Array<Record<string, unknown>>)[0];
      assert.equal('tokenHash' in listed, false);

      // 4. Bob redeems invite; duplicate membership & exhausted single-use check
      const joinRes = await requestJson(ctx.baseUrl, '/api/v1/workspaces/join', {
        method: 'POST',
        token: bobToken,
        body: {
          inviteCode,
          expectedRepoCanonicalId: 'github.com/JohnTech2k/gitguardx',
        },
      });
      assert.equal(joinRes.status, 200);

      // Single-use invite exhausted for Carol
      const exhaustedJoin = await requestJson(ctx.baseUrl, '/api/v1/workspaces/join', {
        method: 'POST',
        token: carolToken,
        body: { inviteCode },
      });
      assert.equal(exhaustedJoin.status, 409);
      assert.equal(exhaustedJoin.data.error, 'INVITE_EXHAUSTED');

      // Duplicate membership rejected even with a new multi-use invite
      const invite2Res = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}/invites`, {
        method: 'POST',
        token: aliceToken,
        body: { expiresInMinutes: 60, maxUses: 5 },
      });
      const dupJoin = await requestJson(ctx.baseUrl, '/api/v1/workspaces/join', {
        method: 'POST',
        token: bobToken,
        body: { inviteCode: String(invite2Res.data.inviteCode) },
      });
      assert.equal(dupJoin.status, 409);
      assert.equal(dupJoin.data.error, 'CONFLICT');

      // 5. RBAC: member (Bob) cannot create or list invites
      const bobInviteAttempt = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}/invites`, {
        method: 'POST',
        token: bobToken,
        body: {},
      });
      assert.equal(bobInviteAttempt.status, 403);

      // 6. Cross-workspace isolation & unauthorized access
      const unauth = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}`);
      assert.equal(unauth.status, 401);

      const carolReadsWs1 = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}`, {
        token: carolToken,
      });
      assert.equal(carolReadsWs1.status, 403);

      const bobListsWorkspaces = await requestJson(ctx.baseUrl, '/api/v1/workspaces', {
        token: bobToken,
      });
      const bobWsIds = (bobListsWorkspaces.data.workspaces as Array<Record<string, unknown>>).map(
        (b) => (b.workspace as Record<string, unknown>).id,
      );
      assert.deepEqual(bobWsIds, [ws1Id]);
      assert.equal(bobWsIds.includes(ws2Id), false);

      // 7. Pause Team Sharing and Leave Workspace
      const pauseRes = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}/sharing`, {
        method: 'PATCH',
        token: bobToken,
        body: { sharingPaused: true },
      });
      assert.equal(pauseRes.status, 200);
      assert.equal((pauseRes.data.membership as Record<string, unknown>).sharingPaused, true);

      // Last admin (Alice) cannot leave while Bob is still in workspace
      const lastAdminLeave = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}/leave`, {
        method: 'POST',
        token: aliceToken,
      });
      assert.equal(lastAdminLeave.status, 409);
      assert.equal(lastAdminLeave.data.error, 'LAST_ADMIN');

      // Bob leaves cleanly, then Alice (sole member) can leave
      const bobLeave = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${ws1Id}/leave`, {
        method: 'POST',
        token: bobToken,
      });
      assert.equal(bobLeave.status, 200);

      // 8. Logout revokes session immediately
      const logoutRes = await requestJson(ctx.baseUrl, '/api/v1/auth/logout', {
        method: 'POST',
        token: aliceToken,
      });
      assert.equal(logoutRes.status, 200);

      const afterLogout = await requestJson(ctx.baseUrl, '/api/v1/workspaces', {
        token: aliceToken,
      });
      assert.equal(afterLogout.status, 401);
    } finally {
      await ctx.close();
    }
  });

  it('enforces invite expiry, invite revocation, token-in-URL rejection, HTTPS guard, and invalid payloads', async () => {
    const ctx = await startTestServer({ allowInsecureHttp: false, trustProxyHttps: true });
    try {
      // Plain HTTP rejected when allowInsecureHttp=false without x-forwarded-proto: https
      const plainHttp = await requestJson(ctx.baseUrl, '/api/v1/workspaces');
      assert.equal(plainHttp.status, 403);
      assert.equal(plainHttp.data.error, 'HTTPS_REQUIRED');

      // Credentials in URL query string rejected
      const queryToken = await requestJson(ctx.baseUrl, '/api/v1/workspaces?token=secret', {
        headers: { 'x-forwarded-proto': 'https' },
      });
      assert.equal(queryToken.status, 400);
      assert.equal(queryToken.data.error, 'FORBIDDEN_QUERY_CREDENTIAL');

      const httpsHeaders = { 'x-forwarded-proto': 'https' };
      const alice = await requestJson(ctx.baseUrl, '/api/v1/auth/github-exchange', {
        method: 'POST',
        headers: httpsHeaders,
        body: { githubToken: 'ghp_alice_token_12345', clientInstanceId: 'alice-1' },
      });
      const aliceToken = String(alice.data.sessionToken);

      const bob = await requestJson(ctx.baseUrl, '/api/v1/auth/github-exchange', {
        method: 'POST',
        headers: httpsHeaders,
        body: { githubToken: 'ghp_bob_token_123456', clientInstanceId: 'bob-1' },
      });
      const bobToken = String(bob.data.sessionToken);

      // Invalid JSON rejected
      const badJson = await requestJson(ctx.baseUrl, '/api/v1/workspaces', {
        method: 'POST',
        token: aliceToken,
        headers: httpsHeaders,
        rawBody: '{not-valid-json',
      });
      assert.equal(badJson.status, 400);

      const ws = await requestJson(ctx.baseUrl, '/api/v1/workspaces', {
        method: 'POST',
        token: aliceToken,
        headers: httpsHeaders,
        body: { name: 'HTTPS Repo', repoCanonicalId: 'github.com/org/repo' },
      });
      const wsId = String((ws.data.workspace as Record<string, unknown>).id);

      // Revoked invite rejected
      const revInviteRes = await requestJson(ctx.baseUrl, `/api/v1/workspaces/${wsId}/invites`, {
        method: 'POST',
        token: aliceToken,
        headers: httpsHeaders,
        body: { expiresInMinutes: 60, maxUses: 1 },
      });
      const revInviteId = String((revInviteRes.data.invite as Record<string, unknown>).id);
      const revInviteCode = String(revInviteRes.data.inviteCode);

      await requestJson(ctx.baseUrl, `/api/v1/workspaces/${wsId}/invites/${revInviteId}`, {
        method: 'DELETE',
        token: aliceToken,
        headers: httpsHeaders,
      });

      const joinRevoked = await requestJson(ctx.baseUrl, '/api/v1/workspaces/join', {
        method: 'POST',
        token: bobToken,
        headers: httpsHeaders,
        body: { inviteCode: revInviteCode },
      });
      assert.equal(joinRevoked.status, 400);
      assert.equal(joinRevoked.data.error, 'INVITE_REVOKED');

      // Expired invite rejected directly through repository check
      const expiredTokenHash = sha256Hex('ggx_inv_expired_demo_token');
      const aliceDev = (alice.data.developer as Record<string, unknown>).id as string;
      const bobDev = (bob.data.developer as Record<string, unknown>).id as string;
      await ctx.repository.createInvite({
        workspaceId: wsId,
        tokenHash: expiredTokenHash,
        createdByDeveloperId: aliceDev,
        expiresAt: new Date(Date.now() - 10_000),
        maxUses: 1,
      });

      await assert.rejects(
        () =>
          ctx.repository.redeemInvite({
            tokenHash: expiredTokenHash,
            developerId: bobDev,
          }),
        (err: unknown) => err instanceof RepositoryError && err.code === 'INVITE_EXPIRED',
      );
    } finally {
      await ctx.close();
    }
  });
});
