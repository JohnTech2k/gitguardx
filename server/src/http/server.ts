import * as http from 'node:http';
import { AuthError, SessionService } from '../auth/sessionService';
import { GitHubVerificationError } from '../auth/githubTokenVerifier';
import { ServerConfig } from '../config/env';
import { ITeamRepository, RepositoryError } from '../repositories/types';
import { redactSecrets } from '../security/secrets';
import { CollaborationService } from '../services/collaborationService';
import { WorkspaceService } from '../services/workspaceService';
import { FORBIDDEN_QUERY_TOKEN_KEYS, isRequestHttps } from './requestSecurity';
import {
  ValidationError,
  requireUuid,
  validateCreateInvitePayload,
  validateCreateWorkspacePayload,
  validateFileActivitySyncPayload,
  validateGithubExchangePayload,
  validateJoinWorkspacePayload,
  validatePresenceUpdatePayload,
  validateSharingPausedPayload,
  validateUpdateRolePayload,
} from './validation';

export interface ServerDependencies {
  readonly config: ServerConfig;
  readonly repository: ITeamRepository;
  readonly sessionService: SessionService;
  readonly workspaceService: WorkspaceService;
  readonly collaborationService: CollaborationService;
  readonly onMemberAccessRevoked?: (workspaceId: string, developerId: string, reason: string) => void;
}

const MAX_BODY_BYTES = 64 * 1024;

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
        reject(new ValidationError('Request body exceeds 64KB limit.'));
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

function mapRepositoryErrorStatus(code: RepositoryError['code']): number {
  switch (code) {
    case 'FORBIDDEN':
    case 'SHARING_PAUSED':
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
 * Creates the GuitGuardX HTTP server (Stage 1 auth/workspaces + Stage 2 REST polling fallback).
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

      // Stage 2 REST polling fallback & state endpoints
      if (segments.length === 2 && segments[1] === 'state' && method === 'GET') {
        const state = await deps.collaborationService.getWorkspaceState(developerId, workspaceId);
        sendJson(res, 200, state);
        return;
      }

      if (segments.length === 2 && segments[1] === 'presence' && method === 'PUT') {
        const body = await readJsonBody(req);
        const input = validatePresenceUpdatePayload(body);
        const presence = await deps.collaborationService.updatePresence(auth, workspaceId, input);
        sendJson(res, 200, { presence });
        return;
      }

      if (segments.length === 2 && segments[1] === 'activity' && method === 'PUT') {
        const body = await readJsonBody(req);
        const input = validateFileActivitySyncPayload(body);
        const synced = await deps.collaborationService.syncFileActivity(auth, workspaceId, input);
        sendJson(res, 200, synced);
        return;
      }

      if (segments.length === 2 && segments[1] === 'activity' && method === 'DELETE') {
        const cleared = await deps.collaborationService.clearClientActivity(auth, workspaceId);
        sendJson(res, 200, { cleared: true, ...cleared });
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
        if (input.sharingPaused) {
          deps.onMemberAccessRevoked?.(workspaceId, developerId, 'Team sharing paused');
          await deps.collaborationService.broadcastWorkspaceAfterMembershipChange(workspaceId);
        }
        sendJson(res, 200, { membership });
        return;
      }

      if (segments.length === 2 && segments[1] === 'leave' && method === 'POST') {
        await deps.workspaceService.leaveWorkspace(developerId, workspaceId);
        deps.onMemberAccessRevoked?.(workspaceId, developerId, 'Left workspace');
        await deps.collaborationService.broadcastWorkspaceAfterMembershipChange(workspaceId);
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
        deps.onMemberAccessRevoked?.(workspaceId, targetDeveloperId, 'Removed from workspace');
        await deps.collaborationService.broadcastWorkspaceAfterMembershipChange(workspaceId);
        sendJson(res, 200, { removed: true });
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: 'Route not found.' });
    } catch (error) {
      handleRouteError(res, error);
    }
  });
}
