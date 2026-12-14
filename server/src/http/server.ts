import * as http from 'node:http';
import { AuthError, SessionService } from '../auth/sessionService';
import { GitHubVerificationError } from '../auth/githubTokenVerifier';
import { ServerConfig } from '../config/env';
import { ITeamRepository, RepositoryError } from '../repositories/types';
import { redactSecrets } from '../security/secrets';
import { WorkspaceService } from '../services/workspaceService';
import {
  ValidationError,
  requireUuid,
  validateCreateInvitePayload,
  validateCreateWorkspacePayload,
  validateGithubExchangePayload,
  validateJoinWorkspacePayload,
  validateSharingPausedPayload,
  validateUpdateRolePayload,
} from './validation';

export interface ServerDependencies {
  readonly config: ServerConfig;
  readonly repository: ITeamRepository;
  readonly sessionService: SessionService;
  readonly workspaceService: WorkspaceService;
}

const MAX_BODY_BYTES = 32 * 1024;
const FORBIDDEN_QUERY_TOKEN_KEYS = new Set([
  'token',
  'access_token',
  'session',
  'session_token',
  'invite',
  'invite_code',
  'auth',
]);

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new ValidationError('Request body exceeds 32KB limit.'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new ValidationError('Request body must contain valid JSON.'));
      }
    });

    req.on('error', (error) => {
      reject(error);
    });
  });
}

function isRequestHttps(req: http.IncomingMessage, config: ServerConfig): boolean {
  if ('encrypted' in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted)) {
    return true;
  }
  if (config.trustProxyHttps) {
    const forwarded = req.headers['x-forwarded-proto'];
    if (typeof forwarded === 'string') {
      const firstProto = forwarded.split(',')[0]?.trim().toLowerCase();
      return firstProto === 'https';
    }
  }
  return false;
}

function mapRepositoryErrorStatus(code: RepositoryError['code']): number {
  switch (code) {
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
    case 'INVITE_EXHAUSTED':
    case 'REPO_MISMATCH':
    case 'LAST_ADMIN':
      return 409;
    case 'INVITE_INVALID':
    case 'INVITE_EXPIRED':
    case 'INVITE_REVOKED':
      return 400;
  }
}

function handleRouteError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof ValidationError) {
    sendJson(res, 400, { error: 'VALIDATION_ERROR', message: redactSecrets(error.message) });
    return;
  }
  if (error instanceof AuthError) {
    sendJson(res, error.statusCode, { error: 'UNAUTHORIZED', message: redactSecrets(error.message) });
    return;
  }
  if (error instanceof GitHubVerificationError) {
    sendJson(res, error.statusCode, {
      error: 'GITHUB_AUTH_FAILED',
      message: redactSecrets(error.message),
    });
    return;
  }
  if (error instanceof RepositoryError) {
    sendJson(res, mapRepositoryErrorStatus(error.code), {
      error: error.code,
      message: redactSecrets(error.message),
    });
    return;
  }

  const safeMsg =
    error instanceof Error ? redactSecrets(error.message) : 'Unexpected server error.';
  sendJson(res, 500, {
    error: 'INTERNAL_ERROR',
    message: safeMsg,
  });
}

/**
 * Creates the GuitGuardX Stage 1 HTTP server using Node's built-in node:http module.
 */
