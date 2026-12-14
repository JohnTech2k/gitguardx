import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { ISecretStore } from '../src/github/githubAuthService';
import { TeamAuthService, TeamExchangeClient } from '../src/team/teamAuthService';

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

describe('Phase 4 Stage 3: TeamAuthService', () => {
  it('stores team session separately from GitHub tokens, restores across restarts, and logs out cleanly', async () => {
    const secrets = new MemorySecretStore();
    await secrets.store('gitguard.github.accessToken', 'ghp_github_personal_token_999');

    let logoutCalledWithToken = '';
    const exchangeClient: TeamExchangeClient = {
      async exchangeGitHubToken(serverUrl, githubToken, clientInstanceId) {
        assert.equal(serverUrl, 'https://team.example.com');
        assert.equal(githubToken, 'ghp_github_personal_token_999');
        assert.match(clientInstanceId, /^ggx-ide-/);
        return {
          sessionToken: 'ggx_sess_payload.signature123',
          expiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
          clientInstanceId,
          developer: {
            id: 'dev-1',
            username: 'octocat',
            displayName: 'Octo Cat',
          },
        };
      },
      async logout(_serverUrl, sessionToken) {
        logoutCalledWithToken = sessionToken;
      },
    };

    const auth = new TeamAuthService(secrets);
    const connected = await auth.connectWithGitHubToken(
      exchangeClient,
      'https://team.example.com/',
      'ghp_github_personal_token_999',
      false,
    );

    assert.equal(connected.status, 'connected');
    assert.equal(connected.developer.username, 'octocat');
    // GitHub token remains isolated and untouched.
    assert.equal(await secrets.get('gitguard.github.accessToken'), 'ghp_github_personal_token_999');
    assert.ok(await secrets.get('gitguard.team.session'));

    // Simulate IDE restart with a new TeamAuthService reading SecretStorage.
    const restartedAuth = new TeamAuthService(secrets);
    const restored = await restartedAuth.restoreSession('https://team.example.com');
    assert.equal(restored.status, 'connected');
    assert.equal(restored.developer.username, 'octocat');

    const tokenData = await restartedAuth.getValidAccessToken('https://team.example.com');
    assert.equal(tokenData?.token, 'ggx_sess_payload.signature123');

    // Logout revokes server-side and deletes team session while keeping GitHub token.
    const disconnected = await restartedAuth.disconnect(exchangeClient, false);
    assert.equal(disconnected.status, 'disconnected');
    assert.equal(logoutCalledWithToken, 'ggx_sess_payload.signature123');
    assert.equal(await secrets.get('gitguard.team.session'), undefined);
    assert.equal(await secrets.get('gitguard.github.accessToken'), 'ghp_github_personal_token_999');
  });

  it('detects expired sessions and clears expired credentials from SecretStorage', async () => {
    const secrets = new MemorySecretStore();
    await secrets.store(
      'gitguard.team.session',
      JSON.stringify({
        sessionToken: 'ggx_sess_old.sig',
        expiresAtIso: '2020-01-01T00:00:00.000Z',
        clientInstanceId: 'ggx-ide-1111',
        serverUrl: 'https://team.example.com',
        developer: { id: 'dev-1', username: 'octocat', displayName: null },
      }),
    );

    const auth = new TeamAuthService(secrets);
    const restored = await auth.restoreSession('https://team.example.com', Date.now());
    assert.equal(restored.status, 'expired');
    assert.equal(await secrets.get('gitguard.team.session'), undefined);
    assert.equal(await auth.getValidAccessToken('https://team.example.com'), null);
  });

  it('manages Stage 4 per-workspace HMAC blind-index keys in SecretStorage', async () => {
    const secrets = new MemorySecretStore();
    const auth = new TeamAuthService(secrets);

    await auth.setWorkspacePathKey('ws-123', 'hmac-secret-key-abc');
    assert.equal(await auth.getWorkspacePathKey('ws-123'), 'hmac-secret-key-abc');
    await auth.deleteWorkspacePathKey('ws-123');
    assert.equal(await auth.getWorkspacePathKey('ws-123'), undefined);
  });
});
