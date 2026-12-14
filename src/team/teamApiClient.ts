import * as http from 'node:http';
import * as https from 'node:https';
import { redactSensitiveTokens } from '../github/githubApiClient';
import {
  TeamDeveloperProfile,
  TeamFileActivitySyncPayload,
  TeamMembership,
  TeamOverlapAlert,
  TeamPresenceUpdatePayload,
  TeamWorkspace,
  TeamWorkspaceBundle,
  TeamWorkspaceInvite,
  TeamWorkspaceSnapshot,
} from '../types/team';
import { TeamExchangeClient } from './teamAuthService';

export interface TeamHttpRequestOptions {
  readonly url: string;
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export interface TeamHttpResponse {
  readonly statusCode: number;
  readonly body: string;
}

export interface ITeamHttpTransport {
  request(options: TeamHttpRequestOptions): Promise<TeamHttpResponse>;
}

export type TeamApiErrorKind =
  | 'invalid-url'
  | 'unauthorized'
  | 'forbidden'
  | 'sharing-paused'
  | 'not-found'
  | 'conflict'
  | 'rate-limited'
  | 'validation'
  | 'network'
  | 'parse-error'
  | 'http-error';

const DEFAULT_TIMEOUT_MS = 10_000;
const LOCALHOST_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function redactTeamSecrets(
  message: string,
  knownSecrets: readonly string[] = [],
): string {
  const base = redactSensitiveTokens(message, knownSecrets);
  return base.replace(/\bggx_(sess|inv)_[A-Za-z0-9_.\-]{8,}\b/g, '[REDACTED_SECRET]');
}

export class TeamApiError extends Error {
  public constructor(
    public readonly kind: TeamApiErrorKind,
    public readonly statusCode: number,
    public readonly serverCode: string | null,
    message: string,
  ) {
    super(redactTeamSecrets(message));
    this.name = 'TeamApiError';
  }
}

/**
 * Validates that a team backend base URL uses HTTPS (or localhost HTTP when explicitly allowed)
 * and does not contain embedded credentials or query strings.
 */
export function validateTeamServerUrl(rawUrl: string, allowLocalHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new TeamApiError('invalid-url', 0, null, 'Invalid team backend URL.');
  }

  if (parsed.username || parsed.password) {
    throw new TeamApiError(
      'invalid-url',
      0,
      null,
      'Team server URL must not contain embedded credentials.',
    );
  }
  if (parsed.search || parsed.hash) {
    throw new TeamApiError(
      'invalid-url',
      0,
      null,
      'Team server URL must not contain query parameters or fragments.',
    );
  }

  if (parsed.protocol === 'https:') {
    return parsed;
  }

  if (parsed.protocol === 'http:') {
    if (allowLocalHttp && LOCALHOST_NAMES.has(parsed.hostname.toLowerCase())) {
      return parsed;
    }
    throw new TeamApiError(
      'invalid-url',
      0,
      null,
      'HTTPS is required for team backend URLs (local HTTP is only allowed for localhost when gitguard.team.allowLocalHttp is enabled).',
    );
  }

  throw new TeamApiError('invalid-url', 0, null, 'Unsupported team server URL scheme.');
}

/**
 * Converts a validated HTTP(S) server base URL into a WebSocket URL (wss:// or local ws://).
 * Never appends credentials to the URL.
 */
export function buildTeamWebSocketUrl(
  rawServerUrl: string,
  workspaceId: string,
  allowLocalHttp: boolean,
): string {
  const base = validateTeamServerUrl(rawServerUrl, allowLocalHttp);
  const wsProtocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = base.pathname.replace(/\/+$/, '');
  return `${wsProtocol}//${base.host}${basePath}/ws/workspaces/${encodeURIComponent(workspaceId)}`;
}

