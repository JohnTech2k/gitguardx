import {
  GitHubAuthMethod,
  GitHubConnectionState,
} from '../types/github';
import {
  GitHubApiClient,
  GitHubApiError,
  redactSensitiveTokens,
} from './githubApiClient';

export interface ISecretStore {
  get(key: string): Thenable<string | undefined> | Promise<string | undefined>;
  store(key: string, value: string): Thenable<void> | Promise<void>;
  delete(key: string): Thenable<void> | Promise<void>;
}

export interface DeviceCodePromptInfo {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresInSeconds: number;
}

export interface DeviceFlowCallbacks {
  readonly onUserCode: (info: DeviceCodePromptInfo) => Promise<void> | void;
  readonly signal?: AbortSignal;
}

interface GitHubUserResponse {
  readonly login?: unknown;
  readonly name?: unknown;
  readonly avatar_url?: unknown;
}

interface DeviceCodeApiResponse {
  readonly device_code?: unknown;
  readonly user_code?: unknown;
  readonly verification_uri?: unknown;
  readonly expires_in?: unknown;
  readonly interval?: unknown;
  readonly error?: unknown;
  readonly error_description?: unknown;
}

interface DeviceTokenApiResponse {
  readonly access_token?: unknown;
  readonly scope?: unknown;
  readonly error?: unknown;
  readonly error_description?: unknown;
  readonly interval?: unknown;
}

