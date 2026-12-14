import { randomBytes } from 'node:crypto';
import { ISecretStore } from '../github/githubAuthService';
import {
  ITeamBlindIndexKeyStore,
  StoredTeamSession,
  TeamAuthState,
  TeamDeveloperProfile,
} from '../types/team';

const TEAM_SESSION_KEY = 'gitguard.team.session';
const TEAM_CLIENT_INSTANCE_KEY = 'gitguard.team.clientInstanceId';
const TEAM_HMAC_KEY_PREFIX = 'gitguard.team.hmacKey.';

export interface TeamExchangeClient {
  exchangeGitHubToken(
    serverUrl: string,
    githubToken: string,
    clientInstanceId: string,
    allowLocalHttp: boolean,
  ): Promise<{
    readonly sessionToken: string;
    readonly expiresAtIso: string;
    readonly clientInstanceId: string;
    readonly developer: TeamDeveloperProfile;
  }>;

  logout(serverUrl: string, sessionToken: string, allowLocalHttp: boolean): Promise<void>;
}

function isValidStoredSession(raw: unknown): raw is StoredTeamSession {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  const dev = obj.developer as Record<string, unknown> | undefined;
  return (
    typeof obj.sessionToken === 'string' &&
    obj.sessionToken.trim().length > 0 &&
    typeof obj.expiresAtIso === 'string' &&
    typeof obj.clientInstanceId === 'string' &&
    typeof obj.serverUrl === 'string' &&
    Boolean(dev) &&
    typeof dev?.id === 'string' &&
    typeof dev?.username === 'string'
  );
}

/**
 * Manages GuitGuardX Team session tokens in SecretStorage (completely separate from GitHub tokens).
 * Also implements ITeamBlindIndexKeyStore for Stage 4 per-workspace HMAC blind-index secrets.
 */
export class TeamAuthService implements ITeamBlindIndexKeyStore {
  public constructor(private readonly secretStore: ISecretStore) {}

  public async getOrCreateClientInstanceId(): Promise<string> {
    const existing = (await this.secretStore.get(TEAM_CLIENT_INSTANCE_KEY))?.trim();
    if (existing && /^[A-Za-z0-9._:-]{4,128}$/.test(existing)) {
      return existing;
    }

    const generated = `ggx-ide-${randomBytes(8).toString('hex')}`;
    await this.secretStore.store(TEAM_CLIENT_INSTANCE_KEY, generated);
    return generated;
  }

  public async connectWithGitHubToken(
    client: TeamExchangeClient,
    serverUrl: string,
    githubToken: string,
    allowLocalHttp: boolean,
  ): Promise<TeamAuthState> {
    const normalizedServerUrl = serverUrl.trim().replace(/\/+$/, '');
    const clientInstanceId = await this.getOrCreateClientInstanceId();

    const exchanged = await client.exchangeGitHubToken(
      normalizedServerUrl,
      githubToken,
      clientInstanceId,
      allowLocalHttp,
    );

    const session: StoredTeamSession = {
      sessionToken: exchanged.sessionToken,
      expiresAtIso: exchanged.expiresAtIso,
      clientInstanceId: exchanged.clientInstanceId,
      serverUrl: normalizedServerUrl,
      developer: exchanged.developer,
    };

    await this.secretStore.store(TEAM_SESSION_KEY, JSON.stringify(session));

    return {
      status: 'connected',
      developer: session.developer,
      clientInstanceId: session.clientInstanceId,
      expiresAtIso: session.expiresAtIso,
      serverUrl: session.serverUrl,
    };
  }

  public async restoreSession(
    expectedServerUrl?: string,
    nowMs: number = Date.now(),
  ): Promise<TeamAuthState> {
    const session = await this.readStoredSession();
    if (!session) {
      return { status: 'disconnected' };
    }

    if (expectedServerUrl) {
      const normalizedExpected = expectedServerUrl.trim().replace(/\/+$/, '');
      if (normalizedExpected && session.serverUrl !== normalizedExpected) {
        return {
          status: 'disconnected',
          message: 'Stored team session belongs to a different server URL.',
        };
      }
    }

    const expiresAtMs = Date.parse(session.expiresAtIso);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      await this.secretStore.delete(TEAM_SESSION_KEY);
      return {
        status: 'expired',
        message: 'Your GuitGuardX team session expired. Reconnect your team account.',
      };
    }

    return {
      status: 'connected',
      developer: session.developer,
      clientInstanceId: session.clientInstanceId,
      expiresAtIso: session.expiresAtIso,
      serverUrl: session.serverUrl,
    };
  }

  /**
   * Returns an active team session token strictly for internal API/WS headers.
   * Never expose this value to Webviews, settings, or logs.
   */
  public async getValidAccessToken(
    expectedServerUrl?: string,
    nowMs: number = Date.now(),
  ): Promise<{ readonly token: string; readonly session: StoredTeamSession } | null> {
    const session = await this.readStoredSession();
    if (!session) {
      return null;
    }

    if (expectedServerUrl) {
      const normalizedExpected = expectedServerUrl.trim().replace(/\/+$/, '');
      if (normalizedExpected && session.serverUrl !== normalizedExpected) {
        return null;
      }
    }

    const expiresAtMs = Date.parse(session.expiresAtIso);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      await this.secretStore.delete(TEAM_SESSION_KEY);
      return null;
    }

    return { token: session.sessionToken, session };
  }

  public async markSessionExpiredOrRevoked(): Promise<TeamAuthState> {
    await this.secretStore.delete(TEAM_SESSION_KEY);
    return {
      status: 'expired',
      message: 'Team session expired or was revoked by the server. Please reconnect.',
    };
  }

  public async disconnect(
    client?: TeamExchangeClient,
    allowLocalHttp: boolean = false,
  ): Promise<TeamAuthState> {
    const existing = await this.readStoredSession();
    await this.secretStore.delete(TEAM_SESSION_KEY);

    if (existing && client) {
      try {
        await client.logout(existing.serverUrl, existing.sessionToken, allowLocalHttp);
      } catch {
        // Local session deletion still guarantees clean client logout even if server is unreachable.
      }
    }

    return {
      status: 'disconnected',
      message: 'Disconnected from team account.',
    };
  }

  public async getWorkspacePathKey(workspaceId: string): Promise<string | undefined> {
    const raw = await this.secretStore.get(`${TEAM_HMAC_KEY_PREFIX}${workspaceId}`);
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  public async setWorkspacePathKey(workspaceId: string, secretKey: string): Promise<void> {
    await this.secretStore.store(`${TEAM_HMAC_KEY_PREFIX}${workspaceId}`, secretKey.trim());
  }

  public async deleteWorkspacePathKey(workspaceId: string): Promise<void> {
    await this.secretStore.delete(`${TEAM_HMAC_KEY_PREFIX}${workspaceId}`);
  }

  private async readStoredSession(): Promise<StoredTeamSession | null> {
    const raw = await this.secretStore.get(TEAM_SESSION_KEY);
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      return isValidStoredSession(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}