export class NodeTeamHttpTransport implements ITeamHttpTransport {
  public request(options: TeamHttpRequestOptions): Promise<TeamHttpResponse> {
    const parsedUrl = new URL(options.url);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const mod = parsedUrl.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      const req = mod.request(
        parsedUrl,
        {
          method: options.method,
          headers: options.headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });
      req.on('error', (error) => reject(error));

      if (options.body !== undefined) {
        req.write(options.body);
      }
      req.end();
    });
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseWorkspaceBundle(raw: unknown): TeamWorkspaceBundle {
  if (!isObjectRecord(raw) || !isObjectRecord(raw.workspace) || !isObjectRecord(raw.membership)) {
    throw new TeamApiError(
      'parse-error',
      200,
      null,
      'Team server returned an invalid workspace bundle response.',
    );
  }
  const ws = raw.workspace;
  const mem = raw.membership;
  if (
    typeof ws.id !== 'string' ||
    typeof ws.name !== 'string' ||
    typeof ws.repoCanonicalId !== 'string' ||
    typeof mem.workspaceId !== 'string' ||
    typeof mem.developerId !== 'string' ||
    (mem.role !== 'admin' && mem.role !== 'member')
  ) {
    throw new TeamApiError(
      'parse-error',
      200,
      null,
      'Team server returned malformed workspace or membership fields.',
    );
  }

  return {
    workspace: ws as unknown as TeamWorkspace,
    membership: mem as unknown as TeamMembership,
  };
}

function parseWorkspaceSnapshot(raw: unknown): TeamWorkspaceSnapshot {
  if (!isObjectRecord(raw)) {
    throw new TeamApiError('parse-error', 200, null, 'Invalid workspace snapshot payload.');
  }
  const bundle = parseWorkspaceBundle({
    workspace: raw.workspace,
    membership: raw.membership,
  });
  if (!Array.isArray(raw.presence) || !Array.isArray(raw.fileActivities) || !Array.isArray(raw.overlaps)) {
    throw new TeamApiError('parse-error', 200, null, 'Workspace snapshot missing presence or overlaps.');
  }
  return {
    workspace: bundle.workspace,
    membership: bundle.membership,
    presence: raw.presence as TeamWorkspaceSnapshot['presence'],
    fileActivities: raw.fileActivities as TeamWorkspaceSnapshot['fileActivities'],
    overlaps: raw.overlaps as TeamWorkspaceSnapshot['overlaps'],
    heartbeatIntervalSeconds:
      typeof raw.heartbeatIntervalSeconds === 'number' ? raw.heartbeatIntervalSeconds : 30,
    generatedAtIso:
      typeof raw.generatedAtIso === 'string' ? raw.generatedAtIso : new Date().toISOString(),
  };
}

/**
 * Strict REST client for the GuitGuardX Phase 4 Team Collaboration backend.
 */
export class TeamApiClient implements TeamExchangeClient {
  public constructor(private readonly transport: ITeamHttpTransport = new NodeTeamHttpTransport()) {}

  public async exchangeGitHubToken(
    serverUrl: string,
    githubToken: string,
    clientInstanceId: string,
    allowLocalHttp: boolean,
  ): Promise<{
    readonly sessionToken: string;
    readonly expiresAtIso: string;
    readonly clientInstanceId: string;
    readonly developer: TeamDeveloperProfile;
  }> {
    const data = await this.requestJson<Record<string, unknown>>(
      serverUrl,
      '/api/v1/auth/github-exchange',
      'POST',
      allowLocalHttp,
      undefined,
      { githubToken, clientInstanceId },
      [githubToken],
    );

    if (
      typeof data.sessionToken !== 'string' ||
      typeof data.expiresAtIso !== 'string' ||
      typeof data.clientInstanceId !== 'string' ||
      !isObjectRecord(data.developer) ||
      typeof data.developer.id !== 'string' ||
      typeof data.developer.username !== 'string'
    ) {
      throw new TeamApiError(
        'parse-error',
        200,
        null,
        'Team server returned an invalid session exchange response.',
      );
    }

    return {
      sessionToken: data.sessionToken,
      expiresAtIso: data.expiresAtIso,
      clientInstanceId: data.clientInstanceId,
      developer: {
        id: data.developer.id,
        username: data.developer.username,
        displayName: typeof data.developer.displayName === 'string' ? data.developer.displayName : null,
      },
    };
  }