const SECRET_TOKEN_KEY = 'gitguard.github.accessToken';
const SECRET_METHOD_KEY = 'gitguard.github.authMethod';
const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const DEVICE_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const DEFAULT_OAUTH_SCOPES = 'repo read:user';

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('GitHub authentication cancelled.'));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('GitHub authentication cancelled.'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Manages GitHub authentication lifecycle using SecretStorage (never settings, logs, or webviews).
 */
export class GitHubAuthService {
  public constructor(
    private readonly secretStore: ISecretStore,
    private readonly apiClient: GitHubApiClient,
  ) {}

  /**
   * Reads the stored token internally for authenticated REST API calls. Never expose to webviews.
   */
  public async getStoredToken(): Promise<string | undefined> {
    const token = await this.secretStore.get(SECRET_TOKEN_KEY);
    const trimmed = token?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  public async getStoredAuthMethod(): Promise<GitHubAuthMethod> {
    const method = await this.secretStore.get(SECRET_METHOD_KEY);
    return method === 'device-flow' ? 'device-flow' : 'personal-access-token';
  }

  /**
   * Validates an access token against GitHub `/user` and persists it in SecretStorage only if valid.
   */
  public async connectWithToken(
    rawToken: string,
    method: GitHubAuthMethod = 'personal-access-token',
  ): Promise<GitHubConnectionState> {
    const token = rawToken.trim();
    if (!token) {
      return {
        status: 'invalid',
        reason: 'invalid',
        message: 'Access token cannot be empty.',
      };
    }

    const verified = await this.verifyToken(token, method);
    if (verified.status === 'connected') {
      await this.secretStore.store(SECRET_TOKEN_KEY, token);
      await this.secretStore.store(SECRET_METHOD_KEY, method);
    }

    return verified;
  }

  /**
   * Connects using GitHub's OAuth 2.0 Device Authorization Grant (no client secret required).
   */
  public async connectWithDeviceFlow(
    rawClientId: string,
    callbacks: DeviceFlowCallbacks,
    scope: string = DEFAULT_OAUTH_SCOPES,
  ): Promise<GitHubConnectionState> {
    const clientId = rawClientId.trim();
    if (!clientId) {
      return {
        status: 'invalid',
        reason: 'invalid',
        message:
          'GitHub OAuth Client ID is not configured. Set gitguard.github.oauthClientId or connect with a Personal Access Token.',
      };
    }

    try {
      const codeResponse = await this.apiClient.postForm<DeviceCodeApiResponse>(DEVICE_CODE_URL, {
        client_id: clientId,
        scope,
      });

      if (
        typeof codeResponse.device_code !== 'string' ||
        typeof codeResponse.user_code !== 'string' ||
        typeof codeResponse.verification_uri !== 'string'
      ) {
        const errMsg =
          typeof codeResponse.error_description === 'string'
            ? codeResponse.error_description
            : 'GitHub Device Flow did not return a valid device code.';
        return {
          status: 'invalid',
          reason: 'invalid',
          message: redactSensitiveTokens(errMsg),
        };
      }

      const expiresInSeconds =
        typeof codeResponse.expires_in === 'number' && codeResponse.expires_in > 0
          ? codeResponse.expires_in
          : 900;
      let pollIntervalMs =
        typeof codeResponse.interval === 'number' && codeResponse.interval > 0
          ? codeResponse.interval * 1000
          : 5000;

      await callbacks.onUserCode({
        userCode: codeResponse.user_code,
        verificationUri: codeResponse.verification_uri,
        expiresInSeconds,
      });

      const deadlineMs = Date.now() + expiresInSeconds * 1000;
      while (Date.now() < deadlineMs) {
        await sleepWithAbort(pollIntervalMs, callbacks.signal);

        const tokenResponse = await this.apiClient.postForm<DeviceTokenApiResponse>(
          DEVICE_TOKEN_URL,
          {
            client_id: clientId,
            device_code: codeResponse.device_code,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          },
        );

        if (typeof tokenResponse.access_token === 'string' && tokenResponse.access_token.trim()) {
          return await this.connectWithToken(tokenResponse.access_token, 'device-flow');
        }

        const oauthError = typeof tokenResponse.error === 'string' ? tokenResponse.error : '';
        if (oauthError === 'authorization_pending') {
          continue;
        }
        if (oauthError === 'slow_down') {
          const nextInterval =
            typeof tokenResponse.interval === 'number' && tokenResponse.interval > 0
              ? tokenResponse.interval * 1000
              : pollIntervalMs + 5000;
          pollIntervalMs = nextInterval;
          continue;
        }
        if (oauthError === 'expired_token') {
          return {
            status: 'invalid',
            reason: 'expired',
            message: 'GitHub device authorization code expired. Try connecting again.',
          };
        }
        if (oauthError === 'access_denied') {
          return {
            status: 'disconnected',
            message: 'GitHub authorization was cancelled by the user.',
          };
        }

        const desc =
          typeof tokenResponse.error_description === 'string'
            ? tokenResponse.error_description
            : oauthError || 'GitHub Device Flow authorization failed.';
        return {
          status: 'invalid',
          reason: 'invalid',
          message: redactSensitiveTokens(desc),
        };
      }

      return {
        status: 'invalid',
        reason: 'expired',
        message: 'GitHub device authorization timed out before approval.',
      };
    } catch (error) {
      if (error instanceof GitHubApiError) {
        return {
          status: 'invalid',
          reason: error.kind === 'network' ? 'network' : 'invalid',
          message: error.message,
        };
      }
      const msg = error instanceof Error ? error.message : 'GitHub Device Flow failed.';
      if (msg.toLowerCase().includes('cancelled')) {
        return { status: 'disconnected', message: msg };
      }
      return {
        status: 'invalid',
        reason: 'network',
        message: redactSensitiveTokens(msg),
      };
    }
  }

  public async disconnect(): Promise<GitHubConnectionState> {
    await this.secretStore.delete(SECRET_TOKEN_KEY);
    await this.secretStore.delete(SECRET_METHOD_KEY);
    return {
      status: 'disconnected',
      message: 'Disconnected from GitHub.',
    };
  }

  public async checkConnection(): Promise<GitHubConnectionState> {
    const token = await this.getStoredToken();
    if (!token) {
      return {
        status: 'disconnected',
      };
    }

    const method = await this.getStoredAuthMethod();
    return this.verifyToken(token, method);
  }

  private async verifyToken(
    token: string,
    method: GitHubAuthMethod,
  ): Promise<GitHubConnectionState> {
    try {
      const response = await this.apiClient.get<GitHubUserResponse>('/user', token);
      const login = typeof response.data.login === 'string' ? response.data.login : null;
      if (!login) {
        return {
          status: 'invalid',
          reason: 'invalid',
          message: 'GitHub returned an unexpected user profile response.',
        };
      }

      const scopesHeader = response.headers['x-oauth-scopes'] ?? '';
      const scopes = scopesHeader
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      return {
        status: 'connected',
        username: login,
        displayName: typeof response.data.name === 'string' ? response.data.name : null,
        avatarUrl: typeof response.data.avatar_url === 'string' ? response.data.avatar_url : null,
        authMethod: method,
        scopes,
        checkedAtIso: new Date().toISOString(),
      };
    } catch (error) {
      if (error instanceof GitHubApiError) {
        if (error.kind === 'unauthorized') {
          return {
            status: 'invalid',
            reason: 'revoked',
            message: 'Stored GitHub credentials are expired or revoked. Reconnect GitHub.',
          };
        }
        if (error.kind === 'rate-limited') {
          return {
            status: 'invalid',
            reason: 'rate-limited',
            message: error.message,
          };
        }
        if (error.kind === 'network') {
          return {
            status: 'invalid',
            reason: 'network',
            message: error.message,
          };
        }
        return {
          status: 'invalid',
          reason: 'invalid',
          message: redactSensitiveTokens(error.message, [token]),
        };
      }

      return {
        status: 'invalid',
        reason: 'network',
        message: 'Unable to verify GitHub connection.',
      };
    }
  }
}