export function createTeamHttpServer(deps: ServerDependencies): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
      const pathname = parsedUrl.pathname;

      for (const paramKey of parsedUrl.searchParams.keys()) {
        if (FORBIDDEN_QUERY_TOKEN_KEYS.has(paramKey.toLowerCase())) {
          sendJson(res, 400, {
            error: 'FORBIDDEN_QUERY_CREDENTIAL',
            message: 'Credentials and invite tokens must never be sent in URL query parameters.',
          });
          return;
        }
      }

      if (pathname === '/health' && method === 'GET') {
        const dbOk = await deps.repository.healthCheck();
        sendJson(res, dbOk ? 200 : 503, { status: dbOk ? 'ok' : 'degraded' });
        return;
      }

      if (!deps.config.allowInsecureHttp && !isRequestHttps(req, deps.config)) {
        sendJson(res, 403, {
          error: 'HTTPS_REQUIRED',
          message: 'HTTPS is required for team collaboration endpoints.',
        });
        return;
      }

      if (pathname === '/api/v1/auth/github-exchange' && method === 'POST') {
        const body = await readJsonBody(req);
        const input = validateGithubExchangePayload(body);
        const session = await deps.sessionService.exchangeGitHubToken(
          input.githubToken,
          input.clientInstanceId,
        );
        sendJson(res, 200, session);
        return;
      }

      if (pathname === '/api/v1/auth/logout' && method === 'POST') {
        const auth = await deps.sessionService.authenticateAuthorizationHeader(
          req.headers.authorization,
        );
        await deps.sessionService.revokeSession(auth.rawToken);
        sendJson(res, 200, { revoked: true });
        return;
      }

      // All /api/v1/workspaces* routes require a valid team session.
      if (!pathname.startsWith('/api/v1/workspaces')) {
        sendJson(res, 404, { error: 'NOT_FOUND', message: 'Route not found.' });
        return;
      }

      const auth = await deps.sessionService.authenticateAuthorizationHeader(
        req.headers.authorization,
      );
      const developerId = auth.developer.id;

      if (pathname === '/api/v1/workspaces' && method === 'POST') {
        const body = await readJsonBody(req);
        const input = validateCreateWorkspacePayload(body);
        const created = await deps.workspaceService.createWorkspace(developerId, input);
        sendJson(res, 201, created);
        return;
      }

      if (pathname === '/api/v1/workspaces' && method === 'GET') {
        const workspaces = await deps.workspaceService.listWorkspaces(developerId);
        sendJson(res, 200, { workspaces });
        return;
      }

      if (pathname === '/api/v1/workspaces/join' && method === 'POST') {
        const body = await readJsonBody(req);
        const input = validateJoinWorkspacePayload(body);
        const joined = await deps.workspaceService.joinWorkspace(developerId, input);
        sendJson(res, 200, joined);
        return;
      }

      const segments = pathname.slice('/api/v1/workspaces/'.length).split('/').filter(Boolean);
      if (segments.length === 0) {
        sendJson(res, 404, { error: 'NOT_FOUND', message: 'Route not found.' });
        return;
      }

      const workspaceId = requireUuid(segments[0], 'workspaceId');

      if (segments.length === 1 && method === 'GET') {
        const details = await deps.workspaceService.getWorkspace(developerId, workspaceId);
        sendJson(res, 200, details);
        return;
      }

      if (segments.length === 2 && segments[1] === 'members' && method === 'GET') {
        const members = await deps.workspaceService.listMembers(developerId, workspaceId);
        sendJson(res, 200, { members });
        return;
      }

      if (segments.length === 2 && segments[1] === 'invites' && method === 'POST') {
        const body = await readJsonBody(req);
        const input = validateCreateInvitePayload(body);
        const invite = await deps.workspaceService.createInvite(developerId, workspaceId, input);
        sendJson(res, 201, invite);
        return;
      }

      if (segments.length === 2 && segments[1] === 'invites' && method === 'GET') {
        const invites = await deps.workspaceService.listInvites(developerId, workspaceId);
        sendJson(res, 200, { invites });
        return;
      }

      if (segments.length === 3 && segments[1] === 'invites' && method === 'DELETE') {
        const inviteId = requireUuid(segments[2], 'inviteId');
        const revoked = await deps.workspaceService.revokeInvite(
          developerId,
          workspaceId,
          inviteId,
        );
        sendJson(res, 200, { invite: revoked });
        return;
      }

      if (segments.length === 2 && segments[1] === 'sharing' && method === 'PATCH') {
        const body = await readJsonBody(req);
        const input = validateSharingPausedPayload(body);
        const membership = await deps.workspaceService.setSharingPaused(
          developerId,
          workspaceId,
          input.sharingPaused,
        );
        sendJson(res, 200, { membership });
        return;
      }

      if (segments.length === 2 && segments[1] === 'leave' && method === 'POST') {
        await deps.workspaceService.leaveWorkspace(developerId, workspaceId);
        sendJson(res, 200, { left: true });
        return;
      }

      if (segments.length === 3 && segments[1] === 'members' && method === 'PATCH') {
        const targetDeveloperId = requireUuid(segments[2], 'developerId');
        const body = await readJsonBody(req);
        const input = validateUpdateRolePayload(body);
        const membership = await deps.workspaceService.updateMemberRole(
          developerId,
          workspaceId,
          targetDeveloperId,
          input.role,
        );
        sendJson(res, 200, { membership });
        return;
      }

      if (segments.length === 3 && segments[1] === 'members' && method === 'DELETE') {
        const targetDeveloperId = requireUuid(segments[2], 'developerId');
        await deps.workspaceService.removeMember(developerId, workspaceId, targetDeveloperId);
        sendJson(res, 200, { removed: true });
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: 'Route not found.' });
    } catch (error) {
      handleRouteError(res, error);
    }
  });
}