  public async logout(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
  ): Promise<void> {
    await this.requestJson(
      serverUrl,
      '/api/v1/auth/logout',
      'POST',
      allowLocalHttp,
      sessionToken,
    );
  }

  public async createWorkspace(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    input: {
      readonly name: string;
      readonly repoCanonicalId: string;
      readonly defaultTargetBranch?: string;
      readonly hashFilePaths?: boolean;
    },
  ): Promise<TeamWorkspaceBundle> {
    const data = await this.requestJson(
      serverUrl,
      '/api/v1/workspaces',
      'POST',
      allowLocalHttp,
      sessionToken,
      input,
    );
    return parseWorkspaceBundle(data);
  }

  public async listWorkspaces(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
  ): Promise<TeamWorkspaceBundle[]> {
    const data = await this.requestJson<Record<string, unknown>>(
      serverUrl,
      '/api/v1/workspaces',
      'GET',
      allowLocalHttp,
      sessionToken,
    );
    if (!Array.isArray(data.workspaces)) {
      throw new TeamApiError('parse-error', 200, null, 'Invalid workspaces list response.');
    }
    return data.workspaces.map(parseWorkspaceBundle);
  }

  public async getWorkspace(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
  ): Promise<TeamWorkspaceBundle> {
    const data = await this.requestJson<Record<string, unknown>>(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      'GET',
      allowLocalHttp,
      sessionToken,
    );
    return parseWorkspaceBundle(data.bundle);
  }

  public async joinWorkspace(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    input: { readonly inviteCode: string; readonly expectedRepoCanonicalId?: string },
  ): Promise<TeamWorkspaceBundle> {
    const data = await this.requestJson(
      serverUrl,
      '/api/v1/workspaces/join',
      'POST',
      allowLocalHttp,
      sessionToken,
      input,
      [input.inviteCode],
    );
    return parseWorkspaceBundle(data);
  }

  public async createInvite(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
    input: { readonly expiresInMinutes?: number; readonly maxUses?: number } = {},
  ): Promise<{ readonly invite: TeamWorkspaceInvite; readonly inviteCode: string }> {
    const data = await this.requestJson<Record<string, unknown>>(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/invites`,
      'POST',
      allowLocalHttp,
      sessionToken,
      input,
    );

    if (!isObjectRecord(data.invite) || typeof data.inviteCode !== 'string') {
      throw new TeamApiError('parse-error', 200, null, 'Invalid invite creation response.');
    }

    return {
      invite: data.invite as unknown as TeamWorkspaceInvite,
      inviteCode: data.inviteCode,
    };
  }

  public async setSharingPaused(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
    sharingPaused: boolean,
  ): Promise<TeamMembership> {
    const data = await this.requestJson<Record<string, unknown>>(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/sharing`,
      'PATCH',
      allowLocalHttp,
      sessionToken,
      { sharingPaused },
    );
    if (!isObjectRecord(data.membership) || typeof data.membership.sharingPaused !== 'boolean') {
      throw new TeamApiError('parse-error', 200, null, 'Invalid sharing update response.');
    }
    return data.membership as unknown as TeamMembership;
  }

  public async leaveWorkspace(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
  ): Promise<void> {
    await this.requestJson(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/leave`,
      'POST',
      allowLocalHttp,
      sessionToken,
    );
  }

  public async getWorkspaceState(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
  ): Promise<TeamWorkspaceSnapshot> {
    const data = await this.requestJson(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/state`,
      'GET',
      allowLocalHttp,
      sessionToken,
    );
    return parseWorkspaceSnapshot(data);
  }

