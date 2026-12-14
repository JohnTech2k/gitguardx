import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  GitHubApiClient,
  GitHubApiError,
  HttpRequestOptions,
  HttpResponse,
  IHttpTransport,
  redactSensitiveTokens,
} from '../src/github/githubApiClient';
import { GitHubAuthService, ISecretStore } from '../src/github/githubAuthService';

class MemorySecretStore implements ISecretStore {
  public readonly map = new Map<string, string>();

  public async get(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }

  public async store(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }

  public async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

class MockHttpTransport implements IHttpTransport {
  public readonly requests: HttpRequestOptions[] = [];

  public constructor(
    private readonly handler: (options: HttpRequestOptions) => Promise<HttpResponse> | HttpResponse,
  ) {}

  public async request(options: HttpRequestOptions): Promise<HttpResponse> {
    this.requests.push(options);
    return this.handler(options);
  }
}

describe('Stage 1: GitHubAuthService & Token Security', () => {
  it('returns disconnected when credentials are missing', async () => {
    const secrets = new MemorySecretStore();
    const client = new GitHubApiClient(
      new MockHttpTransport(() => ({ statusCode: 200, headers: {}, body: '{}' })),
    );
    const auth = new GitHubAuthService(secrets, client);

    const state = await auth.checkConnection();
    assert.equal(state.status, 'disconnected');
    assert.equal(await auth.getStoredToken(), undefined);
  });

  it('validates, stores, and retrieves credentials on connect and clears them on disconnect', async () => {
    const secrets = new MemorySecretStore();
    const transport = new MockHttpTransport((req) => {
      assert.equal(req.headers.Authorization, 'Bearer ghp_validSecretToken12345');
      return {
        statusCode: 200,
        headers: {
          'x-oauth-scopes': 'repo, read:user',
          'x-ratelimit-remaining': '4999',
        },
        body: JSON.stringify({ login: 'octocat', name: 'The Octocat' }),
      };
    });

    const auth = new GitHubAuthService(secrets, new GitHubApiClient(transport));
    const connected = await auth.connectWithToken('ghp_validSecretToken12345');

    assert.equal(connected.status, 'connected');
    assert.equal(connected.username, 'octocat');
    assert.equal(connected.displayName, 'The Octocat');
    assert.deepEqual(connected.scopes, ['repo', 'read:user']);
    assert.equal(await auth.getStoredToken(), 'ghp_validSecretToken12345');

    const rechecked = await auth.checkConnection();
    assert.equal(rechecked.status, 'connected');
    assert.equal(rechecked.username, 'octocat');

    const disconnected = await auth.disconnect();
    assert.equal(disconnected.status, 'disconnected');
    assert.equal(await auth.getStoredToken(), undefined);
  });

  it('handles invalid, expired, and revoked credentials gracefully without storing invalid tokens', async () => {
    const secrets = new MemorySecretStore();
    const transport = new MockHttpTransport(() => ({
      statusCode: 401,
      headers: {},
      body: JSON.stringify({ message: 'Bad credentials for ghp_expiredToken999999' }),
    }));
    const auth = new GitHubAuthService(secrets, new GitHubApiClient(transport));

    const connectAttempt = await auth.connectWithToken('ghp_expiredToken999999');
    assert.equal(connectAttempt.status, 'invalid');
    assert.equal(connectAttempt.reason, 'revoked');
    assert.equal(await auth.getStoredToken(), undefined);

    // Simulate pre-existing stored token that was later revoked on GitHub.
    await secrets.store('gitguard.github.accessToken', 'ghp_revokedToken999999');
    const checked = await auth.checkConnection();
    assert.equal(checked.status, 'invalid');
    assert.equal(checked.reason, 'revoked');
    assert.equal(checked.message.includes('ghp_revokedToken999999'), false);
  });

  it('redacts tokens and embedded URL credentials from errors', () => {
    const redacted = redactSensitiveTokens(
      'Authorization: Bearer ghp_secret123456789 failed at https://alice:mypassword@github.com/org/repo.git',
      ['custom_secret_token_xyz'],
    );
    assert.equal(redacted.includes('ghp_secret123456789'), false);
    assert.equal(redacted.includes('mypassword'), false);
    assert.match(redacted, /\[REDACTED_TOKEN\]/);

    const err = new GitHubApiError('http-error', 500, 'Token github_pat_1234567890abcdef leaked');
    assert.equal(err.message.includes('github_pat_1234567890abcdef'), false);
  });

  it('rejects non-HTTPS URLs', async () => {
    const client = new GitHubApiClient(
      new MockHttpTransport(() => ({ statusCode: 200, headers: {}, body: '{}' })),
    );
    await assert.rejects(() => client.get('http://api.github.com/user'), (err: unknown) => {
      return err instanceof GitHubApiError && err.kind === 'invalid-url';
    });
  });

  it('completes OAuth Device Flow without a client secret', async () => {
    const secrets = new MemorySecretStore();
    let pollCalls = 0;
    const transport = new MockHttpTransport((req) => {
      if (req.url === 'https://github.com/login/device/code') {
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({
            device_code: 'dev-code-1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 0.01,
          }),
        };
      }
      if (req.url === 'https://github.com/login/oauth/access_token') {
        pollCalls += 1;
        if (pollCalls === 1) {
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({ error: 'authorization_pending' }),
          };
        }
        return {
          statusCode: 200,
          headers: {},
          body: JSON.stringify({ access_token: 'gho_deviceFlowToken1234' }),
        };
      }
      if (req.url === 'https://api.github.com/user') {
        return {
          statusCode: 200,
          headers: { 'x-oauth-scopes': 'repo, read:user' },
          body: JSON.stringify({ login: 'device-user', name: 'Device User' }),
        };
      }
      return { statusCode: 404, headers: {}, body: '{}' };
    });

    const auth = new GitHubAuthService(secrets, new GitHubApiClient(transport));
    let seenUserCode = '';
    const result = await auth.connectWithDeviceFlow('Iv1.testClientId', {
      onUserCode: (info) => {
        seenUserCode = info.userCode;
      },
    });

    assert.equal(seenUserCode, 'ABCD-1234');
    assert.equal(result.status, 'connected');
    assert.equal(result.authMethod, 'device-flow');
    assert.equal(result.username, 'device-user');
    assert.equal(await auth.getStoredToken(), 'gho_deviceFlowToken1234');
  });
});
