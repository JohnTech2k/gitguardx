import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  ITeamHttpTransport,
  TeamApiClient,
  TeamApiError,
  TeamHttpRequestOptions,
  TeamHttpResponse,
  buildTeamWebSocketUrl,
  validateTeamServerUrl,
} from '../src/team/teamApiClient';

class MockTeamHttpTransport implements ITeamHttpTransport {
  public readonly requests: TeamHttpRequestOptions[] = [];

  public constructor(
    private readonly handler: (options: TeamHttpRequestOptions) => TeamHttpResponse,
  ) {}

  public async request(options: TeamHttpRequestOptions): Promise<TeamHttpResponse> {
    this.requests.push(options);
    return this.handler(options);
  }
}

describe('Phase 4 Stage 3: TeamApiClient', () => {
  it('enforces HTTPS in production and allows local HTTP only when explicitly enabled', () => {
    assert.doesNotThrow(() => validateTeamServerUrl('https://team.gitguardx.dev', false));
    assert.throws(
      () => validateTeamServerUrl('http://team.gitguardx.dev', true),
      (err: unknown) => err instanceof TeamApiError && err.kind === 'invalid-url',
    );
    assert.throws(
      () => validateTeamServerUrl('http://127.0.0.1:8787', false),
      (err: unknown) => err instanceof TeamApiError && err.kind === 'invalid-url',
    );
    assert.doesNotThrow(() => validateTeamServerUrl('http://127.0.0.1:8787', true));
    assert.throws(
      () => validateTeamServerUrl('https://team.example.com?token=abc', false),
      (err: unknown) => err instanceof TeamApiError && err.kind === 'invalid-url',
    );

    const wsUrl = buildTeamWebSocketUrl('https://team.example.com/base/', 'ws-1', false);
    assert.equal(wsUrl, 'wss://team.example.com/base/ws/workspaces/ws-1');
    assert.equal(wsUrl.includes('token'), false);
  });

  it('sends Bearer auth headers and parses workspace creation, joining, and invite responses', async () => {
    const sampleWorkspace = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Core Repo',
      repoCanonicalId: 'github.com/JohnTech2k/gitguardx',
      defaultTargetBranch: 'main',
      hashFilePaths: true,
      presenceTtlSeconds: 300,
      activityRetentionHours: 24,
      createdBy: 'dev-1',
      createdAt: '2026-12-14T10:00:00Z',
    };
    const sampleMembership = {
      workspaceId: sampleWorkspace.id,
      developerId: 'dev-1',
      role: 'admin',
      sharingPaused: false,
      joinedAt: '2026-12-14T10:00:00Z',
    };

    const transport = new MockTeamHttpTransport((req) => {
      assert.equal(req.headers.Authorization, 'Bearer ggx_sess_test.sig');
      if (req.url.endsWith('/api/v1/workspaces') && req.method === 'POST') {
        return {
          statusCode: 201,
          body: JSON.stringify({ workspace: sampleWorkspace, membership: sampleMembership }),
        };
      }
      if (req.url.endsWith('/api/v1/workspaces/join')) {
        return {
          statusCode: 200,
          body: JSON.stringify({
            workspace: sampleWorkspace,
            membership: { ...sampleMembership, role: 'member' },
          }),
        };
      }
      if (req.url.endsWith('/invites') && req.method === 'POST') {
        return {
          statusCode: 201,
          body: JSON.stringify({
            invite: {
              id: 'inv-1',
              workspaceId: sampleWorkspace.id,
              createdBy: 'dev-1',
              expiresAtIso: '2026-12-15T10:00:00Z',
              maxUses: 1,
              useCount: 0,
              revokedAtIso: null,
              createdAtIso: '2026-12-14T10:00:00Z',
            },
            inviteCode: 'ggx_inv_secret123456',
          }),
        };
      }
      return { statusCode: 404, body: JSON.stringify({ error: 'NOT_FOUND', message: 'Missing' }) };
    });

    const client = new TeamApiClient(transport);
    const created = await client.createWorkspace(
      'https://team.example.com',
      'ggx_sess_test.sig',
      false,
      { name: 'Core Repo', repoCanonicalId: 'github.com/JohnTech2k/gitguardx', hashFilePaths: true },
    );
    assert.equal(created.workspace.name, 'Core Repo');
    assert.equal(created.membership.role, 'admin');

    const invite = await client.createInvite(
      'https://team.example.com',
      'ggx_sess_test.sig',
      false,
      sampleWorkspace.id,
      { maxUses: 1 },
    );
    assert.equal(invite.inviteCode, 'ggx_inv_secret123456');

    const joined = await client.joinWorkspace(
      'https://team.example.com',
      'ggx_sess_test.sig',
      false,
      { inviteCode: 'ggx_inv_secret123456' },
    );
    assert.equal(joined.membership.role, 'member');
  });

  it('redacts tokens and maps 401, 403 sharing-paused, 409, and 429 API errors', async () => {
    let statusToReturn = 401;
    let bodyToReturn = { error: 'UNAUTHORIZED', message: 'Invalid ggx_sess_leaked12345.sig' };

    const transport = new MockTeamHttpTransport(() => ({
      statusCode: statusToReturn,
      body: JSON.stringify(bodyToReturn),
    }));
    const client = new TeamApiClient(transport);

    await assert.rejects(
      () => client.listWorkspaces('https://team.example.com', 'ggx_sess_leaked12345.sig', false),
      (err: unknown) =>
        err instanceof TeamApiError &&
        err.kind === 'unauthorized' &&
        !err.message.includes('ggx_sess_leaked12345.sig'),
    );

    statusToReturn = 403;
    bodyToReturn = { error: 'SHARING_PAUSED', message: 'Sharing is paused' };
    await assert.rejects(
      () => client.getWorkspaceState('https://team.example.com', 'ggx_sess_tok.sig', false, 'ws-1'),
      (err: unknown) => err instanceof TeamApiError && err.kind === 'sharing-paused',
    );

    statusToReturn = 409;
    bodyToReturn = { error: 'INVITE_EXHAUSTED', message: 'Invite ggx_inv_mysecret9999 exhausted' };
    await assert.rejects(
      () =>
        client.joinWorkspace('https://team.example.com', 'ggx_sess_tok.sig', false, {
          inviteCode: 'ggx_inv_mysecret9999',
        }),
      (err: unknown) =>
        err instanceof TeamApiError &&
        err.kind === 'conflict' &&
        !err.message.includes('ggx_inv_mysecret9999'),
    );

    statusToReturn = 429;
    bodyToReturn = { error: 'RATE_LIMITED', message: 'Too many requests' };
    await assert.rejects(
      () => client.listWorkspaces('https://team.example.com', 'ggx_sess_tok.sig', false),
      (err: unknown) => err instanceof TeamApiError && err.kind === 'rate-limited',
    );
  });
});