  /**
   * Stage 4 API method (not invoked automatically in Stage 3).
   */
  public async updatePresence(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
    payload: TeamPresenceUpdatePayload,
  ): Promise<void> {
    await this.requestJson(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/presence`,
      'PUT',
      allowLocalHttp,
      sessionToken,
      payload,
    );
  }

  /**
   * Stage 4 API method (not invoked automatically in Stage 3).
   */
  public async syncFileActivity(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
    payload: TeamFileActivitySyncPayload,
  ): Promise<{ readonly overlaps: readonly TeamOverlapAlert[] }> {
    const data = await this.requestJson<Record<string, unknown>>(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/activity`,
      'PUT',
      allowLocalHttp,
      sessionToken,
      payload,
    );
    return {
      overlaps: Array.isArray(data.overlaps) ? (data.overlaps as TeamOverlapAlert[]) : [],
    };
  }

  /**
   * Stage 4 API method (not invoked automatically in Stage 3).
   */
  public async clearActivity(
    serverUrl: string,
    sessionToken: string,
    allowLocalHttp: boolean,
    workspaceId: string,
  ): Promise<void> {
    await this.requestJson(
      serverUrl,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/activity`,
      'DELETE',
      allowLocalHttp,
      sessionToken,
    );
  }

  private async requestJson<T = Record<string, unknown>>(
    rawServerUrl: string,
    path: string,
    method: TeamHttpRequestOptions['method'],
    allowLocalHttp: boolean,
    sessionToken?: string,
    body?: unknown,
    extraSecrets: readonly string[] = [],
  ): Promise<T> {
    const baseUrl = validateTeamServerUrl(rawServerUrl, allowLocalHttp);
    const basePath = baseUrl.pathname.replace(/\/+$/, '');
    const fullUrl = `${baseUrl.origin}${basePath}${path}`;
    const secretsToRedact = [
      ...(sessionToken ? [sessionToken] : []),
      ...extraSecrets,
    ];

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'GuitGuardX-Antigravity-Extension',
    };
    if (sessionToken) {
      headers.Authorization = `Bearer ${sessionToken}`;
    }

    let serializedBody: string | undefined;
    if (body !== undefined) {
      serializedBody = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(serializedBody, 'utf8'));
    }

    let response: TeamHttpResponse;
    try {
      response = await this.transport.request({
        url: fullUrl,
        method,
        headers,
        body: serializedBody,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Network error contacting team backend.';
      throw new TeamApiError('network', 0, null, redactTeamSecrets(msg, secretsToRedact));
    }

    let parsedBody: unknown = {};
    if (response.body.trim().length > 0) {
      try {
        parsedBody = JSON.parse(response.body);
      } catch {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          throw new TeamApiError(
            'parse-error',
            response.statusCode,
            null,
            'Team server returned invalid JSON.',
          );
        }
      }
    }

    if (response.statusCode >= 200 && response.statusCode < 300) {
      return parsedBody as T;
    }

    const errObj = isObjectRecord(parsedBody) ? parsedBody : {};
    const serverCode = typeof errObj.error === 'string' ? errObj.error : null;
    const rawMessage =
      typeof errObj.message === 'string'
        ? errObj.message
        : `Team server returned status ${response.statusCode}.`;
    const safeMessage = redactTeamSecrets(rawMessage, secretsToRedact);

    if (response.statusCode === 401) {
      throw new TeamApiError('unauthorized', 401, serverCode, safeMessage);
    }
    if (response.statusCode === 403) {
      const kind = serverCode === 'SHARING_PAUSED' ? 'sharing-paused' : 'forbidden';
      throw new TeamApiError(kind, 403, serverCode, safeMessage);
    }
    if (response.statusCode === 404) {
      throw new TeamApiError('not-found', 404, serverCode, safeMessage);
    }
    if (response.statusCode === 409) {
      throw new TeamApiError('conflict', 409, serverCode, safeMessage);
    }
    if (response.statusCode === 429) {
      throw new TeamApiError('rate-limited', 429, serverCode, safeMessage);
    }
    if (response.statusCode === 400) {
      throw new TeamApiError('validation', 400, serverCode, safeMessage);
    }

    throw new TeamApiError('http-error', response.statusCode, serverCode, safeMessage);
  }
}
